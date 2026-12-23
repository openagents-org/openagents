"""Viewer-specific thread unread counts and agent-reply attribution."""
import hashlib
import json
import logging
from time import monotonic, time
from sqlalchemy import and_, or_, select, text
from sqlalchemy.exc import DBAPIError
from app import cache
from app.models import EventRecord
from app.services.message_identity import human_sender_email
from app.services.unread_window import unread_cutoff_ms

logger = logging.getLogger(__name__)
_PYTHON_WHITESPACE = ''.join(chr(i) for i in range(0x3001) if chr(i).isspace())


def read_markers(raw):
    if not raw:
        return {}
    markers = json.loads(raw)
    if not isinstance(markers, dict) or len(markers) > 200:
        raise ValueError('Invalid read markers')
    if any(not isinstance(k, str) or type(v) is not int or not 0 <= v <= 9007199254740991 for k, v in markers.items()):
        raise ValueError('Invalid read markers')
    return markers


def sender_email(event):
    source = event.source or ''
    if not source.startswith('human:'):
        return None
    identity = source.removeprefix('human:').strip().lower()
    return identity if '@' in identity else human_sender_email(event.payload, event.metadata_)


def reply_requester(db, workspace_id, source, target, metadata):
    """Prefer an explicit reply parent; legacy adapters use the latest routed request.

    Human-only interjections never replace the person who asked this agent.
    Unknown attribution stays unknown rather than notifying every participant.
    """
    base = select(EventRecord).where(EventRecord.network_id == workspace_id,
        EventRecord.target == target, EventRecord.type == 'workspace.message.posted')
    parent_id = (metadata or {}).get('in_reply_to')
    if parent_id:
        from app.services.event_lookup import event_by_id
        parent = event_by_id(db, parent_id, workspace_id, type='workspace.message.posted', target=target)
        if parent:
            return sender_email(parent) or (parent.metadata_ or {}).get('requester_email')
        return None
    agent = source.removeprefix('openagents:')
    # Adapters without a reply ID can only be attributed when the routed
    # requests since this agent's previous final answer have one requester.
    # Concurrent requests from different people are ambiguous; do not guess.
    candidates = db.execute(base.order_by(EventRecord.timestamp.desc()).limit(200)).scalars()
    requesters = set()
    for parent in candidates:
        if (parent.payload or {}).get('message_type', 'chat') != 'chat':
            continue
        if parent.source == source:
            break
        if agent not in ((parent.metadata_ or {}).get('target_agents') or []):
            continue
        requester = sender_email(parent) or (parent.metadata_ or {}).get('requester_email')
        if not requester:
            return None
        requesters.add(requester)
    return next(iter(requesters)) if len(requesters) == 1 else None



def timer_requester(db, workspace_id, channel_name, source, set_at_ms):
    """The person an agent was working for when it set a timer.

    The agent's reply to its own timer continues that person's request, so
    it is attributed to them: otherwise the thread never shows as finished
    for the one who asked. Read from the newest message up to the moment the
    timer was set that was either routed to the agent or its own answer; a
    timer set outside anyone's request stays unattributed.
    """
    agent = source.removeprefix('openagents:')
    rows = db.execute(select(EventRecord).where(
        EventRecord.network_id == workspace_id, EventRecord.target == f'channel/{channel_name}',
        EventRecord.type == 'workspace.message.posted', EventRecord.timestamp <= set_at_ms,
    ).order_by(EventRecord.timestamp.desc()).limit(200)).scalars()
    for row in rows:
        if (row.payload or {}).get('message_type', 'chat') != 'chat':
            continue
        metadata = row.metadata_ or {}
        if row.source == source or agent in (metadata.get('target_agents') or []):
            return sender_email(row) or metadata.get('requester_email') or None
    return None


# Clients display "99+" above 99, so a thread's unread count (and the
# "your request was answered" completion time) only looks at its newest
# UNREAD_CAP unread messages instead of up to 30 days of history.
UNREAD_CAP = 100


