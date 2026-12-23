import json
import uuid
from types import SimpleNamespace
import pytest
from app.models import Channel, EventRecord
from app.services.thread_activity import reply_requester, thread_activity, timer_requester
from tests.test_people_messaging import people, _as

ME = 'adam@acme.test'
OTHER = 'mia@acme.test'


@pytest.fixture(autouse=True)
def frozen_unread_clock(monkeypatch):
    from app.services.unread_window import UNREAD_WINDOW_MS
    monkeypatch.setattr('app.services.unread_window.time', lambda: UNREAD_WINDOW_MS / 1000)


def event(db, workspace, channel, source, timestamp, *, kind='chat', metadata=None, payload=None, visibility='channel'):
    row = EventRecord(id=str(uuid.uuid4()), network_id=workspace['id'], target=f'channel/{channel}',
                      source=source, type='workspace.message.posted', timestamp=timestamp,
                      visibility=visibility, payload={'content': 'Message', 'message_type': kind, **(payload or {})},
                      metadata_=metadata or {})
    db.add(row)
    db.flush()
    return row


def test_counts_incoming_chat_and_only_highlights_own_agent_completion(db, workspace):
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first()
    event(db, workspace, ch.name, 'human:user', 101, payload={'sender_id': ME})
    event(db, workspace, ch.name, f'human:{OTHER}', 102)
    event(db, workspace, ch.name, 'openagents:agent-alpha', 103, kind='thinking')
    event(db, workspace, ch.name, 'openagents:agent-alpha', 104, kind='status')
    event(db, workspace, ch.name, 'openagents:agent-alpha', 105, metadata={'requester_email': ME})
    event(db, workspace, ch.name, 'openagents:agent-alpha', 106, metadata={'requester_email': OTHER})
    event(db, workspace, ch.name, f'human:{OTHER}', 107, visibility='direct')
    activity = thread_activity(db, workspace['id'], [ch], {ch.name: 100}, ME)[ch.name]
    assert activity == {'read_at': 100, 'unread_count': 3, 'completion_at': 105}
    assert thread_activity(db, workspace['id'], [ch], {ch.name: 105}, ME)[ch.name] == {
        'read_at': 105, 'unread_count': 1, 'completion_at': None}


def test_requester_survives_human_conversation_and_can_follow_explicit_parent(db, workspace):
    ch = workspace['channel']['name']
    original = event(db, workspace, ch, 'human:user', 100,
                     payload={'sender_id': ME}, metadata={'target_agents': ['agent-alpha']})
    event(db, workspace, ch, f'human:{OTHER}', 101, metadata={'target_agents': ['__no_response__']})
    assert reply_requester(db, workspace['id'], 'openagents:agent-alpha', f'channel/{ch}', {}) == ME
    newer = event(db, workspace, ch, f'human:{OTHER}', 102, metadata={'target_agents': ['agent-alpha']})
    assert reply_requester(db, workspace['id'], 'openagents:agent-alpha', f'channel/{ch}', {}) is None
    assert reply_requester(db, workspace['id'], 'openagents:agent-alpha', f'channel/{ch}', {'in_reply_to': original.id}) == ME
    assert reply_requester(db, workspace['id'], 'openagents:unknown', f'channel/{ch}', {}) is None
    assert reply_requester(db, workspace['id'], 'openagents:agent-alpha', 'channel/another', {'in_reply_to': newer.id}) is None



