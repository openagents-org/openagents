import httpx
import pytest

from app.models import FileRecord
from app.net_security import SafeFetchResult, UnsafeURLError
from app.routers import live_previews
from app.storage import LocalFileStore
from tests.test_thread_agent_settings import setup_thread
from tests.test_visibility import _bearer, people, no_push  # noqa: F401

URL = 'https://ray-retired-actual-advocate.trycloudflare.com/signup-preview/index.html'


@pytest.fixture(autouse=True)
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(live_previews, 'get_file_store', lambda: LocalFileStore(str(tmp_path)))


def create(client, workspace, user='mia', **body):
    return client.post('/v1/live-previews', headers=_bearer(user, workspace),
                       json={'network': workspace['id'], 'url': URL, **body})


def info(client, workspace, pid, user='mia'):
    return client.get(f'/v1/live-previews/{pid}?network={workspace["id"]}', headers=_bearer(user, workspace))


def test_publish_into_thread_inherits_access_and_update_keeps_the_pin(client, workspace, people, db):
    setup_thread(client, workspace, db)
    result = create(client, workspace, title='Signup preview', channel_name='settings-test')
    assert result.status_code == 200, result.text
    pid = result.json()['data']['id']
    row = db.get(FileRecord, pid)
    assert row.content_type == live_previews.LIVE_PREVIEW_TYPE
    assert row.filename == 'Signup preview.livepreview.json'
    assert row.channel_name == 'settings-test' and row.visibility is None
    data = info(client, workspace, pid, 'vic').json()['data']
    assert data['url'] == URL and data['title'] == 'Signup preview' and data['can_update']
    ref = {'kind': 'file', 'id': pid}
    assert client.patch('/v1/channels/settings-test/artifact', headers=_bearer('mia', workspace),
                        json={'network': workspace['id'], 'artifact': ref}).status_code == 200
    # A restarted quick tunnel gets a new address; the artifact stays the same.
    moved = 'https://other-name.trycloudflare.com/'
    result = client.put(f'/v1/live-previews/{pid}', headers=_bearer('mia', workspace),
                        json={'network': workspace['id'], 'url': moved})
    assert result.status_code == 200, result.text
    assert result.json()['data'] == {'id': pid, 'title': 'Signup preview', 'url': moved}
    assert info(client, workspace, pid).json()['data']['url'] == moved
    pin = client.get(f'/v1/channels/settings-test/artifact?network={workspace["id"]}',
                     headers=_bearer('mia', workspace)).json()['data']
    assert pin['artifact'] == ref


def test_private_preview_is_hidden_from_others(client, workspace, people):
    pid = create(client, workspace, visibility='private').json()['data']['id']
    assert info(client, workspace, pid, 'vic').status_code == 404
    assert client.put(f'/v1/live-previews/{pid}', headers=_bearer('vic', workspace),
                      json={'network': workspace['id'], 'url': URL}).status_code == 404


def test_inherit_needs_a_thread(client, workspace, people):
    assert create(client, workspace).status_code == 400


def test_title_defaults_to_host(client, workspace, people):
    data = create(client, workspace, visibility='private').json()['data']
    assert data['title'] == 'ray-retired-actual-advocate.trycloudflare.com'


@pytest.mark.parametrize('url', ['http://example.com/', 'javascript:alert(1)', 'ftp://x.test/', 'https://user:pw@x.test/',
                                 'https://', 'https://x.test/a b', 'data:text/html,hi', 'https://x.test:99999/'])
def test_unsafe_addresses_rejected(client, workspace, people, url):
    assert create(client, workspace, url=url, visibility='private').status_code == 400


@pytest.mark.parametrize('url', ['http://localhost:3000/', 'http://127.0.0.1:8080/x', 'https://example.com'])
def test_https_and_this_machine_accepted(client, workspace, people, url):
    assert create(client, workspace, url=url, visibility='private').status_code == 200


def test_live_preview_cannot_get_a_public_link(client, workspace, people):
    pid = create(client, workspace, visibility='private').json()['data']['id']
    r = client.post('/v1/public-shares', json={'network': workspace['id'], 'kind': 'file', 'id': pid},
                    headers=_bearer('mia', workspace))
    assert r.status_code == 400
    assert 'web project' in r.text


def fake_fetch(status=200, headers=None, error=None):
    async def fetch(url, **kwargs):
        if error: raise error
        return SafeFetchResult(content=b'', status_code=status, headers=httpx.Headers(headers or {}),
                               final_url=url, truncated=False)
    return fetch


@pytest.mark.parametrize('fetch,expected', [
    (fake_fetch(200), {'state': 'up', 'status_code': 200, 'embeddable': True}),
    (fake_fetch(404), {'state': 'up', 'status_code': 404, 'embeddable': True}),
    (fake_fetch(530), {'state': 'down', 'status_code': 530, 'embeddable': True}),
    (fake_fetch(200, {'X-Frame-Options': 'DENY'}), {'state': 'up', 'status_code': 200, 'embeddable': False}),
    (fake_fetch(200, {'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self'"}), {'state': 'up', 'status_code': 200, 'embeddable': False}),
    (fake_fetch(200, {'Content-Security-Policy': 'frame-ancestors *'}), {'state': 'up', 'status_code': 200, 'embeddable': True}),
    (fake_fetch(error=httpx.ConnectError('refused')), {'state': 'down', 'status_code': None, 'embeddable': None}),
    (fake_fetch(error=UnsafeURLError('DNS_RESOLUTION_FAILED', 'gone')), {'state': 'down', 'status_code': None, 'embeddable': None}),
    (fake_fetch(error=UnsafeURLError('BLOCKED_PRIVATE_ADDRESS', 'private')), {'state': 'unknown', 'status_code': None, 'embeddable': None}),
])
def test_status_probe(client, workspace, people, monkeypatch, fetch, expected):
    monkeypatch.setattr(live_previews, 'safe_fetch', fetch)
    pid = create(client, workspace, visibility='private').json()['data']['id']
    r = client.get(f'/v1/live-previews/{pid}/status?network={workspace["id"]}', headers=_bearer('mia', workspace))
    assert r.status_code == 200, r.text
    assert r.json()['data'] == {'url': URL, **expected}


def test_status_does_not_probe_this_machine(client, workspace, people, monkeypatch):
    monkeypatch.setattr(live_previews, 'safe_fetch', fake_fetch(error=AssertionError('must not fetch')))
    pid = create(client, workspace, url='http://localhost:3000/', visibility='private').json()['data']['id']
    r = client.get(f'/v1/live-previews/{pid}/status?network={workspace["id"]}', headers=_bearer('mia', workspace))
    assert r.json()['data']['state'] == 'local'
