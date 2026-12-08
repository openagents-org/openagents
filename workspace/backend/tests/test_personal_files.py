from app.models import EventRecord
from app.services.access_model import Principal
from app.services.personal_files import default_file_folder, personal_folder
from app.routers.files import _organize_filename


def test_personal_paths_are_stable_and_escape_separators():
    assert personal_folder(' Maya@Example.com ') == 'people/maya@example.com'
    assert personal_folder('a/b@example.com') == 'people/a%2Fb@example.com'


def test_human_default_and_explicit_destination(db, workspace):
    viewer = Principal('human', email='maya@example.com', workspace_id=workspace['id'])
    folder = default_file_folder(db, workspace['id'], viewer, 'general')
    assert _organize_filename('photo.png', 'image/png', folder).startswith('people/maya@example.com/')
    assert _organize_filename('Reports/photo.png', 'image/png', folder) == 'Reports/photo.png'


def test_agent_output_uses_requester_not_agent_owner(db, workspace):
    db.add(EventRecord(id='request-file', network_id=workspace['id'], type='workspace.message.posted',
        source='human:sifan@example.com', target='channel/general', timestamp=100,
        payload={'content':'Make a report'}, metadata_={'target_agents':['writer']}))
    db.flush()
    viewer = Principal('agent', agent_name='writer', owner_email='maya@example.com', workspace_id=workspace['id'])
    assert default_file_folder(db, workspace['id'], viewer, 'general') == 'people/sifan@example.com'
    assert default_file_folder(db, workspace['id'], viewer) == 'people/maya@example.com'
    db.add(EventRecord(id='other-request', network_id=workspace['id'], type='workspace.message.posted',
        source='human:other@example.com', target='channel/general', timestamp=200,
        payload={'content':'Another report'}, metadata_={'target_agents':['writer']}))
    db.flush()
    assert default_file_folder(db, workspace['id'], viewer, 'general') == 'people/maya@example.com'


def test_multipart_upload_uses_authenticated_person_and_preserves_access(client, db, workspace, monkeypatch, tmp_path):
    from app.storage import LocalFileStore
    monkeypatch.setattr('app.routers.files.get_file_store', lambda: LocalFileStore(str(tmp_path)))
    monkeypatch.setattr('app.routers.files._viewer_for', lambda *args: Principal('human', email='maya@example.com', workspace_id=workspace['id']))
    response = client.post('/v1/files', headers={'X-Workspace-Token': workspace['token']},
        data={'network':workspace['id'], 'source':'human:someone-else@example.com'}, files={'file':('photo.png',b'photo','image/png')})
    assert response.status_code == 200
    result = response.json()['data']
    assert result['filename'].startswith('people/maya@example.com/')
    from app.models import FileRecord
    record = db.get(FileRecord, result['id'])
    assert record.owner == 'human:maya@example.com'
    assert record.visibility == 'private'


def test_generated_cloud_image_uses_requester_folder(db, workspace, monkeypatch, tmp_path):
    import asyncio
    from app.storage import LocalFileStore
    from app.services.cloud_agent import _upload_image
    from app.models import FileRecord
    monkeypatch.setattr('app.storage.get_file_store', lambda: LocalFileStore(str(tmp_path)))
    db.add(EventRecord(id='image-request', network_id=workspace['id'], type='workspace.message.posted',
        source='human:sifan@example.com', target='channel/general', timestamp=100,
        payload={'content':'Draw a picture'}, metadata_={'target_agents':['artist']}))
    db.flush()
    file_id = asyncio.run(_upload_image(db, workspace['id'], 'channel/general', 'artist', b'png', 'png', 'Draw a picture'))
    record = db.get(FileRecord, file_id)
    assert record.filename.startswith('people/sifan@example.com/')
    assert record.visibility is None
    assert record.channel_name == 'general'


def _seen_by(event, email):
    from app.routers.events import _event_visible_to
    return _event_visible_to({'type': event.type, 'source': event.source, 'target': event.target,
                              'visibility': event.visibility}, email, set())


def _dm_files(client, db, workspace, monkeypatch, tmp_path):
    """Upload/act helpers whose caller can be switched between people."""
    from sqlalchemy import select
    from app.models import FileRecord
    from app.storage import LocalFileStore
    monkeypatch.setattr('app.routers.files.get_file_store', lambda: LocalFileStore(str(tmp_path)))
    who = {'email': 'maya@example.com'}
    monkeypatch.setattr('app.routers.files._viewer_for', lambda *args: Principal('human', email=who['email'], workspace_id=workspace['id']))
    headers = {'X-Workspace-Token': workspace['token']}

    def event_for(file_id, kind='workspace.file.uploaded'):
        events = db.execute(select(EventRecord).where(EventRecord.type == kind)).scalars().all()
        return next(e for e in events if (e.payload or {}).get('file_id') == file_id)

    def upload(name, channel, content_type='image/png'):
        # The web client sends no `source`, so the upload is from `human:user`.
        response = client.post('/v1/files', headers=headers,
            data={'network': workspace['id'], 'channel_name': channel}, files={'file': (name, b'photo', content_type)})
        assert response.status_code == 200
        result = response.json()['data']
        assert db.get(FileRecord, result['id']).visibility is None  # follows its conversation
        return result

    return who, headers, event_for, upload