def test_reply_to_an_agents_own_timer_belongs_to_the_person_it_was_working_for(db, workspace):
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first().name
    agent = 'openagents:agent-alpha'
    args = (db, workspace['id'], ch, agent)
    assert timer_requester(*args, 500) is None
    event(db, workspace, ch, f'human:{ME}', 100, metadata={'target_agents': ['agent-alpha']})
    event(db, workspace, ch, agent, 110, kind='status')
    # Set while working on ME's request; a later request by someone else does not take it over.
    event(db, workspace, ch, f'human:{OTHER}', 200, metadata={'target_agents': ['agent-alpha']})
    assert timer_requester(*args, 150) == ME
    assert timer_requester(*args, 250) == OTHER
    assert timer_requester(*args, 50) is None
    assert timer_requester(db, workspace['id'], ch, 'openagents:someone-else', 250) is None
    # The fired timer carries the requester, so the reply to it is attributed
    # and a timer set during that reply still belongs to the same person.
    fired = event(db, workspace, ch, 'system:timer', 300, metadata={'target_agents': ['agent-alpha'], 'requester_email': ME})
    assert reply_requester(db, workspace['id'], agent, f'channel/{ch}', {'in_reply_to': fired.id}) == ME
    assert reply_requester(db, workspace['id'], agent, f'channel/{ch}', {}) is None  # two people asked since its last answer
    event(db, workspace, ch, agent, 310, metadata={'requester_email': ME})
    assert timer_requester(*args, 320) == ME


def test_thirty_day_boundary_preserves_read_marker_and_history(db, workspace, monkeypatch):
    from app.services.unread_window import UNREAD_WINDOW_MS
    cutoff = 1_800_000_000_000
    monkeypatch.setattr('app.services.unread_window.time', lambda: (cutoff + UNREAD_WINDOW_MS) / 1000)
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first()
    for at in (cutoff - 1, cutoff, cutoff + 1):
        event(db, workspace, ch.name, 'openagents:agent-alpha', at, metadata={'requester_email': ME})
    got = thread_activity(db, workspace['id'], [ch], {ch.name: 100}, ME)[ch.name]
    assert got == {'read_at': 100, 'unread_count': 2, 'completion_at': cutoff + 1}
    assert thread_activity(db, workspace['id'], [ch], {ch.name: cutoff}, ME)[ch.name]['unread_count'] == 1
    assert db.query(EventRecord).filter_by(network_id=workspace['id']).filter(EventRecord.timestamp == cutoff - 1).count() == 1
    # A rolling window expires existing unread messages without marking them read.
    monkeypatch.setattr('app.services.unread_window.time', lambda: (cutoff + UNREAD_WINDOW_MS + 2) / 1000)
    assert thread_activity(db, workspace['id'], [ch], {ch.name: 100}, ME)[ch.name] == {
        'read_at': 100, 'unread_count': 0, 'completion_at': None}


def test_discovery_activity_is_scoped_to_signed_in_person(client, workspace, db, people):
    name = workspace['channel']['name']
    event(db, workspace, name, 'openagents:agent-alpha', 150, metadata={'requester_email': ME})
    event(db, workspace, name, f'human:{ME}', 160)
    db.commit()
    params = {'network': workspace['id'], 'read_at': json.dumps({name: 100, 'not-visible': 0})}
    adam = client.get('/v1/discover', params=params, headers=_as('adam', workspace)).json()['data']['channels']
    mia = client.get('/v1/discover', params=params, headers=_as('mia', workspace)).json()['data']['channels']
    a = next(c for c in adam if c['address'] == f'channel/{name}')
    m = next(c for c in mia if c['address'] == f'channel/{name}')
    assert (a['unread_count'], a['completion_at']) == (1, 150)
    assert (m['unread_count'], m['completion_at']) == (2, None)
    assert not any(c['address'] == 'channel/not-visible' for c in adam)


@pytest.mark.parametrize('markers', ['[]', '{"thread": -1}', '{"thread": true}', 'bad'])
def test_invalid_read_markers_rejected(client, workspace, markers):
    response = client.get('/v1/discover', params={'network': workspace['id'], 'read_at': markers},
                          headers={'X-Workspace-Token': workspace['token']})
    assert response.status_code == 400


def test_unread_counts_stop_at_the_cap_clients_display_as_99_plus(db, workspace):
    from app.services.thread_activity import UNREAD_CAP
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first()
    event(db, workspace, ch.name, 'openagents:agent-alpha', 101, metadata={'requester_email': ME})  # oldest
    for ts in range(102, 102 + UNREAD_CAP + 50):
        event(db, workspace, ch.name, f'human:{OTHER}', ts)
    activity = thread_activity(db, workspace['id'], [ch], {ch.name: 100}, ME)[ch.name]
    assert activity['unread_count'] == UNREAD_CAP
    assert activity['completion_at'] is None, 'only the newest UNREAD_CAP unread messages are read'
    event(db, workspace, ch.name, 'openagents:agent-alpha', 1000, metadata={'requester_email': ME})
    assert thread_activity(db, workspace['id'], [ch], {ch.name: 100}, ME)[ch.name]['completion_at'] == 1000


