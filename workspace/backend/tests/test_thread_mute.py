# -*- coding: utf-8 -*-
"""Muting a thread: a personal setting, and no phone push for that thread's ordinary activity."""

from sqlalchemy.orm import sessionmaker

from app.models import Channel, ChannelHumanMember
from app.services import push, thread_mute
from tests.test_visibility import _bearer, _tok, no_push, people  # noqa: F401


def _put(client, ws, headers, value):
    return client.put(f"/v1/personal-settings/{thread_mute.KEY}", json={"network": ws["id"], "value": value}, headers=headers)


def _get(client, ws, headers):
    return client.get(f"/v1/personal-settings/{thread_mute.KEY}?network={ws['id']}", headers=headers).json()["data"]["value"]


def test_the_muted_list_is_kept_per_person(client, workspace, people):
    mia = _bearer("mia", workspace)
    assert _put(client, workspace, mia, {"threads": ["thread-a", "thread-b"]}).status_code == 200
    assert _get(client, workspace, _bearer("mia", workspace)) == {"threads": ["thread-a", "thread-b"]}
    assert _get(client, workspace, _bearer("adam", workspace)) is None
    assert _put(client, workspace, mia, {"threads": []}).status_code == 200


def test_a_malformed_list_is_refused(client, workspace, people):
    mia = _bearer("mia", workspace)
    for bad in (["thread-a"], {"threads": "thread-a"}, {"threads": [1]}, {"threads": [""]}, {"threads": ["a"], "extra": 1},
                {"threads": ["t"] * (thread_mute.MAX_THREADS + 1)}):
        assert _put(client, workspace, mia, bad).status_code == 400, bad
    assert _put(client, workspace, _tok(workspace), {"threads": []}).status_code == 403


def _phones(client, workspace, db, monkeypatch, emails):
    headers = {"X-Workspace-Token": workspace["token"]}
    for email in emails:
        assert client.post("/v1/devices/register", json={
            "network": workspace["id"], "fcm_token": f"TOKEN-{email}", "device_type": "ios", "user_email": email,
        }, headers=headers).status_code == 200
    channel = db.query(Channel).filter_by(workspace_id=workspace["id"], name=workspace["channel"]["name"]).one()
    for email in emails:
        db.add(ChannelHumanMember(channel_id=channel.id, user_email=email))
    db.commit()
    sent = []
    monkeypatch.setattr(push, "SessionLocal", sessionmaker(bind=db.get_bind()))
    monkeypatch.setattr(push, "send_push", lambda tokens, alert, data: (sent.append(sorted(tokens)) or list(tokens), []))
    return sent


def _mute(db, workspace, email, threads):
    from app.models import PersonalSetting
    db.add(PersonalSetting(workspace_id=str(workspace["id"]), user_email=email, key=thread_mute.KEY, value={"threads": threads}))
    db.commit()


def _reply(workspace, channel):
    push._fanout_impl(workspace["id"], {   # the people fixtures switch the public entry point off
        "id": "agent-reply", "type": "workspace.message.posted", "source": "openagents:agent-alpha",
        "target": f"channel/{channel}", "payload": {"content": "Done", "message_type": "chat"}, "metadata": {},
    })


def test_a_reply_in_a_muted_thread_does_not_reach_that_persons_phone(client, workspace, db, monkeypatch):
    channel = workspace["channel"]["name"]
    sent = _phones(client, workspace, db, monkeypatch, ["mia@example.com", "adam@example.com"])
    _mute(db, workspace, "mia@example.com", [channel])
    _reply(workspace, channel)
    assert sent == [["TOKEN-adam@example.com"]]


def test_muting_another_thread_changes_nothing(client, workspace, db, monkeypatch):
    channel = workspace["channel"]["name"]
    sent = _phones(client, workspace, db, monkeypatch, ["mia@example.com"])
    _mute(db, workspace, "mia@example.com", ["some-other-thread"])
    _reply(workspace, channel)
    assert sent == [["TOKEN-mia@example.com"]]


def _notification(workspace, channel, **over):
    return {"id": "n1", "workspace_id": str(workspace["id"]), "title": "t", "message": "m", "channel_name": channel,
            "source": "openagents:agent-alpha", "reason": "task_completed", "kind": "", "recipient_email": "", "sender_email": "", **over}


def test_an_inbox_notification_for_a_muted_thread_stays_off_that_phone(client, workspace, db, monkeypatch):
    channel = workspace["channel"]["name"]
    sent = _phones(client, workspace, db, monkeypatch, ["mia@example.com", "adam@example.com"])
    _mute(db, workspace, "mia@example.com", [channel])
    push.fanout_for_notification(_notification(workspace, channel))
    assert sent == [["TOKEN-adam@example.com"]]


def test_what_is_addressed_to_the_person_still_gets_through(client, workspace, db, monkeypatch):
    channel = workspace["channel"]["name"]
    sent = _phones(client, workspace, db, monkeypatch, ["mia@example.com"])
    _mute(db, workspace, "mia@example.com", [channel])
    push.fanout_for_notification(_notification(workspace, channel, reason="mention", kind="mention", recipient_email="mia@example.com"))
    push.fanout_for_notification(_notification(workspace, channel, reason="approval", recipient_email="mia@example.com"))
    assert sent == [["TOKEN-mia@example.com"], ["TOKEN-mia@example.com"]]
