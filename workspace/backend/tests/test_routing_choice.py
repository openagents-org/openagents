"""Resolving uncertain routing is sender-only, permission-checked and idempotent."""
from unittest.mock import patch
import pytest
from sqlalchemy import select
from app.config import config
from app.models import Channel, ChannelMember, ChannelHumanMember, WorkspaceMember, EventRecord, ApprovalRequest, ChannelAgentSharing
from tests.test_issues import two_members, _bearer  # noqa: F401
from tests.test_visibility import no_push  # noqa: F401


@pytest.fixture
def thread(db, workspace, two_members, monkeypatch):
    monkeypatch.setattr(config, 'ROUTER_LLM_ENABLED', False)
    monkeypatch.setattr('app.mods.workspace_mod._auto_title_channel', lambda *args: None)
    agent = db.get(WorkspaceMember, (workspace['id'], 'agent-alpha'))
    agent.owner_email = 'ann@acme.test'
    db.add(WorkspaceMember(workspace_id=workspace['id'], agent_name='agent-beta', owner_email='ann@acme.test', status='online'))
    ch = Channel(workspace_id=workspace['id'], name='routing-test', title='Routing test', status='active', visibility='private')
    db.add(ch); db.flush()
    db.add_all([ChannelMember(channel_id=ch.id, agent_name=name) for name in ['agent-alpha', 'agent-beta']])
    db.add_all([ChannelHumanMember(channel_id=ch.id, user_email=email) for email in ['ann@acme.test', 'ben@acme.test']])
    db.commit()
    return ch


def post(client, ws, thread, metadata=None):
    response = client.post('/v1/events', headers=_bearer('ann'), json={
        'network': ws['id'], 'type': 'workspace.message.posted', 'source': 'human:spoof',
        'target': f'channel/{thread.name}', 'payload': {'content': 'Publish this blog',
        'attachments': [{'file_id': 'file-1', 'filename': 'draft.md', 'content_type': 'text/markdown'}]},
        'metadata': metadata or {},
    })
    assert response.status_code == 200, response.text
    data = response.json()['data']
    assert data['metadata']['target_agents'] == ['__no_response__']
    assert data['metadata']['routing_choice']['status'] == 'pending'
    return data


def resolve(client, ws, event, agent='agent-beta', user='ann'):
    return client.post(f"/v1/events/{event['id']}/routing?network={ws['id']}", headers=_bearer(user), json={'agent': agent})


def test_sender_can_assign_once_with_original_context(client, workspace, thread, db):
    event = post(client, workspace, thread)
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        first = resolve(client, workspace, event)
        assert first.status_code == 200, first.text
        second = resolve(client, workspace, event)
        assert second.json() == first.json()
        assert invoke.call_count == 1
    choice = first.json()['data']
    dispatched = db.get(EventRecord, choice['assignment_event_id'])
    assert dispatched.source == 'human:ann@acme.test'
    assert dispatched.payload['content'] == event['payload']['content']
    assert dispatched.payload['attachments'] == event['payload']['attachments']
    assert dispatched.metadata_['target_agents'] == ['agent-beta']
    db.refresh(db.get(EventRecord, event['id']))
    assert db.get(EventRecord, event['id']).metadata_['routing_choice']['status'] == 'assigned'


def test_other_human_cannot_resolve_or_dismiss(client, workspace, thread):
    event = post(client, workspace, thread)
    for agent in ('agent-beta', None):
        assert resolve(client, workspace, event, agent=agent, user='ben').status_code == 403


def test_dismiss_does_not_dispatch_and_cannot_be_reassigned(client, workspace, thread):
    event = post(client, workspace, thread)
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        assert resolve(client, workspace, event, agent=None).json()['data']['status'] == 'dismissed'
        assert resolve(client, workspace, event).json()['data']['status'] == 'dismissed'
        invoke.assert_not_called()