@pytest.fixture
def kept(monkeypatch):
    """An in-memory stand-in for Redis, plus a record of where each scan started."""
    import app.services.thread_activity as ta
    store, scans = {}, []
    monkeypatch.setattr(ta.cache, 'get_bytes', store.get)
    monkeypatch.setattr(ta.cache, 'set_bytes', lambda key, value, ttl: store.__setitem__(key, value))
    scan = ta._thread_activity_python

    def recorded(db, workspace_id, markers, *rest):
        scans.append(dict(markers))
        return scan(db, workspace_id, markers, *rest)
    monkeypatch.setattr(ta, '_thread_activity_python', recorded)
    clock = SimpleNamespace(now=10_000_000, store=store, scans=scans)
    monkeypatch.setattr(ta, '_now_ms', lambda: clock.now)
    return clock


def test_a_later_poll_only_reads_what_arrived_since_the_last_one(db, workspace, kept):
    from app.services.thread_activity import SETTLE_MS
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first()
    old = kept.now - 10 * SETTLE_MS
    event(db, workspace, ch.name, f'human:{OTHER}', old + 1)
    event(db, workspace, ch.name, 'openagents:agent-alpha', old + 2, metadata={'requester_email': ME})
    for ts in range(old + 3, old + 40):
        event(db, workspace, ch.name, 'openagents:agent-alpha', ts, kind='status')
    poll = lambda at=old: thread_activity(db, workspace['id'], [ch], {ch.name: at}, ME)[ch.name]
    assert poll() == {'read_at': old, 'unread_count': 2, 'completion_at': old + 2}
    assert kept.scans == [{ch.name: old}]

    kept.now += 5_000
    event(db, workspace, ch.name, f'human:{OTHER}', kept.now - 1)
    assert poll() == {'read_at': old, 'unread_count': 3, 'completion_at': old + 2}
    assert kept.scans[-1] == {ch.name: kept.now - 5_000 - SETTLE_MS}, 'starts where the first poll settled'
    # The newest message is inside the settle window: read again, counted once.
    kept.now += 5_000
    assert poll()['unread_count'] == 3
    # Once settled it is stored and no longer read.
    kept.now += 2 * SETTLE_MS
    assert poll()['unread_count'] == 3
    kept.now += 1_000
    assert poll()['unread_count'] == 3
    assert kept.scans[-1][ch.name] > kept.now - 2 * SETTLE_MS

    # Reading the thread moves the marker: the stored count is not reused.
    assert poll(old + 2) == {'read_at': old + 2, 'unread_count': 1, 'completion_at': None}
    assert kept.scans[-1] == {ch.name: old + 2}
    # Another person has their own count.
    mine = thread_activity(db, workspace['id'], [ch], {ch.name: old}, OTHER)[ch.name]
    assert mine['unread_count'] == 1 and kept.scans[-1] == {ch.name: old}


def test_a_row_stamped_late_is_still_counted_and_everything_is_recounted_in_time(db, workspace, kept):
    from app.services.thread_activity import RECOUNT_MS, SETTLE_MS
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first()
    old = kept.now - 10 * SETTLE_MS
    poll = lambda: thread_activity(db, workspace['id'], [ch], {ch.name: old}, ME)[ch.name]['unread_count']
    assert poll() == 0
    # Committed after that poll, with a timestamp from just before it.
    event(db, workspace, ch.name, f'human:{OTHER}', kept.now - SETTLE_MS + 500)
    kept.now += 1_000
    assert poll() == 1
    # A row dated before anything stored (imported history) waits for the recount.
    event(db, workspace, ch.name, f'human:{OTHER}', old + 5)
    kept.now += 1_000
    assert poll() == 1
    kept.now += RECOUNT_MS
    assert poll() == 2 and kept.scans[-1] == {ch.name: old}


