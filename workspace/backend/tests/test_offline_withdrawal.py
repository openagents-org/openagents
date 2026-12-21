# -*- coding: utf-8 -*-
"""Requests waiting on an offline agent are taken back on Stop or hand-over.

WeJot feedback (2026-11-26): "@A 干活，它没反应，也无从停止；我又@B去接手干活，
结果出现了两个agent交错在运行". A's laptop was shut; the request waited in the
event stream, and A ran it when the lid opened, on top of B's work.
"""
from datetime import datetime, timedelta, timezone

import app.access as access
import pytest
from sqlalchemy import select

from app.models import EventRecord, User, WorkspaceMember, WorkspaceMembership
from tests.conftest import TestingSessionLocal
from tests.test_director_rule import _claims, _create_thread, _post, _tok, no_push  # noqa: F401


@pytest.fixture
def team(db, workspace, monkeypatch):
    """mia and ned, agent-alpha offline (its laptop is shut), agent-beta online."""
    from app.services.access_model import create_grant, get_or_create_builtin_groups
    mapping = {}
    for name in ("mia", "ned"):
        email = f"{name}@acme.test"
        user = User(email=email, display_name=name.capitalize())
        db.add(user)
        db.flush()
        db.add(WorkspaceMembership(workspace_id=workspace["id"], user_id=user.id, role="member"))
        mapping[name] = _claims(email, name.capitalize())
    db.add(WorkspaceMember(workspace_id=workspace["id"], agent_name="agent-beta", agent_type="codex",
                           owner_email="test@example.com"))
    everyone = get_or_create_builtin_groups(db, workspace["id"])["everyone"]
    create_grant(db, workspace["id"], resource_kind="agent", resource_id="agent-beta",
                 grantee_kind="group", grantee_id=everyone.id, rights=["act"], granted_by="test@example.com")
    db.commit()
    monkeypatch.setattr(access, "verify_identity_claims", lambda tok: mapping.get(tok))
    set_online(workspace, "agent-alpha", False)
    set_online(workspace, "agent-beta", True)
    return mapping


def set_online(workspace, agent, online, busy=None):
    s = TestingSessionLocal()
    m = s.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == workspace["id"],
                                                WorkspaceMember.agent_name == agent)).scalar_one()
    m.status = "online"
    m.last_heartbeat = datetime.now(timezone.utc) - (timedelta(seconds=5) if online else timedelta(hours=1))
    m.busy_channels = busy or []
    s.commit()
    s.close()


def record(message_id):
    s = TestingSessionLocal()
    row = s.get(EventRecord, message_id)
    meta, ts = dict(row.metadata_ or {}), row.timestamp
    s.close()
    return meta, ts


def notices(workspace, channel, kind):
    s = TestingSessionLocal()
    rows = s.execute(select(EventRecord).where(
        EventRecord.network_id == workspace["id"], EventRecord.target == f"channel/{channel}",
        EventRecord.source == "system:workspace")).scalars().all()
    found = [r for r in rows if (r.metadata_ or {}).get("system_notice") == kind]
    s.close()
    return found


def post(client, workspace, channel, by, content):
    r = client.post("/v1/events", json={
        "type": "workspace.message.posted", "source": f"human:{by}",
        "target": f"channel/{channel}", "network": workspace["id"],
        "payload": {"content": content, "message_type": "chat", "sender_email": f"{by}@acme.test"},
    }, headers=_tok(workspace))
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    return data["id"], data["metadata"] or {}


def agent_post(client, workspace, channel, agent, content, message_type="status"):
    r = client.post("/v1/events", json={
        "type": "workspace.message.posted", "source": f"openagents:{agent}",
        "target": f"channel/{channel}", "network": workspace["id"],
        "payload": {"content": content, "message_type": message_type},
    }, headers=_tok(workspace))
    assert r.status_code == 200, r.text


def stop(client, workspace, channel, agent, by="mia"):
    r = client.post("/v1/events", json={
        "type": "workspace.agent.control", "source": f"human:{by}",
        "target": f"openagents:{agent}", "network": workspace["id"], "visibility": "direct",
        "payload": {"action": "stop", "channel": channel, "sender_email": f"{by}@acme.test"},
    }, headers=_tok(workspace))
    assert r.status_code == 200, r.text


def agent_poll(client, workspace, agent):
    r = client.get("/v1/events", params={"network": workspace["id"], "type": "workspace.message.posted",
                                        "target_agents": agent, "limit": 500}, headers=_tok(workspace))
    assert r.status_code == 200
    return [e["id"] for e in r.json()["data"]["events"]
            if agent in ((e.get("metadata") or {}).get("target_agents") or [])]


def thread(client, workspace):
    return _create_thread(client, workspace, name="login-fix", by="mia", participants=("agent-alpha", "agent-beta"))