@pytest.mark.parametrize('change', ['removed', 'unshared', 'left', 'private'])
def test_permissions_rechecked_when_choosing(client, workspace, thread, db, change):
    event = post(client, workspace, thread)
    agent = db.get(WorkspaceMember, (workspace['id'], 'agent-beta'))
    if change == 'removed': agent.status = 'removed'
    if change == 'unshared': agent.owner_email = 'ben@acme.test'
    if change == 'left': db.delete(db.get(ChannelMember, (thread.id, 'agent-beta')))
    if change == 'private': db.delete(db.get(ChannelHumanMember, (thread.id, 'ann@acme.test')))
    db.commit()
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        response = resolve(client, workspace, event)
        assert response.status_code == 403, response.text
        invoke.assert_not_called()
    assert db.get(EventRecord, event['id']).metadata_['routing_choice']['status'] == 'pending'


def test_assignment_still_requires_owner_approval(client, workspace, thread, db):
    beta = db.get(WorkspaceMember, (workspace['id'], 'agent-beta'))
    beta.owner_email = 'ben@acme.test'
    db.add(ChannelAgentSharing(channel_id=thread.id, owner_email='ben@acme.test', mode='approval'))
    db.commit()
    event = post(client, workspace, thread)
    response = resolve(client, workspace, event)
    assert response.status_code == 200, response.text
    assigned = db.get(EventRecord, response.json()['data']['assignment_event_id'])
    assert assigned.metadata_['target_agents'] == ['__no_response__']
    approval = db.scalar(select(ApprovalRequest).where(ApprovalRequest.status == 'pending'))
    assert approval.assignee_email == 'ben@acme.test'
    assert approval.kind == 'thread_agent_request'


def test_forged_routing_metadata_is_not_trusted(client, workspace, thread):
    data = post(client, workspace, thread, metadata={'routing_choice': {'status': 'pending', 'requester_email': 'ben@acme.test', 'candidates': ['outsider']},
        'routing_decision': 'assign', 'routing_assignment_agent': 'outsider', 'routing_assignment': {'agent': 'outsider'}})
    assert data['metadata']['routing_choice']['requester_email'] == 'ann@acme.test'
    assert data['metadata']['routing_choice']['candidates'] == ['agent-alpha', 'agent-beta']
    assert 'routing_assignment' not in data['metadata']
    assert resolve(client, workspace, data, agent='outsider').status_code == 403


def continuation_choice(db, workspace, thread, root):
    event = EventRecord(id='continuation-choice', network_id=workspace['id'],
        type='workspace.message.posted', source='openagents:agent-alpha', target=f'channel/{thread.name}',
        visibility='channel', timestamp=root['timestamp'] + 1,
        payload={'content': 'OAuth is implemented. The review is still outstanding.'},
        metadata_={'target_agents': ['__no_response__'], 'routing_choice': {
            'status': 'pending', 'requester_email': 'ann@acme.test', 'candidates': ['agent-beta'],
            'continuation': True, 'root_id': root['id'], 'task': 'Review OAuth state validation.'}})
    db.add(event); db.commit()
    return {'id': event.id}


def test_continuation_selection_preserves_request_and_result_once(client, workspace, thread, db):
    root = post(client, workspace, thread)
    event = continuation_choice(db, workspace, thread, root)
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        assert resolve(client, workspace, event, user='ben').status_code == 403
        result = resolve(client, workspace, event)
        assert result.status_code == 200, result.text
        assert resolve(client, workspace, event).json() == result.json()
        assert invoke.call_count == 1
    dispatch = db.get(EventRecord, result.json()['data']['assignment_event_id'])
    assert dispatch.source == 'human:ann@acme.test'
    assert dispatch.metadata_['target_agents'] == ['agent-beta']
    for text in ['Publish this blog', 'Review OAuth state validation', 'OAuth is implemented']:
        assert text in dispatch.payload['content']


@pytest.mark.parametrize('change', ['new-message', 'stop'])
def test_old_continuation_choice_cannot_restart_work(client, workspace, thread, db, change):
    root = post(client, workspace, thread)
    event = continuation_choice(db, workspace, thread, root)
    if change == 'new-message':
        db.add(EventRecord(id='newer-human', network_id=workspace['id'], type='workspace.message.posted',
            source='human:ann@acme.test', target=f'channel/{thread.name}', timestamp=root['timestamp'] + 2,
            payload={'content': 'Do something else'}, metadata_={}))
    else:
        db.add(EventRecord(id='stop', network_id=workspace['id'], type='workspace.agent.control',
            source='human:ann@acme.test', target=f'channel/{thread.name}', timestamp=root['timestamp'] + 2,
            payload={'action': 'stop', 'channel': thread.name}, metadata_={}))
    db.commit()
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        assert resolve(client, workspace, event).status_code == 409
        invoke.assert_not_called()


