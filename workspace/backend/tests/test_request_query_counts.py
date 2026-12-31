"""Requests whose database work must not grow with the size of the workspace.

Each one used to run a few queries per agent, follower or shared issue, so a
workspace with 130 agents spent over a thousand queries on one message.
"""
import pytest
from sqlalchemy import event, select

from app.models import (
    Channel, ChannelAgentSharing, ChannelHumanMember, ChannelMember, Issue, IssueAgentSharing, IssueComment,
    NotificationRecord, ResourceGrant, SecurityGroup, User, WorkspaceMember, WorkspaceMembership,
)
from tests.test_visibility import _bearer, no_push, people  # noqa: F401

ADAM, MIA, VIC = 'adam@acme.test', 'mia@acme.test', 'vic@acme.test'


@pytest.fixture
def count(db):
    """count(request) → (its response, the number of statements it ran)."""
    seen = []

    def capture(conn, cursor, statement, *args):
        seen.append(statement)

    def run(request):
        seen.clear()
        response = request()
        assert response.status_code == 200, response.text
        return response.json()['data'], len(seen)

    event.listen(db.bind, 'before_cursor_execute', capture)
    yield run
    event.remove(db.bind, 'before_cursor_execute', capture)


def add_agents(db, workspace, names, channel=None):
    db.add_all([WorkspaceMember(workspace_id=workspace['id'], agent_name=n, status='online', owner_email=MIA) for n in names])
    if channel is not None:
        db.add_all([ChannelMember(channel_id=channel.id, agent_name=n) for n in names])
    db.commit()


def add_people(db, workspace, emails):
    users = [User(email=e, display_name=e.split('@')[0]) for e in emails]
    db.add_all(users)
    db.flush()
    db.add_all([WorkspaceMembership(workspace_id=workspace['id'], user_id=u.id, role='member') for u in users])
    db.commit()


def thread(db, workspace, people):
    channel = Channel(workspace_id=workspace['id'], name='counted', title='Counted', visibility='public', status='active')
    db.add(channel)
    db.flush()
    db.add_all([ChannelHumanMember(channel_id=channel.id, user_email=e) for e in people])
    db.add(ChannelAgentSharing(channel_id=channel.id, owner_email=MIA, mode='yes'))
    db.commit()
    return channel


def issue(client, workspace, **body):
    response = client.post(f"/v1/issues?network={workspace['id']}", headers=_bearer('adam', workspace),
                           json={'title': 'Counted', 'source': f'human:{ADAM}', **body})
    assert response.status_code == 200, response.text
    return response.json()['data']['id']


def test_a_message_costs_the_same_with_more_agents(client, workspace, people, db, count):
    add_agents(db, workspace, ['helper'], thread(db, workspace, [ADAM, MIA]))

    def send():
        return client.post('/v1/events', headers=_bearer('adam', workspace), json={
            'network': workspace['id'], 'type': 'workspace.message.posted', 'source': f'human:{ADAM}',
            'target': 'channel/counted', 'payload': {'content': '@helper Help'}})

    send()  # the first message also joins the sender to the thread
    _, few = count(send)
    add_agents(db, workspace, [f'extra-{i}' for i in range(40)])
    data, many = count(send)
    assert data['metadata']['target_agents'] == ['helper']
    assert many == few


def test_a_thread_roster_costs_the_same_with_more_agents(client, workspace, people, db, count):
    channel = thread(db, workspace, [ADAM, MIA])
    add_agents(db, workspace, ['helper', 'second'], channel)

    def roster():
        return client.get(f"/v1/channels/counted/participants?network={workspace['id']}", headers=_bearer('adam', workspace))

    _, few = count(roster)
    add_agents(db, workspace, [f'extra-{i}' for i in range(20)], channel)
    data, many = count(roster)
    assert {a['request_access'] for a in data['agents'] if a['owner_email'] == MIA} == {'yes'}
    assert len(data['agents']) >= 22
    assert many == few


