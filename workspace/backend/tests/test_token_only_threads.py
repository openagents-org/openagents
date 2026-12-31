# -*- coding: utf-8 -*-
"""
A person who opened the workspace with its token alone (a self-hosted server
with no sign-in) has no account. A private thread admits people by account,
so the one they ask for is created public: otherwise it would refuse its own
creator's first message.
"""

import pytest
from app.models import Channel


@pytest.fixture(autouse=True)
def no_side_effects(monkeypatch):
    import app.routers.events as events_mod
    import app.services.cloud_agent as cloud_mod
    import app.services.integrations as integ_mod
    import app.services.notify as notify_mod
    import app.services.push as push_mod
    import app.services.watches as watches_mod
    monkeypatch.setattr(notify_mod, "_dispatch", lambda snapshot: None)
    monkeypatch.setattr(push_mod, "fanout_for_event", lambda *a, **k: None)
    noop = lambda *a, **k: None  # noqa: E731
    for mod, name in ((events_mod, "invoke_cloud_agents"), (cloud_mod, "invoke_cloud_agents"),
                      (integ_mod, "relay_for_event"), (watches_mod, "notify_watchers")):
        if hasattr(mod, name):
            monkeypatch.setattr(mod, name, noop)


def _send(client, ws, event):
    return client.post("/v1/events", json={**event, "network": ws["id"]},
                       headers={"X-Workspace-Token": ws["token"]})


def _create(client, ws, name, payload):
    r = _send(client, ws, {"type": "network.channel.create", "source": "human:browser-1234", "target": "core",
                           "payload": {"name": name, "participants": [], **payload}})
    assert r.status_code == 200, r.text


def _visibility(db, ws, name):
    db.expire_all()
    return db.query(Channel).filter(Channel.workspace_id == ws["id"], Channel.name == name).one().visibility


def test_private_thread_from_someone_with_no_account_is_public_and_takes_their_message(client, db, workspace):
    _create(client, workspace, "token-thread", {"visibility": "private"})
    assert _visibility(db, workspace, "token-thread") == "public"
    r = _send(client, workspace, {"type": "workspace.message.posted", "source": "human:browser-1234",
                                  "target": "channel/token-thread",
                                  "payload": {"content": "hello", "sender_id": "browser-1234", "sender_name": "Guest"}})
    assert r.status_code == 200, r.text
    assert r.json()["code"] == 0, r.text


def test_private_thread_from_an_identified_person_stays_private(client, db, workspace):
    _create(client, workspace, "mia-thread", {"visibility": "private", "sender_email": "mia@acme.test"})
    assert _visibility(db, workspace, "mia-thread") == "private"


def test_private_thread_with_a_named_owner_stays_private(client, db, workspace):
    _create(client, workspace, "owned-thread", {"visibility": "private", "owner_email": "ned@acme.test"})
    assert _visibility(db, workspace, "owned-thread") == "private"