# A thread's unread count is polled every few seconds, and counting it means
# reading every message row after the read marker — in a busy agent thread
# mostly status and thinking rows that do not count. So the result is kept per
# viewer and thread up to a "counted through" time, and a later poll only reads
# the rows that arrived after it. The entry belongs to one read marker, so
# reading the thread starts a fresh count.
#
# SETTLE_MS: rows newer than this are counted on every poll but never stored,
# so a row committed late (or stamped by a node whose clock runs behind) is
# still picked up. RECOUNT_MS: each entry is recounted in full this often,
# which bounds what a stored count can miss — a message that left the 30-day
# window, or history imported with old timestamps.
SETTLE_MS = 60_000
RECOUNT_MS = 30 * 60_000
# Threads not counted yet (first load, a moved read marker, a due recount) are
# read in small groups, each saved as soon as it is done, and only for
# COLD_BUDGET_MS per request. A thread that did not fit is left out of the
# answer — the client then shows no count for it — and is counted by one of
# the next polls. Before, one such load failed the whole request, every time.
COLD_BATCH = 10
COLD_BUDGET_MS = 4_000
_KEPT_ENTRIES = 600


def _now_ms():
    return int(time() * 1000)


def _state_key(workspace_id, viewer_email):
    who = hashlib.sha256(viewer_email.encode('utf-8')).hexdigest()[:24]
    return f'thread-activity:v1:{workspace_id}:{who}'


def _load_state(key):
    raw = cache.get_bytes(key)
    if not raw:
        return {}
    try:
        state = json.loads(raw)
        return state if isinstance(state, dict) else {}
    except ValueError:
        return {}


def _save_state(key, state, now):
    live = {name: entry for name, entry in state.items() if entry[4] > now}
    if len(live) > _KEPT_ENTRIES:
        newest = sorted(live, key=lambda name: live[name][4], reverse=True)[:_KEPT_ENTRIES]
        live = {name: live[name] for name in newest}
    cache.set_bytes(key, json.dumps(live, separators=(',', ':')).encode('utf-8'), RECOUNT_MS / 1000)