def test_issue_actions_cost_the_same_with_more_followers_and_agents(client, workspace, people, db, count):
    emails = [f'follower-{i}@acme.test' for i in range(24)]
    agents = [f'agent-{i}' for i in range(24)]
    add_people(db, workspace, emails)
    add_agents(db, workspace, agents)
    url = f"/v1/issues/{issue(client, workspace)}"
    query, headers, source = f"?network={workspace['id']}", _bearer('adam', workspace), {'source': f'human:{ADAM}'}

    def join(first, last):
        picks = [{'kind': 'human', 'id': e} for e in emails[first:last]] + [{'kind': 'agent', 'id': a} for a in agents[first:last]]
        return client.post(f'{url}/participants{query}', headers=headers, json={'participants': picks})

    def read_all():
        db.query(NotificationRecord).update({'is_read': True})
        db.commit()

    def costs(status):
        out = {}
        read_all()
        for unread in ('new', 'waiting'):  # a first row for each follower, then a refreshed one
            _, out[f'comment {unread}'] = count(lambda: client.post(f'{url}/comments{query}', headers=headers, json={'content': 'Hello', **source}))
        read_all()
        _, out['status'] = count(lambda: client.patch(f'{url}{query}', headers=headers, json={'status': status, **source}))
        read_all()
        detail, out['detail'] = count(lambda: client.get(f'{url}{query}', headers=headers))
        return detail, out

    _, join_few = count(lambda: join(0, 2))
    _, few = costs('in_progress')
    _, join_many = count(lambda: join(2, 24))
    detail, many = costs('paused')
    assert join_many == join_few
    assert many == few
    assert len([p for p in detail['participants'] if p['source'].startswith('openagents:')]) == 24


def test_every_follower_gets_one_unread_row_that_later_activity_refreshes(client, workspace, people, db):
    followers = ['ann@acme.test', 'ben@acme.test']
    add_people(db, workspace, followers)
    issue_id = issue(client, workspace)
    url, headers = f"/v1/issues/{issue_id}", _bearer('adam', workspace)
    query = f"?network={workspace['id']}"
    row = db.get(Issue, issue_id)
    # Someone who has left the workspace stays on the issue but is not told.
    row.participants = [{'source': f'human:{e}', 'name': e} for e in [*followers, 'gone@acme.test', ADAM]]
    db.commit()

    def comment(text):
        assert client.post(f'{url}/comments{query}', headers=headers, json={'content': text, 'source': f'human:{ADAM}'}).status_code == 200
        db.expire_all()
        return sorted((n.recipient_email, n.kind, n.message) for n in db.scalars(select(NotificationRecord)))

    assert comment('First') == [(e, 'issue', 'First') for e in followers]
    # A mention is its own row; the other follower's row is refreshed, not repeated.
    assert comment('@ann@acme.test second') == [
        ('ann@acme.test', 'issue', 'First'), ('ann@acme.test', 'mention', '@ann second'), ('ben@acme.test', 'issue', '@ann second')]


def test_discovery_costs_the_same_with_more_shared_issues(client, workspace, people, db, count):
    add_agents(db, workspace, ['commenter', 'threaded', 'left', 'outside'])

    def share(total):
        for _ in range(total):
            shared = db.get(Issue, issue(client, workspace))
            shared.participants = [{'source': f'human:{MIA}', 'name': 'Mia'}, {'source': 'openagents:left', 'name': 'left', 'removed': True}]
            db.add_all([IssueComment(issue_id=shared.id, author=f'openagents:{a}', content='Done') for a in ('commenter', 'left')])
            db.add(IssueAgentSharing(issue_id=shared.id, owner_email=MIA, mode='yes'))
        db.commit()

    def discover():
        return client.get(f"/v1/discover?network={workspace['id']}", headers={'X-Workspace-Token': workspace['token']})

    share(1)
    _, few = count(discover)
    share(15)
    data, many = count(discover)
    assert many == few
    from app.services.thread_agent_requests import shared_agent_names
    assert shared_agent_names(db, workspace['id']) == {'commenter'}
    assert {a['address'] for a in data['agents'] if a['is_shared']} >= {'openagents:commenter'}


