"""Indexed event polling and short-lived, commit-invalidated stream heads."""
import hashlib
import json
import re
import time
import uuid

from sqlalchemy import event, literal_column, select, text
from sqlalchemy.orm import Session

from app import cache
from app.models import EventRecord

POLL_PREFIXES = ('workspace.message.posted', 'workspace.agent.control', 'workspace.tool_result')


def event_type_filter(prefix):
    # Constants let PostgreSQL prove the partial-index predicate even with a
    # generic prepared plan. Preserve the API's existing LIKE-prefix semantics
    # (including the underscore in tool_result); never interpolate user input.
    if prefix in POLL_PREFIXES:
        return EventRecord.type.like(literal_column("'" + prefix + "%'"))
    return EventRecord.type.startswith(prefix)


def _like_prefix_regex(prefix):
    # SQL LIKE semantics for `prefix%`: '_' matches one character, '%' any run.
    out = []
    for ch in prefix:
        out.append('.' if ch == '_' else '.*' if ch == '%' else re.escape(ch))
    return re.compile(''.join(out), re.S)


# Probe the newest end of each (network_id, type, timestamp) range.
# Old rows awaiting vacuum after retention deletes can make forward probes slow.
_TYPES_SKIP_SCAN = text(
    "WITH RECURSIVE t(type) AS ("
    " SELECT max(type) FROM events WHERE network_id = :w"
    " UNION ALL"
    " SELECT (SELECT max(e.type) FROM events e WHERE e.network_id = :w AND e.type < t.type)"
    " FROM t WHERE t.type IS NOT NULL"
    ") SELECT type FROM t WHERE type IS NOT NULL"
)


def _types_key(workspace_id):
    return 'v1events:types:v1:' + str(workspace_id)


def _remember_types(workspace_id, types, *, complete=False):
    # Merge, never replace. A commit racing a scan must survive its publication.
    # A partial set (writes before the first scan) cannot answer a poll.
    client = cache._lazy_client()
    if client is None:
        return
    try:
        fields = {'t:' + kind: '1' for kind in types}
        if complete:
            fields['complete'] = str(time.time())
        key = _types_key(workspace_id)
        with client.pipeline() as pipe:
            pipe.hset(key, mapping=fields)
            pipe.expire(key, 300)
            pipe.execute()
    except Exception:
        # Redis is optional. A cache write failure must never fail a commit.
        return


_USE_LIKE = object()


def _cached_types(workspace_id):
    """Return types, None for a database fill, or _USE_LIKE for a busy fill."""
    client = cache._lazy_client()
    if client is None:
        return None
    key = _types_key(workspace_id)
    try:
        fields = client.hgetall(key)
        age = time.time() - float(fields.get(b'complete', 0))
        # One worker refreshes across the fleet. Never queue SQL connections
        # behind a slow discovery. Other cold readers use the normal LIKE path.
        if age >= 60 and client.set(key + ':fill', '1', nx=True, ex=35):
            return None
        # While refreshing, recent lists still receive committed additions.
        if age < 120:
            return [k[2:].decode() for k in fields if k.startswith(b't:')]
        return _USE_LIKE
    except Exception:
        return None


def workspace_types_matching(db, workspace_id, prefix):
    """Event types present in the workspace that `type LIKE prefix%` matches.

    A recursive skip scan over (network_id, type) costs one index probe per
    distinct type (about 20) instead of reading the workspace's events. Polls
    then filter with type IN (...) and can range-scan (network_id, type,
    timestamp); a LIKE with a bound parameter cannot, so a poll for a rare
    type used to read every heartbeat event in the workspace.
    """
    pattern = _like_prefix_regex(prefix)
    # Browser identity resolution dirties User.last_login_at on every poll.
    # Only pending event changes can affect the type list.
    if any(isinstance(row, EventRecord)
           for group in (db.new, db.dirty, db.deleted) for row in group):
        return None
    pending = str(workspace_id) in db.info.get('poll_head_workspaces', ())
    if not pending:
        cached = _cached_types(workspace_id)
        if cached is _USE_LIKE:
            return None
        if cached is not None:
            return sorted(t for t in cached if pattern.match(t))
    if db.bind.dialect.name == 'postgresql':
        rows = db.execute(_TYPES_SKIP_SCAN, {'w': str(workspace_id)}).scalars().all()
    else:  # SQLite (tests)
        rows = db.execute(select(EventRecord.type).where(
            EventRecord.network_id == workspace_id).distinct()).scalars().all()
    if not pending and str(workspace_id) not in db.info.get('poll_head_workspaces', ()):
        _remember_types(workspace_id, rows, complete=True)
    return sorted(t for t in rows if pattern.match(t))


def _generation_key(workspace_id):
    return 'v1events:head-generation:' + str(workspace_id)


def _dm_generation_key(workspace_id):
    return 'v1events:dm-generation:' + str(workspace_id)


def poll_generation(workspace_id):
    """Current event-write generation of *workspace_id* (changes on every
    committed event write). Poll caches fold it into their keys so a page
    cached before a write is never served after it, whatever the filter."""
    return (cache.get_bytes(_generation_key(workspace_id)) or b'0').hex()


DM_GENERATION_TTL_SECONDS = 7 * 24 * 3600


def dm_generation(workspace_id):
    """Like poll_generation, but changes only on writes that can alter direct
    message history, so DM summaries survive a busy workspace's channel traffic.

    A missing key (never written, expired or evicted) gets a fresh random value
    instead of a fixed default, so an entry cached under an older generation can
    never become current again; callers may cache for longer than this TTL.
    """
    key = _dm_generation_key(workspace_id)
    value = cache.get_bytes(key)
    if value is None:
        value = uuid.uuid4().hex.encode()
        cache.set_bytes(key, value, DM_GENERATION_TTL_SECONDS)
    return value.hex()