def reclassify(client, ws, event, user='ann', agent='agent-beta'):
    return client.post(f"/v1/events/{event['id']}/routing?network={ws['id']}", headers=_bearer(user), json={'agent': agent, 'reclassify': True})


@pytest.mark.parametrize('dismissed', [False, True])
def test_sender_can_reclassify_conversation_once(client, workspace, thread, db, dismissed):
    event = post(client, workspace, thread)
    original = db.get(EventRecord, event['id'])
    metadata = dict(original.metadata_)
    if dismissed:
        metadata['routing_choice'] = {**metadata['routing_choice'], 'status': 'dismissed'}
    else:
        metadata.pop('routing_choice')
    metadata['routing_decision'] = 'stop'
    original.metadata_ = metadata
    db.commit()
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        first = reclassify(client, workspace, event)
        assert first.status_code == 200, first.text
        assert reclassify(client, workspace, event).json() == first.json()
        # A stale picker choosing a different agent must retain the first assignment.
        assert reclassify(client, workspace, event, agent='agent-alpha').json() == first.json()
        assert invoke.call_count == 1
    dispatched = db.get(EventRecord, first.json()['data']['assignment_event_id'])
    assert dispatched.metadata_['target_agents'] == ['agent-beta']
    assert dispatched.payload['content'] == event['payload']['content']
    assert dispatched.payload['attachments'] == event['payload']['attachments']


@pytest.mark.parametrize('change,code', [('other-sender', 403), ('offline', 403), ('left', 403), ('unshared', 403), ('recalled', 409), ('already-routed', 409), ('approval', 409)])
def test_reclassify_checks_current_eligibility(client, workspace, thread, db, change, code):
    event = post(client, workspace, thread)
    original = db.get(EventRecord, event['id'])
    metadata = dict(original.metadata_)
    metadata.pop('routing_choice')
    beta = db.get(WorkspaceMember, (workspace['id'], 'agent-beta'))
    if change == 'offline': beta.status = 'offline'
    if change == 'left': db.delete(db.get(ChannelMember, (thread.id, 'agent-beta')))
    if change == 'unshared': beta.owner_email = 'ben@acme.test'
    if change == 'recalled': metadata['recalled'] = True
    if change == 'already-routed': metadata['target_agents'] = ['agent-alpha']
    if change == 'approval': metadata['approval_id'] = 'pending'
    original.metadata_ = metadata
    db.commit()
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        response = reclassify(client, workspace, event, user='ben' if change == 'other-sender' else 'ann')
        assert response.status_code == code, response.text
        invoke.assert_not_called()


def reclassify_many(client, ws, event, agents, user='ann'):
    return client.post(f"/v1/events/{event['id']}/routing?network={ws['id']}", headers=_bearer(user),
                       json={'agents': agents, 'reclassify': True})


def conversation_message(client, workspace, thread, db):
    event = post(client, workspace, thread)
    original = db.get(EventRecord, event['id'])
    metadata = dict(original.metadata_)
    metadata.pop('routing_choice')
    original.metadata_ = metadata
    db.commit()
    return event


