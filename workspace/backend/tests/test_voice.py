# -*- coding: utf-8 -*-
"""Voice commands for the monitor view: off without VOICE_API_URL, forwards with the server-side key, guards its input."""
import json

import httpx
import pytest

import app.routers.voice as voice

CTX = json.dumps({"tiles": [{"n": 1, "id": "t-1", "title": "Build", "agents": ["coder"], "working": False}]})


class _Upstream:
    """Stands in for httpx.AsyncClient; records what the route sent."""
    sent = {}
    calls = []
    bodies = []      # answers given in order, before `body`
    status = 200
    body = {"transcript": "open one", "action": {"action": "open_thread", "target": "t-1"}, "ms": {"total": 280}}
    fail = False

    def __init__(self, *a, **k): pass
    async def __aenter__(self): return self
    async def __aexit__(self, *a): return False

    async def post(self, url, headers=None, files=None, data=None):
        if _Upstream.fail:
            raise httpx.ConnectError("down")
        _Upstream.sent = {"url": url, "headers": headers, "files": files, "data": data}
        _Upstream.calls.append(data)
        if _Upstream.bodies:
            return httpx.Response(_Upstream.status, json=_Upstream.bodies.pop(0))
        return httpx.Response(_Upstream.status, json=_Upstream.body)


@pytest.fixture(autouse=True)
def upstream(monkeypatch):
    _Upstream.sent, _Upstream.status, _Upstream.fail = {}, 200, False
    _Upstream.calls, _Upstream.bodies = [], []
    _Upstream.body = {"transcript": "open one", "action": {"action": "open_thread", "target": "t-1"}, "ms": {"total": 280}}
    monkeypatch.setattr(voice.httpx, "AsyncClient", _Upstream)
    monkeypatch.delenv("VOICE_API_URL", raising=False)
    monkeypatch.delenv("VOICE_API_KEY", raising=False)
    voice._recent.clear()


def _post(client, workspace, audio=b"RIFFxxxx", context=CTX, token=True):
    headers = {"X-Workspace-Token": workspace["token"]} if token else {}
    return client.post("/v1/voice/command", headers=headers,
                       files={"file": ("c.wav", audio, "audio/wav")}, data={"context": context, "network": workspace["id"]})


def test_off_unless_configured(client, workspace):
    r = client.get("/v1/voice/config", params={"network": workspace["id"]}, headers={"X-Workspace-Token": workspace["token"]})
    assert r.json()["data"] == {"enabled": False, "audio": "wav"}
    assert _post(client, workspace).status_code == 404
    assert _Upstream.sent == {}


def test_forwards_with_the_server_side_key(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice/")
    monkeypatch.setenv("VOICE_API_KEY", "secret-key")
    r = client.get("/v1/voice/config", params={"network": workspace["id"]}, headers={"X-Workspace-Token": workspace["token"]})
    assert r.json()["data"] == {"enabled": True, "audio": "wav"}
    r = _post(client, workspace)
    assert r.status_code == 200
    assert r.json()["data"] == {"transcript": "open one", "language": None, "action": {"action": "open_thread", "target": "t-1"}, "ms": {"total": 280}}
    assert _Upstream.sent["url"] == "https://speech.example/v1/voice/command"
    assert _Upstream.sent["headers"] == {"Authorization": "Bearer secret-key"}
    assert _Upstream.sent["data"] == {"context": CTX}
    assert "secret-key" not in r.text


def test_needs_workspace_access(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice")
    assert _post(client, workspace, token=False).status_code == 401
    assert _Upstream.sent == {}


def test_rejects_bad_input(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice")
    assert _post(client, workspace, context="not json").status_code == 400
    assert _post(client, workspace, context="[1]").status_code == 400
    assert _post(client, workspace, audio=b"").status_code == 400
    assert _post(client, workspace, audio=b"x" * (voice.MAX_AUDIO_BYTES + 1)).status_code == 400
    assert _Upstream.sent == {}


def test_speech_server_trouble_is_a_503(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice")
    _Upstream.fail = True
    assert _post(client, workspace).status_code == 503
    _Upstream.fail, _Upstream.status = False, 500
    assert _post(client, workspace).status_code == 503
    _Upstream.status, _Upstream.body = 200, {"transcript": "x"}
    assert _post(client, workspace).status_code == 503


def test_rate_limit(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice")
    monkeypatch.setattr(voice, "PER_MINUTE", 2)
    assert _post(client, workspace).status_code == 200
    assert _post(client, workspace).status_code == 200
    assert _post(client, workspace).status_code == 429


HINTED = json.dumps({"tiles": [], "dictation": True, "ui_language": "en", "agents": ["coder"],
                     "recent_messages": [{"who": "sam", "text": "The Varnok purge webhook fires correctly."}]})
NOTHING = {"transcript": "", "action": {"action": "none"}}
SAID = {"transcript": "and then tell Hamish", "language": "English", "action": {"action": "dictate", "text": "and then tell Hamish"}}


def test_an_empty_answer_is_asked_again_without_hints(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice")
    _Upstream.bodies = [NOTHING, SAID]
    r = _post(client, workspace, context=HINTED)
    assert r.json()["data"]["transcript"] == "and then tell Hamish"
    assert len(_Upstream.calls) == 2
    assert json.loads(_Upstream.calls[0]["context"])["recent_messages"]
    bare = json.loads(_Upstream.calls[1]["context"])
    assert "recent_messages" not in bare and bare["agents"] == [] and bare["tiles"] == []
    assert bare["dictation"] is True and bare["ui_language"] == "en"


def test_silence_stays_silence_and_text_is_not_asked_twice(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice")
    _Upstream.bodies = [NOTHING, NOTHING]
    assert _post(client, workspace, context=HINTED).json()["data"]["transcript"] == ""
    assert len(_Upstream.calls) == 2
    _Upstream.calls.clear()
    _Upstream.bodies = [SAID]
    assert _post(client, workspace, context=HINTED).json()["data"]["transcript"] == "and then tell Hamish"
    assert len(_Upstream.calls) == 1


def test_no_second_call_when_there_were_no_hints(client, workspace, monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "https://speech.example/v1/voice")
    _Upstream.bodies = [NOTHING]
    assert _post(client, workspace, context=json.dumps({"tiles": [], "dictation": True})).json()["data"]["transcript"] == ""
    assert len(_Upstream.calls) == 1