def test_stored_counts_respect_the_cap_and_first_loads_go_in_groups(db, workspace, kept):
    from app.services.thread_activity import COLD_BATCH, SETTLE_MS, UNREAD_CAP
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first()
    old = kept.now - 10 * SETTLE_MS
    for ts in range(old + 1, old + 1 + UNREAD_CAP + 20):
        event(db, workspace, ch.name, f'human:{OTHER}', ts)
    poll = lambda: thread_activity(db, workspace['id'], [ch], {ch.name: old}, ME)[ch.name]
    assert poll()['unread_count'] == UNREAD_CAP
    kept.now += 1_000
    event(db, workspace, ch.name, 'openagents:agent-alpha', kept.now - 1, metadata={'requester_email': ME})
    assert poll() == {'read_at': old, 'unread_count': UNREAD_CAP, 'completion_at': kept.now - 1}

    many = [SimpleNamespace(name=f'bulk-{i}') for i in range(COLD_BATCH + 3)]
    kept.scans.clear()
    thread_activity(db, workspace['id'], many, {c.name: old for c in many}, ME)
    assert [len(s) for s in kept.scans] == [COLD_BATCH, 3]
    kept.now += 1_000
    thread_activity(db, workspace['id'], many, {c.name: old for c in many}, ME)
    assert [len(s) for s in kept.scans][2:] == [COLD_BATCH + 3], 'once counted, one query covers them all'


def test_a_first_load_too_large_for_one_request_is_finished_by_the_next_polls(db, workspace, kept, monkeypatch):
    import app.services.thread_activity as ta
    ch = db.query(Channel).filter_by(workspace_id=workspace['id']).first()
    old = kept.now - 10 * ta.SETTLE_MS
    event(db, workspace, ch.name, f'human:{OTHER}', old + 1)
    many = [SimpleNamespace(name=f'bulk-{i}') for i in range(2 * ta.COLD_BATCH)] + [ch]
    markers = {c.name: old for c in many}
    # Every group of first counts takes two fifths of the budget.
    ticks = iter(range(1000))
    monkeypatch.setattr(ta, 'monotonic', lambda: next(ticks) * ta.COLD_BUDGET_MS * 0.4 / 1000)
    first = thread_activity(db, workspace['id'], many, markers, ME)
    assert len(first) == 2 * ta.COLD_BATCH and ch.name not in first, 'no answer rather than a wrong zero'
    assert all(entry == {'read_at': old, 'unread_count': 0, 'completion_at': None} for entry in first.values())
    kept.now += 1_000
    second = thread_activity(db, workspace['id'], many, markers, ME)
    assert len(second) == len(many) and second[ch.name]['unread_count'] == 1
    assert kept.scans[-1] == {ch.name: old} and len(kept.scans[-2]) == 2 * ta.COLD_BATCH


def test_a_fired_timer_names_the_person_the_agent_was_working_for(client, workspace, db, monkeypatch):
    import asyncio
    from datetime import datetime, timedelta, timezone
    from app import database
    from app.main import _fire_due
    from app.models import TimerRecord
    from tests.conftest import TestingSessionLocal
    name = workspace['channel']['name']
    now = datetime.now(timezone.utc)
    asked = int((now - timedelta(minutes=10)).timestamp() * 1000)
    event(db, workspace, name, f'human:{ME}', asked, metadata={'target_agents': ['agent-alpha']})
    db.add(TimerRecord(workspace_id=workspace['id'], channel_name=name, created_by='openagents:agent-alpha',
                       message='Check the build', delay_seconds=300, created_at=now - timedelta(minutes=9),
                       fires_at=now - timedelta(minutes=4), status='active'))
    db.commit()
    monkeypatch.setattr(database, 'SessionLocal', TestingSessionLocal)
    asyncio.run(_fire_due())
    db.expire_all()
    fired = db.query(EventRecord).filter_by(network_id=workspace['id'], source='system:timer').one()
    assert fired.metadata_['requester_email'] == ME
    assert fired.metadata_['target_agents'] == ['agent-alpha']
