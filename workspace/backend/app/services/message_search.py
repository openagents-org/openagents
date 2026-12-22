"""Bounded, newest-first message search for the thread list.

A substring search over message text has no usable index, so reading a whole
workspace's history in one statement ran into the 30 s statement timeout on
busy workspaces and the thread list showed "no matching threads" (2026-12-07).

Instead the search reads newest-first in fixed windows of message rows. Each
request stops when it has a page of threads, runs out of its time budget, or
reaches the start of history, and returns a cursor so the client can continue
further back. The cost of one request is bounded however large the workspace.
"""
import time
from contextlib import contextmanager

from sqlalchemy import and_, case, literal, literal_column, or_, select, text
from sqlalchemy.exc import OperationalError

from app.models import Channel, EventRecord
from app.services.poll_queries import event_type_filter

MESSAGE_TYPE = "workspace.message.posted"
# What the chat view hides (frontend loadHistory excludes the same types), so
# a search never lands on text the thread itself does not show.
HIDDEN_MESSAGE_TYPES = ("thinking", "status", "todos")
WINDOW_ROWS = 2000
# How long one request keeps reading older windows. Once something matched,
# show it soon rather than holding it back to fill the page.
TIME_BUDGET_SECONDS = 2.0
TIME_BUDGET_WITH_HITS_SECONDS = 0.5
WINDOW_STATEMENT_TIMEOUT_MS = 5000
SNIPPET_BEFORE = 24
SNIPPET_LENGTH = 120
QUERY_CANCELED = "57014"


def escape_like(value):
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def parse_cursor(raw):
    """`<timestamp>:<event id>` → (timestamp, id). Raises ValueError."""
    ts, sep, event_id = (raw or "").partition(":")
    if not sep or not event_id:
        raise ValueError("bad cursor")
    return int(ts), event_id


def format_cursor(position):
    return f"{position[0]}:{position[1]}" if position else None


def _older_than(position):
    ts, event_id = position
    # The plain `timestamp <=` bound lets PostgreSQL range-scan the index;
    # it cannot use the OR alone.
    return and_(EventRecord.timestamp <= ts, or_(
        EventRecord.timestamp < ts,
        and_(EventRecord.timestamp == ts, EventRecord.id < event_id),
    ))


def _at_or_newer(position):
    ts, event_id = position
    return and_(EventRecord.timestamp >= ts, or_(
        EventRecord.timestamp > ts,
        and_(EventRecord.timestamp == ts, EventRecord.id >= event_id),
    ))


def _newest_first(query):
    return query.order_by(EventRecord.timestamp.desc(), EventRecord.id.desc())


def _scope(workspace_id, cursor):
    # The literal type prefix matches idx_events_poll_message's predicate,
    # whose (network_id, timestamp desc, id desc) order is the scan order.
    clauses = [EventRecord.network_id == workspace_id, event_type_filter(MESSAGE_TYPE)]
    if cursor:
        clauses.append(_older_than(cursor))
    return clauses


def _window_floor(db, workspace_id, cursor):
    """Oldest row of the next window, or None when the window reaches the
    start of history. Reads only the index (no message bodies)."""
    row = db.execute(_newest_first(
        select(EventRecord.timestamp, EventRecord.id).where(*_scope(workspace_id, cursor))
    ).offset(WINDOW_ROWS - 1).limit(1)).one_or_none()
    return (row.timestamp, row.id) if row else None


def _dm_pair():
    # Same ordering as the conversation list (conversation_queries._columns),
    # so a hit maps onto the DM row's `dm:<a>,<b>` id.
    s, t = EventRecord.source, EventRecord.target
    return case((s <= t, s), else_=t), case((s > t, s), else_=t)


def _not_in_deleted_thread(workspace_id):
    """Messages of a deleted thread stay in history, but the thread list
    does not show the thread (it lists `status != 'deleted'`), so a hit
    there would take a page slot for nothing. The subquery reads only the
    workspace's deleted channels (idx_channels_workspace_status) and is
    evaluated once per statement; DMs and targets without a channel row
    are not affected."""
    deleted = select(literal("channel/") + Channel.name).where(
        Channel.workspace_id == workspace_id, Channel.status == "deleted")
    return EventRecord.target.notin_(deleted)


