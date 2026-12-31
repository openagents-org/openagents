import time

import pytest

from app import cache
from app.models import EventRecord
from app.services import user_presence as presence


def send(client, workspace, kind, visibility="network"):
    return client.post("/v1/events", headers={"X-Workspace-Token": workspace["token"]}, json={
        "network": workspace["id"], "type": f"workspace.user.{kind}",
        "source": "human:test", "target": "core", "visibility": visibility,
        "payload": {"user_id": "device", "user_name": "Test", "sender_type": "human"},
    })


@pytest.mark.parametrize("use_redis", [False, True])
def test_presence(client, db, workspace, monkeypatch, use_redis):
    store = pytest.importorskip("fakeredis").FakeRedis() if use_redis else None
    monkeypatch.setattr(cache, "_lazy_client", lambda: store)
    def poll():
        return client.get("/v1/events", params={"network": workspace["id"], "type": "workspace.user",
                          "sort": "desc", "limit": 200},
                          headers={"X-Workspace-Token": workspace["token"]}).json()["data"]["events"]

    for kind in ["joined", "heartbeat", "heartbeat", "left"]:
        time.sleep(0.002)
        response = send(client, workspace, kind)
        assert response.status_code == 200, response.text
        rows = poll()
        assert len(rows) == 1
        assert rows[0]["type"] == f"workspace.user.{kind}"
        assert rows[0]["payload"]["user_id"] == "device"
    assert presence.snapshot("unrelated", 200)["events"] == []
    if store is not None:
        assert 0 < store.ttl(presence._key(workspace["id"])) <= presence.TTL
    assert db.query(EventRecord).filter_by(type=presence.HEARTBEAT).count() == 0
    assert db.query(EventRecord).filter_by(type="workspace.user.joined").count() == 1
    assert db.query(EventRecord).filter_by(type="workspace.user.left").count() == 1
    later = time.time() + 65
    monkeypatch.setattr(presence.time, "time", lambda: later)
    assert presence.snapshot(workspace["id"], 200)["events"] == []


def test_presence_requires_auth(client, workspace):
    bad = dict(workspace, token="invalid")
    assert send(client, bad, "heartbeat").status_code != 200
    assert client.get("/v1/events", params={"network": workspace["id"],
                      "type": "workspace.user", "sort": "desc"}).status_code != 200


def test_no_private_data(monkeypatch):
    monkeypatch.setattr(cache, "_lazy_client", lambda: None)
    presence.record("w", {"type": presence.HEARTBEAT, "target": "core", "visibility": "direct"})
    assert not presence.snapshot("w", 200)["events"]
