"""event_by_id fetches through the primary key and checks scope in Python."""
from uuid import uuid4

from app.models import EventRecord
from app.services.event_lookup import event_by_id


def _add(db, ws, **kw):
    row = EventRecord(id=str(uuid4()), network_id=ws, type=kw.get('type', 'workspace.message.posted'),
                      source='human:a@b.test', target=kw.get('target', 'channel/general'),
                      payload={'content': 'x'}, metadata_={}, timestamp=1, visibility='channel')
    db.add(row)
    db.commit()
    return row.id


def test_found_only_in_its_own_workspace_thread_and_type(db, workspace):
    ws = workspace['id']
    eid = _add(db, ws)
    assert event_by_id(db, eid, ws).id == eid
    assert event_by_id(db, eid, ws, type='workspace.message.posted', target='channel/general').id == eid
    assert event_by_id(db, eid, str(uuid4())) is None
    assert event_by_id(db, eid, ws, target='channel/other') is None
    assert event_by_id(db, eid, ws, type='workspace.message.status') is None
    assert event_by_id(db, eid, ws, lock=True).id == eid


def test_missing_or_bad_ids(db, workspace):
    ws = workspace['id']
    assert event_by_id(db, None, ws) is None
    assert event_by_id(db, '', ws) is None
    assert event_by_id(db, {'x': 1}, ws) is None
    assert event_by_id(db, str(uuid4()), ws) is None


def test_query_filters_on_the_id_only(db, workspace):
    """The SQL must not carry scope filters, or PostgreSQL may skip the primary key."""
    from sqlalchemy import event as sa_event
    statements = []
    listener = lambda conn, cursor, statement, *a: statements.append(statement)  # noqa: E731
    sa_event.listen(db.get_bind(), 'before_cursor_execute', listener)
    try:
        event_by_id(db, _add(db, workspace['id']), workspace['id'], type='workspace.message.posted', target='channel/general')
    finally:
        sa_event.remove(db.get_bind(), 'before_cursor_execute', listener)
    lookup = [s for s in statements if s.lstrip().upper().startswith('SELECT') and 'FROM events' in s][-1]
    where = lookup.split('WHERE', 1)[1]
    assert 'events.id' in where and 'network_id' not in where and 'target' not in where and 'type' not in where