class TestHandOver:
    def test_asking_another_agent_takes_the_request_back_from_the_offline_one(self, client, workspace, team):
        ch = thread(client, workspace)
        first, meta = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        assert meta["target_agents"] == ["agent-alpha"]
        assert first in agent_poll(client, workspace, "agent-alpha")

        _, meta = post(client, workspace, ch, "mia", "@agent-beta please take over the login bug")
        assert meta["target_agents"] == ["agent-beta"]

        withdrawn, _ = record(first)
        assert withdrawn["target_agents"] == ["__no_response__"]
        assert withdrawn["withdrawn_from"][0]["agent"] == "agent-alpha"
        assert withdrawn["withdrawn_from"][0]["reason"] == "handed_over"
        # agent-alpha's poll when its laptop opens no longer carries it.
        assert first not in agent_poll(client, workspace, "agent-alpha")
        [notice] = notices(workspace, ch, "offline_agent_handed_over")
        assert notice.metadata_["agent"] == "agent-alpha"
        assert notice.metadata_["withdrawn_message_ids"] == [first]
        assert "agent-beta" in notice.payload["content"]

    def test_an_online_agent_keeps_its_work(self, client, workspace, team):
        set_online(workspace, "agent-alpha", True)
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta update the docs")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_handed_over") == []

    def test_a_started_request_is_left_alone(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        agent_post(client, workspace, ch, "agent-alpha", "Reading the auth module…", "thinking")
        set_online(workspace, "agent-alpha", False)  # then the lid closed
        post(client, workspace, ch, "mia", "@agent-beta take over")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]

    def test_a_thread_the_agent_reported_busy_is_left_alone(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        set_online(workspace, "agent-alpha", False, busy=[ch])
        post(client, workspace, ch, "mia", "@agent-beta take over")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]

    def test_naming_both_agents_keeps_both(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta @agent-alpha pair on it")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]

    def test_another_persons_request_is_not_theirs_to_take_back(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "ned", "@agent-beta update the docs")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]

    def test_a_message_that_addresses_no_agent_takes_nothing_back(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@ned@acme.test can you review when it lands?")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]

    def test_requests_older_than_the_replay_limit_are_left_to_the_connector(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        s = TestingSessionLocal()
        row = s.get(EventRecord, first)
        row.timestamp -= 2 * 60 * 60 * 1000
        s.commit(); s.close()
        post(client, workspace, ch, "mia", "@agent-beta take over")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]


class TestStopOnOfflineAgent:
    def test_stop_withdraws_what_waits_for_it_and_says_so(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        second, _ = post(client, workspace, ch, "mia", "@agent-alpha and add a test")

        stop(client, workspace, ch, "agent-alpha")

        for message_id in (first, second):
            meta, _ = record(message_id)
            assert meta["target_agents"] == ["__no_response__"]
            assert meta["withdrawn_from"][0]["reason"] == "stopped"
        assert agent_poll(client, workspace, "agent-alpha") == []
        [notice] = notices(workspace, ch, "offline_agent_stopped")
        assert notice.metadata_["withdrawn_message_ids"] == [first, second]
        assert "2 messages" in notice.payload["content"]

        # Pressing it again finds nothing left and says nothing more.
        stop(client, workspace, ch, "agent-alpha")
        assert len(notices(workspace, ch, "offline_agent_stopped")) == 1

    def test_stop_on_an_online_agent_is_its_own_business(self, client, workspace, team):
        set_online(workspace, "agent-alpha", True)
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        stop(client, workspace, ch, "agent-alpha")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_stopped") == []

    def test_stop_keeps_other_agents_work(self, client, workspace, team):
        ch = thread(client, workspace)
        both, _ = post(client, workspace, ch, "mia", "@agent-alpha @agent-beta compare notes")
        stop(client, workspace, ch, "agent-alpha")
        assert record(both)[0]["target_agents"] == ["agent-beta"]


def test_a_failing_check_never_blocks_the_message_or_the_stop(client, workspace, team, monkeypatch):
    import app.services.offline_withdrawal as withdrawal

    def boom(*args, **kwargs):
        raise RuntimeError("database hiccup")
    monkeypatch.setattr(withdrawal, "withdraw_on_handover", boom)
    monkeypatch.setattr(withdrawal, "withdraw_on_stop", boom)
    ch = thread(client, workspace)
    first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
    second, meta = post(client, workspace, ch, "mia", "@agent-beta take over")
    assert meta["target_agents"] == ["agent-beta"]
    stop(client, workspace, ch, "agent-alpha")
    assert record(first)[0]["target_agents"] == ["agent-alpha"]
    assert record(second)[0]["target_agents"] == ["agent-beta"]