def _recount_at(name, now):
    # Spread the full recounts of one person's threads over time.
    spread = int(hashlib.sha256(name.encode('utf-8')).hexdigest()[:8], 16) % (RECOUNT_MS // 2)
    return now + RECOUNT_MS // 2 + spread


def thread_activity(db, workspace_id, channels, markers, viewer_email):
    markers = {c.name: markers[c.name] for c in channels if c.name in markers}
    result = {name: {'read_at': at, 'unread_count': 0, 'completion_at': None} for name, at in markers.items()}
    if not markers:
        return result
    cutoff = unread_cutoff_ms()
    viewer_email = (viewer_email or '').lower()
    postgres = db.get_bind().dialect.name == 'postgresql'
    now = _now_ms()
    settled = now - SETTLE_MS
    key = _state_key(workspace_id, viewer_email)
    state = _load_state(key)

    # name -> (scan after, count so far, completion so far, full recount due)
    warm, cold = {}, {}
    for name, at in markers.items():
        entry = state.get(name)
        valid = (isinstance(entry, list) and len(entry) == 5 and entry[0] == at
                 and entry[4] > now and at <= entry[1] <= now)
        if valid:
            warm[name] = (entry[1], entry[2], entry[3], entry[4])
        else:
            cold[name] = (at, 0, None, _recount_at(name, now))

    def count(group, timeout_ms=None):
        after = {name: base[0] for name, base in group.items()}
        if postgres:
            query, params = _unread_summary_query(workspace_id, after, viewer_email, cutoff, settled)
            if timeout_ms is None:
                found = db.execute(text(query), params).all()
            else:
                found = _within(db, timeout_ms, text(query), params)
                if found is None:
                    return False
            rows = [(t.removeprefix('channel/'), *rest) for t, *rest in found]
        else:
            # SQLite deployments retain the same semantics without PostgreSQL JSONB.
            # Production returns only aggregate rows, never full historical messages.
            rows = _thread_activity_python(db, workspace_id, after, viewer_email, cutoff, settled)
        for name, fresh, fresh_done, kept, kept_done in rows:
            lower, base, base_done, due = group[name]
            done = max((t for t in (base_done, fresh_done) if t), default=None)
            result[name].update(unread_count=min(UNREAD_CAP, base + fresh), completion_at=done)
            # Only what is older than `settled` is stored. When the scan hit
            # its cap the stored count is a lower bound, which is enough: the
            # rows it left out are older than UNREAD_CAP newer ones.
            state[name] = [markers[name], max(lower, settled), min(UNREAD_CAP, base + kept),
                           max((t for t in (base_done, kept_done) if t), default=None), due]
        try:
            _save_state(key, state, now)
        except Exception:  # the count is right either way; only the saving is lost
            logger.debug('thread activity state not saved', exc_info=True)
        return True

    if warm:
        count(warm)
    names, started = list(cold), monotonic()
    for i in range(0, len(names), COLD_BATCH):
        left = COLD_BUDGET_MS - (monotonic() - started) * 1000
        group = {name: cold[name] for name in names[i:i + COLD_BATCH]}
        if left <= 0 or not count(group, max(int(left), 500)):
            for name in names[i:]:
                del result[name]
            logger.info('thread activity: %d of %d first counts left for a later poll (workspace %s)',
                        len(names) - i, len(names), workspace_id)
            break
    return result


def _within(db, timeout_ms, query, params):
    """Rows of one query, or None when it did not finish in `timeout_ms`.

    The savepoint keeps a cancelled statement from aborting the request's
    transaction, and takes the shortened timeout back with it.
    """
    from app.db_timeouts import STATEMENT_TIMEOUT_MS
    try:
        with db.begin_nested():
            db.execute(text(f'SET LOCAL statement_timeout = {int(timeout_ms)}'))
            rows = db.execute(query, params).all()
            db.execute(text(f'SET LOCAL statement_timeout = {int(STATEMENT_TIMEOUT_MS)}'))
            return rows
    except DBAPIError as error:
        if getattr(getattr(error, 'orig', None), 'pgcode', None) != '57014':  # query_canceled
            raise
        return None


def _json_truthy(expression):
    # Match Python truthiness for all JSON types, including legacy non-string
    # content. JSONB numeric equality also handles 0.0 and other zero spellings.
    return f"COALESCE({expression} NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '\"\"'::jsonb, '[]'::jsonb, '{{}}'::jsonb), false)"


def _unread_summary_query(workspace_id, markers, viewer_email, cutoff, settled):
    """Indexed per-channel aggregates over the rows after each channel's time.

    `markers` maps a channel to the time its scan starts after: the person's
    read marker, or the time an earlier poll already counted through. LATERAL
    bounds each scan by workspace/target/type/timestamp, matching the existing
    events index. Only messages in the last 30 days count. Each row carries
    the totals twice: for every row found, and for rows up to `settled` only.
    """
    params = {'workspace_id': str(workspace_id), 'viewer_email': viewer_email, 'cutoff': cutoff,
              'unread_cap': UNREAD_CAP, 'settled': settled,
              # Match str.strip(), including Unicode whitespace, in SQL btrim.
              'strip_chars': _PYTHON_WHITESPACE}
    values = []
    for i, (name, at) in enumerate(markers.items()):
        values.append(f'(CAST(:target_{i} AS text), CAST(:read_{i} AS bigint))')
        params[f'target_{i}'] = f'channel/{name}'
        params[f'read_{i}'] = at

    def normalized(expr):
        return f'lower(btrim({expr}, :strip_chars))'

    candidates = []
    for field in ("e.payload->'sender_email'", "e.metadata->'sender_email'", "e.payload->'sender_id'"):
        value = normalized(f"({field}) #>> '{{}}'")
        # human_sender_email accepts one @, nonempty parts, and no whitespace.
        candidates.append(f"CASE WHEN jsonb_typeof({field}) = 'string' "
                          f"AND {value} ~ '^[^@]+@[^@]+$' "
                          f"AND translate({value}, :strip_chars, '') = {value} THEN {value} END")
    source_identity = normalized('substring(e.source FROM 7)')
    sender = (f"CASE WHEN left(e.source, 6) = 'human:' THEN CASE "
              f"WHEN strpos({source_identity}, '@') > 0 THEN {source_identity} "
              f"ELSE COALESCE({', '.join(candidates)}) END END")
    message_type = "e.payload->'message_type'"
    query = f"""
        SELECT marker.target, summary.unread_count, summary.completion_at,
               summary.settled_count, summary.settled_completion_at
        FROM (VALUES {', '.join(values)}) AS marker(target, read_at)
        CROSS JOIN LATERAL (
            SELECT count(*) AS unread_count,
                   max(CASE WHEN :viewer_email != ''
                            AND left(recent.source, 11) = 'openagents:'
                            AND recent.requester_email = :viewer_email
                       THEN recent.timestamp END) AS completion_at,
                   count(*) FILTER (WHERE recent.timestamp <= :settled) AS settled_count,
                   max(CASE WHEN :viewer_email != ''
                            AND left(recent.source, 11) = 'openagents:'
                            AND recent.requester_email = :viewer_email
                       THEN recent.timestamp END)
                       FILTER (WHERE recent.timestamp <= :settled) AS settled_completion_at
            FROM (
                -- Newest first, at most UNREAD_CAP rows: clients show "99+"
                -- beyond 99, so counting further only re-read thread history.
                SELECT e.timestamp, e.source, e.metadata->>'requester_email' AS requester_email
                FROM events e
                WHERE e.network_id = CAST(:workspace_id AS uuid)
                  AND e.target = marker.target
                  AND e.type = 'workspace.message.posted'
                  AND e.timestamp > marker.read_at
                  AND e.timestamp >= :cutoff
                  AND e.visibility != 'direct'
                  AND (NOT {_json_truthy(message_type)} OR {message_type} = '"chat"'::jsonb)
                  AND {_json_truthy("e.payload->'content'")}
                  AND (:viewer_email = '' OR ({sender}) IS DISTINCT FROM :viewer_email)
                ORDER BY e.timestamp DESC
                LIMIT :unread_cap
            ) AS recent
        ) AS summary
    """
    return query, params


def _thread_activity_python(db, workspace_id, markers, viewer_email, cutoff, settled):
    """Same rows as `_unread_summary_query`: (name, count, completion, settled count, settled completion)."""
    events = db.execute(select(EventRecord).where(
        EventRecord.network_id == workspace_id,
        EventRecord.type == 'workspace.message.posted',
        EventRecord.visibility != 'direct',
        EventRecord.timestamp >= cutoff,
        or_(*(and_(EventRecord.target == f'channel/{name}', EventRecord.timestamp > at) for name, at in markers.items())),
    ).order_by(EventRecord.timestamp.desc())).scalars()
    totals = {name: [0, None, 0, None] for name in markers}
    for event in events:
        payload = event.payload or {}
        if (payload.get('message_type') or 'chat') != 'chat' or not payload.get('content'):
            continue
        if viewer_email and sender_email(event) == viewer_email:
            continue
        entry = totals[event.target.removeprefix('channel/')]
        if entry[0] >= UNREAD_CAP:
            continue  # same cap as PostgreSQL: only the newest UNREAD_CAP count
        is_settled = event.timestamp <= settled
        entry[0] += 1
        entry[2] += is_settled
        if event.source.startswith('openagents:') and viewer_email and (event.metadata_ or {}).get('requester_email') == viewer_email:
            entry[1] = max(entry[1] or 0, event.timestamp)
            if is_settled:
                entry[3] = max(entry[3] or 0, event.timestamp)
    return [(name, *entry) for name, entry in totals.items()]
