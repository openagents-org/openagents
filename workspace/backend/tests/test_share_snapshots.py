# -*- coding: utf-8 -*-
"""Public conversation snapshots (/v1/shares) for signed-in people.

The web client sends the workspace token together with the person's bearer,
and since v1.1 the bearer decides who the caller is. These routes used to hand
the access check a bare token instead of the Authorization header, so every
signed-in person got 401 here.
"""

import json

from sqlalchemy import select

from app.models import Channel, ShareSnapshot, User, Workspace, WorkspaceMembership
from tests.test_visibility import _bearer, _create_thread, _post, _tok, no_push, people  # noqa: F401


def _thread(client, ws, name, *, by="mia", visibility="public"):
    _create_thread(client, ws, name=name, by=by, visibility=visibility)
    assert _post(client, ws, channel=name, by=by, content=f"hello from {name}").status_code == 200
    return name


def _share(client, ws, channel, headers):
    return client.post("/v1/shares", json={"network": ws["id"], "channel": channel}, headers=headers)


def _list(client, ws, headers, channel=None):
    params = {"network": ws["id"], **({"channel": channel} if channel else {})}
    r = client.get("/v1/shares", params=params, headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["data"]


def _public(client, token):
    return client.get(f"/v1/shares/public/{token}")


def _stop(client, ws, share_id, headers):
    return client.delete(f"/v1/shares/{share_id}", params={"network": ws["id"]}, headers=headers)


def test_signed_in_member_can_publish_a_snapshot(client, workspace, people):
    _thread(client, workspace, "plans")
    r = _share(client, workspace, "plans", _bearer("mia", workspace))
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    view = _public(client, data["share_token"])
    assert view.status_code == 200
    assert [m["content"] for m in view.json()["data"]["messages"]] == ["hello from plans"]


def test_an_identity_the_server_cannot_verify_is_still_refused(client, workspace, people):
    _thread(client, workspace, "plans")
    r = _share(client, workspace, "plans", _bearer("expired", workspace))
    assert r.status_code == 401
    assert _stop(client, workspace, "anything", _bearer("expired", workspace)).status_code == 401
    assert client.get("/v1/shares", params={"network": workspace["id"]},
                      headers=_bearer("expired", workspace)).status_code == 401


def test_list_shows_only_snapshots_of_threads_the_caller_can_read(client, workspace, people):
    _thread(client, workspace, "open-room")
    _thread(client, workspace, "mia-private", visibility="private")
    open_share = _share(client, workspace, "open-room", _bearer("mia", workspace)).json()["data"]
    private_share = _share(client, workspace, "mia-private", _bearer("mia", workspace)).json()["data"]

    assert {s["id"] for s in _list(client, workspace, _bearer("mia", workspace))} == {open_share["id"], private_share["id"]}
    assert [s["id"] for s in _list(client, workspace, _bearer("mia", workspace), channel="open-room")] == [open_share["id"]]
    # Vic is not in Mia's private thread, so its public token must not reach him.
    assert [s["id"] for s in _list(client, workspace, _bearer("vic", workspace))] == [open_share["id"]]
    assert _list(client, workspace, _bearer("vic", workspace), channel="mia-private") == []
    # Nor can he take it down.
    assert _stop(client, workspace, private_share["id"], _bearer("vic", workspace)).status_code == 404
    assert _public(client, private_share["share_token"]).status_code == 200


def test_stopping_a_share_takes_the_public_link_down(client, workspace, people):
    _thread(client, workspace, "plans")
    share = _share(client, workspace, "plans", _bearer("mia", workspace)).json()["data"]
    # Anyone who can read the thread may stop sharing it, not only its publisher.
    r = _stop(client, workspace, share["id"], _bearer("adam", workspace))
    assert r.status_code == 200, r.text
    assert _public(client, share["share_token"]).status_code == 404
    assert _list(client, workspace, _bearer("mia", workspace), channel="plans") == []


def test_agents_cannot_stop_sharing(client, workspace, people):
    _thread(client, workspace, "plans")
    share = _share(client, workspace, "plans", _bearer("mia", workspace)).json()["data"]
    agent = {**_tok(workspace), "X-Agent-Name": "agent-alpha"}
    assert _stop(client, workspace, share["id"], agent).status_code == 403
    assert _public(client, share["share_token"]).status_code == 200


def test_deleting_the_thread_takes_its_snapshots_down(client, workspace, people, db):
    _thread(client, workspace, "plans")
    share = _share(client, workspace, "plans", _bearer("mia", workspace)).json()["data"]
    channel = db.execute(select(Channel).where(Channel.workspace_id == workspace["id"], Channel.name == "plans")).scalar_one()
    channel.status = "deleted"
    db.commit()
    assert _public(client, share["share_token"]).status_code == 404
    # Restoring the thread restores its snapshot, which can then be stopped from the share dialog.
    channel.status = "active"
    db.commit()
    assert _public(client, share["share_token"]).status_code == 200


def test_deleting_the_workspace_takes_its_snapshots_down(client, workspace, people, db):
    _thread(client, workspace, "plans")
    share = _share(client, workspace, "plans", _bearer("mia", workspace)).json()["data"]
    db.get(Workspace, workspace["id"]).status = "deleted"
    db.commit()
    assert _public(client, share["share_token"]).status_code == 404
    assert db.execute(select(ShareSnapshot).where(ShareSnapshot.id == share["id"])).scalar_one().status == "active"


# A snapshot is read without signing in, so no member's email address may be in it.

def _message(client, ws, channel, *, source, content, **payload):
    r = client.post("/v1/events", json={
        "type": "workspace.message.posted", "source": source, "target": f"channel/{channel}",
        "network": ws["id"], "payload": {"content": content, "message_type": "chat", **payload},
    }, headers=_tok(ws))
    assert r.status_code == 200, r.text


def _published(client, ws, channel):
    share = _share(client, ws, channel, _bearer("mia", ws))
    assert share.status_code == 200, share.text
    view = _public(client, share.json()["data"]["share_token"])
    assert view.status_code == 200
    return view


def test_public_snapshot_carries_no_email_address(client, db, workspace, people):
    # Noname is a member who never set a display name.
    noname = User(email="noname@acme.test", display_name=None)
    db.add(noname)
    db.flush()
    db.add(WorkspaceMembership(workspace_id=workspace["id"], user_id=noname.id, role="member"))
    db.commit()
    _create_thread(client, workspace, name="plans", by="mia", visibility="public")
    db.execute(select(Channel).where(Channel.name == "plans")).scalar_one().title = "Plan with @adam@acme.test"
    db.commit()
    # Mentions are stored as `@<email>` tokens; these senders carry no name.
    _message(client, workspace, "plans", source="human:mia@acme.test",
             content="@adam@acme.test and @Noname@acme.test, can you review? cc @stranger@other.test.")
    _message(client, workspace, "plans", source="human:noname@acme.test", content="on it")
    _message(client, workspace, "plans", source="human:vic", content="me too", sender_email="vic@acme.test")
    # Some clients send the address as the name.
    _message(client, workspace, "plans", source="human:adam@acme.test", content="done",
             sender_name="adam@acme.test")
    _message(client, workspace, "plans", source="human:mia@acme.test", content="thanks", sender_name="Mia R.")
    _message(client, workspace, "plans", source="openagents:agent-alpha", content="noted")

    view = _published(client, workspace, "plans")
    body = json.dumps(view.json())
    assert "@acme.test" not in body and "@other.test" not in body, body
    data = view.json()["data"]
    assert data["title"] == "Plan with @Adam"
    assert [(m["sender_name"], m["sender_type"], m["content"]) for m in data["messages"]] == [
        ("Mia", "human", "@Adam and @noname, can you review? cc @stranger."),
        ("noname", "human", "on it"),
        ("Vic", "human", "me too"),
        ("Adam", "human", "done"),
        ("Mia R.", "human", "thanks"),
        ("openagents:agent-alpha", "agent", "noted"),
    ]
    # The members' own view of the thread is unchanged: it keeps the tokens.
    events = client.get("/v1/events", params={"network": workspace["id"], "channel": "plans"},
                        headers=_bearer("mia", workspace)).json()["data"]["events"]
    assert any("@adam@acme.test" in (e["payload"].get("content") or "") for e in events)


def test_notification_text_still_shows_an_unnamed_person_by_address(db, workspace, people):
    from app.services.people_notify import _readable_mentions
    text = "ping @adam@acme.test and @stranger@other.test"
    assert _readable_mentions(db, workspace["id"], text) == "ping @Adam and @stranger@other.test"
    assert _readable_mentions(db, workspace["id"], text, hide_addresses=True) == "ping @Adam and @stranger"