def test_upload_into_a_direct_message_announces_itself_only_to_its_parties(client, db, workspace, monkeypatch, tmp_path):
    who, headers, event_for, upload = _dm_files(client, db, workspace, monkeypatch, tmp_path)
    dm = 'dm:human:maya@example.com,human:sifan@example.com'

    sent = upload('a.md', dm, 'text/markdown')
    assert sent['effective_visibility'] == 'private'
    to_person = event_for(sent['id'])
    assert (to_person.source, to_person.target, to_person.visibility) == ('human:maya@example.com', 'human:sifan@example.com', 'direct')
    assert _seen_by(to_person, 'maya@example.com') and _seen_by(to_person, 'sifan@example.com')
    assert not _seen_by(to_person, 'gus@example.com')

    # The other side edits and deletes it: credited to them, announced to the sender.
    who['email'] = 'sifan@example.com'
    assert client.put(f"/v1/files/{sent['id']}/content", headers=headers,
                      json={'network': workspace['id'], 'content': '# edited'}).status_code == 200
    edited = event_for(sent['id'], 'workspace.file.updated')
    assert (edited.source, edited.target) == ('human:sifan@example.com', 'human:maya@example.com')
    assert client.delete(f"/v1/files/{sent['id']}", headers=headers).status_code == 200
    deleted = event_for(sent['id'], 'workspace.file.deleted')
    assert (deleted.source, deleted.target) == ('human:sifan@example.com', 'human:maya@example.com')
    assert not _seen_by(deleted, 'gus@example.com')

    who['email'] = 'maya@example.com'
    to_agent = event_for(upload('b.png', 'dm:human:maya@example.com,openagents:writer')['id'])
    assert _seen_by(to_agent, 'maya@example.com') and not _seen_by(to_agent, 'gus@example.com')

    assert event_for(upload('c.png', 'general')['id']).target == 'channel/general'


def test_filing_into_someone_elses_direct_message_reaches_no_one(client, db, workspace, monkeypatch, tmp_path):
    from app.models import FileRecord
    from app.services import access_model as am
    who, headers, event_for, upload = _dm_files(client, db, workspace, monkeypatch, tmp_path)
    who['email'] = 'gus@example.com'
    planted = upload('x.png', 'dm:human:maya@example.com,human:sifan@example.com')
    event = event_for(planted['id'])
    assert (event.source, event.target, event.visibility) == ('human:gus@example.com', 'core', 'direct')
    assert not _seen_by(event, 'maya@example.com')
    resource = am.resource_for_file(db.get(FileRecord, planted['id']))
    maya = Principal('human', email='maya@example.com', workspace_id=workspace['id'])
    assert not am.allowed(db, maya, resource, 'read', workspace['id'])


def test_file_posted_in_a_direct_message_goes_to_the_peer(client, db, workspace, monkeypatch, tmp_path):
    import base64
    from sqlalchemy import select
    from app.storage import LocalFileStore
    monkeypatch.setattr('app.routers.files.get_file_store', lambda: LocalFileStore(str(tmp_path)))
    viewer = {'p': Principal('agent', agent_name='writer', owner_email='maya@example.com', workspace_id=workspace['id'])}
    monkeypatch.setattr('app.routers.files._viewer_for', lambda *args: viewer['p'])

    def post(channel, **extra):
        response = client.post('/v1/files/base64', headers={'X-Workspace-Token': workspace['token']}, json={
            'network': workspace['id'], 'filename': 'chart.png', 'content_type': 'image/png',
            'content_base64': base64.b64encode(b'png').decode(), 'channel_name': channel,
            'post_to_channel': True, 'caption': 'Here it is', **extra})
        assert response.status_code == 200
        events = db.execute(select(EventRecord).where(EventRecord.type == 'workspace.message.posted')).scalars().all()
        return next(e for e in events if e.payload['attachments'][0]['file_id'] == response.json()['data']['id'])

    by_agent = post('dm:human:sifan@example.com', source='openagents:writer')
    assert (by_agent.source, by_agent.target, by_agent.visibility) == ('openagents:writer', 'human:sifan@example.com', 'direct')
    assert _seen_by(by_agent, 'sifan@example.com') and not _seen_by(by_agent, 'gus@example.com')

    # A signed-in person posting without a `source` is credited by name.
    viewer['p'] = Principal('human', email='maya@example.com', workspace_id=workspace['id'])
    by_person = post('dm:human:maya@example.com,human:sifan@example.com')
    assert (by_person.source, by_person.target) == ('human:maya@example.com', 'human:sifan@example.com')


def test_cloud_image_generated_in_a_direct_message_stays_in_it(db, workspace, monkeypatch, tmp_path):
    import asyncio
    from app.models import FileRecord
    from app.services import access_model as am
    from app.services.cloud_agent import _upload_image
    from app.storage import LocalFileStore
    monkeypatch.setattr('app.storage.get_file_store', lambda: LocalFileStore(str(tmp_path)))
    file_id = asyncio.run(_upload_image(db, workspace['id'], 'openagents:artist', 'artist', b'png', 'png', 'Draw',
                                        trigger_source='human:sifan@example.com'))
    record = db.get(FileRecord, file_id)
    # The name the web shows the DM under, so it lists in the conversation.
    assert (record.channel_name, record.visibility) == ('dm:human:sifan@example.com,openagents:artist', None)
    resource = am.resource_for_file(record)
    sifan = Principal('human', email='sifan@example.com', workspace_id=workspace['id'])
    gus = Principal('human', email='gus@example.com', workspace_id=workspace['id'])
    assert am.allowed(db, sifan, resource, 'read', workspace['id'])
    assert not am.allowed(db, gus, resource, 'read', workspace['id'])