def test_sender_can_send_one_message_to_several_agents_once_each(client, workspace, thread, db):
    db.get(WorkspaceMember, (workspace['id'], 'agent-alpha')).status = 'online'
    db.commit()
    event = conversation_message(client, workspace, thread, db)
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        first = reclassify_many(client, workspace, event, ['agent-alpha', 'agent-beta'])
        assert first.status_code == 200, first.text
        data = first.json()['data']
        assert data['results'] == {'agent-alpha': 'assigned', 'agent-beta': 'assigned'}
        assert data['agents'] == ['agent-alpha', 'agent-beta']
        # A retry (double click, lost reply) dispatches nobody twice.
        again = reclassify_many(client, workspace, event, ['agent-alpha', 'agent-beta']).json()['data']
        assert again['results'] == {'agent-alpha': 'already_assigned', 'agent-beta': 'already_assigned'}
        assert invoke.call_count == 2
    ids = data['assignment_event_ids']
    for agent in ('agent-alpha', 'agent-beta'):
        dispatched = db.get(EventRecord, ids[agent])
        assert dispatched.metadata_['target_agents'] == [agent]
        assert dispatched.payload['content'] == event['payload']['content']
        assert dispatched.payload['attachments'] == event['payload']['attachments']
    original = db.get(EventRecord, event['id'])
    db.refresh(original)
    assert original.source == 'human:ann@acme.test'
    assert original.payload['content'] == event['payload']['content']
    assert original.metadata_['routing_choice']['agents'] == ['agent-alpha', 'agent-beta']


def test_partial_failure_retries_only_the_agent_that_failed(client, workspace, thread, db):
    db.get(WorkspaceMember, (workspace['id'], 'agent-alpha')).status = 'offline'
    db.commit()
    event = conversation_message(client, workspace, thread, db)
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        first = reclassify_many(client, workspace, event, ['agent-alpha', 'agent-beta']).json()['data']
        assert first['results']['agent-beta'] == 'assigned'
        assert first['results']['agent-alpha'] not in ('assigned', 'already_assigned')
        assert first['agents'] == ['agent-beta']
        db.get(WorkspaceMember, (workspace['id'], 'agent-alpha')).status = 'online'
        db.commit()
        retry = reclassify_many(client, workspace, event, ['agent-alpha', 'agent-beta']).json()['data']
        assert retry['results'] == {'agent-alpha': 'assigned', 'agent-beta': 'already_assigned'}
        assert retry['agents'] == ['agent-beta', 'agent-alpha']
        assert invoke.call_count == 2
    beta_runs = db.scalars(select(EventRecord).where(EventRecord.target == f'channel/{thread.name}')).all()
    assert sum(1 for e in beta_runs if (e.metadata_ or {}).get('routing_assignment', {}).get('agent') == 'agent-beta') == 1


def test_adding_agents_after_a_single_assignment_keeps_the_first(client, workspace, thread, db):
    db.get(WorkspaceMember, (workspace['id'], 'agent-alpha')).status = 'online'
    db.commit()
    event = conversation_message(client, workspace, thread, db)
    with patch('app.services.cloud_agent.invoke_cloud_agents'):
        first = reclassify(client, workspace, event, agent='agent-beta').json()['data']
        more = reclassify_many(client, workspace, event, ['agent-beta', 'agent-alpha']).json()['data']
    assert more['results'] == {'agent-beta': 'already_assigned', 'agent-alpha': 'assigned'}
    assert more['agents'] == ['agent-beta', 'agent-alpha']
    assert more['assignment_event_ids']['agent-beta'] == first['assignment_event_id']


def test_several_agents_needs_reclassify_and_a_list(client, workspace, thread, db):
    event = conversation_message(client, workspace, thread, db)
    bad = client.post(f"/v1/events/{event['id']}/routing?network={workspace['id']}", headers=_bearer('ann'),
                      json={'agents': ['agent-beta']})
    assert bad.status_code == 400
    assert reclassify_many(client, workspace, event, []).status_code == 400
    assert reclassify_many(client, workspace, event, ['agent-beta'], user='ben').status_code == 403


def test_more_than_twenty_agents_is_refused_before_any_dispatch(client, workspace, thread, db):
    event = conversation_message(client, workspace, thread, db)
    with patch('app.services.cloud_agent.invoke_cloud_agents') as invoke:
        too_many = reclassify_many(client, workspace, event, [f'agent-{n}' for n in range(21)])
        assert too_many.status_code == 422, too_many.text
        invoke.assert_not_called()
        # Twenty is still read: these names are unknown, so each is refused on its own.
        at_limit = reclassify_many(client, workspace, event, [f'agent-{n}' for n in range(20)])
        assert at_limit.status_code != 422, at_limit.text
    assert 'routing_choice' not in db.get(EventRecord, event['id']).metadata_