def _window_matches(db, workspace_id, cursor, floor, pattern, read_filters):
    content = EventRecord.payload["content"].as_string()
    message_type = EventRecord.payload["message_type"].as_string()
    dm_a, dm_b = _dm_pair()
    query = select(
        EventRecord.id, EventRecord.timestamp, EventRecord.target, EventRecord.visibility,
        dm_a.label("dm_a"), dm_b.label("dm_b"),
    ).where(
        *_scope(workspace_id, cursor),
        or_(message_type.is_(None), message_type.notin_(HIDDEN_MESSAGE_TYPES)),
        content.ilike(pattern, escape="\\"),
        _not_in_deleted_thread(workspace_id),
        *read_filters,
    )
    if floor:
        query = query.where(_at_or_newer(floor))
    return db.execute(_newest_first(query)).all()


def thread_key(row):
    """The thread-list id a hit belongs to: a channel's name or `dm:<a>,<b>`."""
    if row.target.startswith("channel/"):
        return row.target[len("channel/"):]
    if row.visibility == "direct":
        return f"dm:{row.dm_a},{row.dm_b}"
    return row.target


def make_snippet(content, query):
    """A one-line excerpt around the first match."""
    flat = " ".join((content or "").split())
    at = flat.lower().find(query.lower())
    if at < 0:
        return flat[:SNIPPET_LENGTH]
    start = max(0, at - SNIPPET_BEFORE)
    if start:
        # Start on a word boundary when the lead-in has one, so a mention
        # token is not cut in half.
        space = flat.find(" ", start, at)
        if space >= 0:
            start = space + 1
    end = min(len(flat), start + SNIPPET_LENGTH)
    return ("…" if start else "") + flat[start:end] + ("…" if end < len(flat) else "")


def _is_query_canceled(exc):
    return getattr(getattr(exc, "orig", None), "pgcode", None) == QUERY_CANCELED


@contextmanager
def _window_statement_timeout(db):
    if db.get_bind().dialect.name != "postgresql":
        yield
        return
    from app.db_timeouts import STATEMENT_TIMEOUT_MS
    db.execute(text("SELECT set_config('statement_timeout', :ms, true)"),
               {"ms": str(int(WINDOW_STATEMENT_TIMEOUT_MS))})
    yield
    # Only on success: a canceled statement aborts the transaction and the
    # caller's rollback resets SET LOCAL anyway.
    db.execute(text("SELECT set_config('statement_timeout', :ms, true)"),
               {"ms": str(int(STATEMENT_TIMEOUT_MS))})


def search_messages(db, workspace_id, query, *, cursor=None, limit=30, read_filters=()):
    """Newest matching message per thread, newest first.

    Returns {hits, next_cursor, has_more, scanned_until, timed_out}.
    While `has_more`, pass `next_cursor` back to continue further back (None
    means from the newest message: the first window timed out). Once the
    start of history has been searched `has_more` is false. `scanned_until`
    is the timestamp the search has covered back to.
    """
    pattern = f"%{escape_like(query)}%"
    started = time.monotonic()
    hits = {}  # thread key → hit row, newest first (dict keeps insertion order)
    position = cursor
    next_cursor = None
    has_more = False
    timed_out = False

    while True:
        try:
            with _window_statement_timeout(db):
                floor = _window_floor(db, workspace_id, position)
                rows = _window_matches(db, workspace_id, position, floor, pattern, read_filters)
        except OperationalError as exc:
            if not _is_query_canceled(exc):
                raise
            # This window took too long: return what earlier windows found
            # and let the client retry from the same place (None = newest).
            db.rollback()
            timed_out, has_more, next_cursor = True, True, position
            break

        page_full = False
        for row in rows:
            key = thread_key(row)
            if key not in hits:
                if len(hits) >= limit:
                    # A new thread past the page: continue just before it.
                    page_full = True
                    break
                hits[key] = row
            position = (row.timestamp, row.id)
        if page_full:
            has_more, next_cursor = True, position
            break
        if floor is None:
            break
        position = floor
        budget = TIME_BUDGET_WITH_HITS_SECONDS if hits else TIME_BUDGET_SECONDS
        if len(hits) >= limit or time.monotonic() - started >= budget:
            has_more, next_cursor = True, floor
            break

    contents = {}
    if hits:
        ids = [row.id for row in hits.values()]
        contents = dict(db.execute(
            select(EventRecord.id, EventRecord.payload["content"].as_string())
            .where(EventRecord.network_id == workspace_id, EventRecord.id.in_(ids))
        ).all())
    return {
        "hits": [{
            "id": row.id,
            "thread": key,
            "target": row.target,
            "timestamp": row.timestamp,
            "snippet": make_snippet(contents.get(row.id), query),
        } for key, row in hits.items()],
        "next_cursor": format_cursor(next_cursor),
        "has_more": has_more,
        "scanned_until": next_cursor[0] if next_cursor else None,
        "timed_out": timed_out,
    }