def test_asking_about_many_agents_answers_as_asking_about_each(workspace, people, db):
    """Every way to an answer, checked together and one at a time."""
    from app.services.access_model import can_start_agent_thread, Principal
    from app.services.thread_agent_requests import issue_request_access, issue_request_access_many, request_access, request_access_many
    wid = workspace['id']
    channel = thread(db, workspace, [ADAM, MIA, VIC])
    guests = db.execute(select(SecurityGroup).where(SecurityGroup.workspace_id == wid, SecurityGroup.kind == 'guest')).scalar_one()
    everyone = db.execute(select(SecurityGroup).where(SecurityGroup.workspace_id == wid, SecurityGroup.kind == 'everyone')).scalar_one()
    expected = {
        'own': ('yes', 'yes'), 'granted': ('yes', 'yes'), 'everyone': ('yes', 'yes'),
        'read-only': ('yes', 'approval'), 'shared': ('yes', 'approval'),
        # This check never knew the person's role: a grant to guests counts for nobody here.
        'guests': ('no', 'no'),
        'asks-first': ('approval', 'no'), 'thread-grant': ('yes', 'no'), 'old-owner-grant': ('approval', 'no'),
        'outside': ('no', 'no'), 'owner-left': ('no', 'no'), 'unowned': ('no', 'no'), 'removed': ('no', 'no'),
    }
    owners = {'own': VIC, 'asks-first': ADAM, 'thread-grant': ADAM, 'old-owner-grant': ADAM,
              'owner-left': 'gone@acme.test', 'unowned': None}
    db.add_all([WorkspaceMember(workspace_id=wid, agent_name=n, status='removed' if n == 'removed' else 'online',
                                owner_email=owners.get(n, MIA)) for n in expected])
    db.add_all([ChannelMember(channel_id=channel.id, agent_name=n) for n in expected if n not in ('outside', 'guests')])
    db.add(ChannelAgentSharing(channel_id=channel.id, owner_email=ADAM, mode='approval'))
    db.add(ChannelAgentSharing(channel_id=channel.id, owner_email='gone@acme.test', mode='yes'))

    def grant(kind, resource, grantee, rights, by=f'human:{MIA}'):
        db.add(ResourceGrant(workspace_id=wid, resource_kind=kind, resource_id=resource, grantee_kind=grantee[0],
                             grantee_id=grantee[1], rights=rights, granted_by=by))
    grant('agent', 'granted', ('human', VIC), ['read', 'act'])
    grant('agent', 'everyone', ('group', everyone.id), ['act'])
    grant('agent', 'guests', ('group', guests.id), ['act'])
    grant('agent', 'read-only', ('human', VIC), ['read'])
    grant('thread_agent', f'{channel.id}:thread-grant', ('human', VIC), ['act'], f'human:{ADAM}')
    grant('thread_agent', f'{channel.id}:old-owner-grant', ('human', VIC), ['act'])
    work = Issue(workspace_id=wid, title='Shared', created_by=f'human:{VIC}', participants=[
        {'source': f'human:{MIA}', 'name': 'Mia'},
        *({'source': f'openagents:{n}', 'name': n} for n in ('read-only', 'shared', 'asks-first', 'removed')),
        {'source': 'openagents:outside', 'name': 'outside', 'removed': True}])
    db.add(work)
    db.flush()
    db.add(IssueAgentSharing(issue_id=work.id, owner_email=MIA, mode='approval'))
    db.commit()

    members = [db.get(WorkspaceMember, (wid, n)) for n in expected]
    in_thread, on_issue = ({n: answers[i] for n, answers in expected.items()} for i in (0, 1))
    assert request_access_many(db, wid, channel, members, VIC) == in_thread
    assert issue_request_access_many(db, wid, work, members, VIC) == on_issue
    assert {m.agent_name: request_access(db, wid, channel, m, VIC) for m in members} == in_thread
    assert {m.agent_name: issue_request_access(db, wid, work, m, VIC) for m in members} == on_issue
    # Outside any thread, the shortcut and the full rule agree.
    vic = Principal('human', email=VIC, workspace_id=wid)
    anywhere = {m.agent_name for m in members if m.status != 'removed' and can_start_agent_thread(db, wid, vic, m)}
    assert anywhere == {n for n, a in request_access_many(db, wid, None, members, VIC).items() if a == 'yes'} == {'own', 'granted', 'everyone'}
    assert set(request_access_many(db, wid, channel, members, None).values()) == {'no'}