def _dm_rewrite_generation_key(workspace_id):
    return 'v1events:dm-rewrite-generation:' + str(workspace_id)


def dm_rewrite_generation(workspace_id):
    """Changes only when existing DM history may have been edited or deleted
    (not on appends), so incremental DM summaries know when to rebuild."""
    key = _dm_rewrite_generation_key(workspace_id)
    value = cache.get_bytes(key)
    if value is None:
        value = uuid.uuid4().hex.encode()
        cache.set_bytes(key, value, DM_GENERATION_TTL_SECONDS)
    return value.hex()


def _was_or_is_dm(row):
    from sqlalchemy import inspect
    added, unchanged, deleted = inspect(row).attrs.visibility.history
    return 'direct' in [*(added or ()), *(unchanged or ()), *(deleted or ())] or row.visibility == 'direct'


def _may_change_dms(row, is_new):
    # Edits and deletes are rare; treat any of them as a possible DM change
    # rather than reasoning about which attributes moved.
    return not is_new or (row.visibility == 'direct' and row.type == 'workspace.message.posted')


@event.listens_for(Session, 'before_flush')
def _remember_event_writes(session, flush_context, instances):
    for row in session.new.union(session.dirty).union(session.deleted):
        if isinstance(row, EventRecord):
            session.info.setdefault('poll_head_workspaces', set()).add(str(row.network_id))
            # Keeping a deleted type in an IN list cannot return deleted rows.
            if row not in session.deleted and row.type:
                changes = session.info.setdefault('poll_new_types', {})
                changes.setdefault(str(row.network_id), set()).add(row.type)
            is_new = row in session.new
            if _may_change_dms(row, is_new):
                session.info.setdefault('dm_workspaces', set()).add(str(row.network_id))
            if not is_new and _was_or_is_dm(row):
                session.info.setdefault('dm_rewrite_workspaces', set()).add(str(row.network_id))


@event.listens_for(Session, 'after_commit')
def _invalidate_committed_heads(session):
    if session.in_nested_transaction():
        return
    for workspace_id, types in session.info.pop('poll_new_types', {}).items():
        _remember_types(workspace_id, types)
    for workspace_id in session.info.pop('poll_head_workspaces', set()):
        # A generation prevents a query started before the commit from later
        # repopulating the current cache with an obsolete head. All ORM event
        # writers are covered, including those publishing before commit.
        cache.set_bytes(_generation_key(workspace_id), uuid.uuid4().hex.encode(), 60)
    for workspace_id in session.info.pop('dm_workspaces', set()):
        cache.set_bytes(_dm_generation_key(workspace_id), uuid.uuid4().hex.encode(), DM_GENERATION_TTL_SECONDS)
    for workspace_id in session.info.pop('dm_rewrite_workspaces', set()):
        cache.set_bytes(_dm_rewrite_generation_key(workspace_id), uuid.uuid4().hex.encode(), DM_GENERATION_TTL_SECONDS)


@event.listens_for(Session, 'after_rollback')
def _discard_rolled_back_heads(session):
    if not session.in_nested_transaction():
        session.info.pop('poll_new_types', None)
        session.info.pop('poll_head_workspaces', None)
        session.info.pop('dm_workspaces', None)
        session.info.pop('dm_rewrite_workspaces', None)


# How long an event may take between its timestamp and becoming visible to
# other polls (persistence restamps it, the request commits soon after).
# Polls never jump their cursor into this window; re-reading it is harmless,
# connectors drop duplicates by id.
HEAD_SETTLE_MS = 5000


def stream_head(db, workspace_id, prefix, channel=None, target=None):
    scope = json.dumps([str(workspace_id), prefix, channel, target], separators=(',', ':'))
    key = 'v1events:stream-head:' + hashlib.sha256(scope.encode()).hexdigest() + ':' + poll_generation(workspace_id)

    def fetch():
        # Only settled events: one still being routed or committed may become
        # visible later with an earlier timestamp, and a cursor already past it
        # would skip it for good.
        settled = int(time.time() * 1000) - HEAD_SETTLE_MS
        query = select(EventRecord.id, EventRecord.timestamp).where(
            EventRecord.network_id == workspace_id, EventRecord.timestamp <= settled)
        if prefix:
            query = query.where(event_type_filter(prefix))
        if channel:
            query = query.where(EventRecord.target == 'channel/' + channel)
        elif target:
            query = query.where(EventRecord.target == target)
        row = db.execute(query.order_by(EventRecord.timestamp.desc(), EventRecord.id.desc()).limit(1)).first()
        return {'id': row.id, 'timestamp': row.timestamp} if row else None

    # Null heads are cached too: streams that have never had an event are a
    # common source of repeated cursor-free polls. External SQL writers are
    # bounded by this TTL even if they bypass the ORM commit hook.
    return cache.json_singleflight(key, 1.0, fetch)


def resume_cursor(head, newest, incoming):
    # A cached head may predate the message query. Never move backward from a
    # returned event or valid incoming cursor. At equal timestamps prefer the
    # DB-ordered position, avoiding a Python-vs-PostgreSQL collation mismatch.
    position = newest or incoming
    if head and (not position or head['timestamp'] > position['timestamp']):
        position = head
    return position['id'] if position else None


# Agent wake-up publishing hooks live next to these poll-cache hooks and must be
# registered wherever events are written (see app/services/agent_stream.py).
from app.services import agent_stream as _agent_stream  # noqa: E402,F401
