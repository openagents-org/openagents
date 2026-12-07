"""GET /v1/agents/{agent}/usage — what the workspace recorded of an agent's work."""
import time

from app.models import EventRecord, WorkspaceMember
from tests.test_visibility import _tok, no_push, people  # noqa: F401

DAY_MS = 24 * 60 * 60 * 1000


def _event(db, ws, i, source, target, days_ago, message_type=None):
    payload = {"content": f"reply {i}"}
    if message_type:
        payload["message_type"] = message_type
    db.add(EventRecord(id=f"usage-{i}", network_id=ws["id"], type="workspace.message.posted",
                       source=source, target=target, payload=payload, metadata_={},
                       timestamp=int(time.time() * 1000) - int(days_ago * DAY_MS)))


def test_counts_replies_and_threads_per_window(client, workspace, db):
    db.add(WorkspaceMember(workspace_id=workspace["id"], agent_name="writer", status="online"))
    _event(db, workspace, 1, "openagents:writer", "channel/a", 1)
    _event(db, workspace, 2, "openagents:writer", "channel/a", 2, "chat")
    _event(db, workspace, 3, "openagents:writer", "channel/b", 10)
    # Steps, other agents and people, and anything older than 30 days don't count.
    _event(db, workspace, 4, "openagents:writer", "channel/a", 1, "status")
    _event(db, workspace, 5, "openagents:other", "channel/a", 1)
    _event(db, workspace, 6, "human:ann@acme.test", "channel/a", 1)
    _event(db, workspace, 7, "openagents:writer", "channel/c", 40)
    # A DM is not a thread anyone else can open.
    _event(db, workspace, 8, "openagents:writer", "human:ann@acme.test", 1)
    db.commit()
    r = client.get(f"/v1/agents/writer/usage?network={workspace['id']}", headers=_tok(workspace))
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    week, month = data["windows"]
    assert (week["days"], week["replies"], week["threads"]) == (7, 2, 1)
    assert (month["days"], month["replies"], month["threads"]) == (30, 3, 2)
    assert data["generated_at"] > month["since"]


def test_no_work_is_zero_not_missing(client, workspace, db):
    db.add(WorkspaceMember(workspace_id=workspace["id"], agent_name="idle", status="online"))
    db.commit()
    data = client.get(f"/v1/agents/idle/usage?network={workspace['id']}", headers=_tok(workspace)).json()["data"]
    assert [w["replies"] for w in data["windows"]] == [0, 0]


def test_unknown_agent_is_404(client, workspace):
    assert client.get(f"/v1/agents/nobody/usage?network={workspace['id']}", headers=_tok(workspace)).status_code == 404


def test_threads_hidden_from_the_viewer_are_not_counted(client, workspace, db, people):
    from app.models import Channel, ChannelHumanMember
    from tests.test_visibility import _bearer, _join
    from tests.test_presence_profile import _set_profile
    # An agent Mia owns and her teammates may use.
    _join(client, workspace, "writer")
    _set_profile(client, workspace, "writer", owner_email="mia@acme.test")
    assert client.post("/v1/grants", json={"network": workspace["id"], "resource_kind": "agent", "resource_id": "writer",
                                           "grantee_kind": "human", "grantee_id": "vic@acme.test", "rights": ["read", "act"]},
                       headers=_bearer("mia", workspace)).status_code == 200
    db.add(Channel(workspace_id=workspace["id"], name="open", title="Open", status="active", visibility="public"))
    secret = Channel(workspace_id=workspace["id"], name="secret", title="Secret", status="active", visibility="private")
    db.add(secret); db.flush()
    db.add(ChannelHumanMember(channel_id=secret.id, user_email="mia@acme.test"))
    _event(db, workspace, 11, "openagents:writer", "channel/open", 1)
    _event(db, workspace, 12, "openagents:writer", "channel/secret", 1)
    db.commit()
    def week(who):
        r = client.get(f"/v1/agents/writer/usage?network={workspace['id']}", headers=_bearer(who, workspace))
        assert r.status_code == 200, r.text
        return r.json()["data"]["windows"][0]["replies"]
    assert week("mia") == 2
    assert week("vic") == 1
