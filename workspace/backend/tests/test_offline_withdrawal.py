# -*- coding: utf-8 -*-
"""Requests waiting on an offline agent are taken back on Stop or hand-over.

WeJot feedback (2026-11-26): "@A 干活，它没反应，也无从停止；我又@B去接手干活，
结果出现了两个agent交错在运行". A's laptop was shut; the request waited in the
event stream, and A ran it when the lid opened, on top of B's work.
"""
import time
import uuid
from datetime import datetime, timedelta, timezone

import app.access as access
import pytest
from sqlalchemy import select

from app.models import ApprovalRequest, EventRecord, User, WorkspaceMember, WorkspaceMembership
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
        EventRecord.source == "system:workspace").order_by(EventRecord.timestamp)).scalars().all()
    found = [r for r in rows if (r.metadata_ or {}).get("system_notice") == kind]
    s.close()
    return found


def post(client, workspace, channel, by, content, reply_to=None):
    payload = {"content": content, "message_type": "chat", "sender_email": f"{by}@acme.test"}
    if reply_to:
        payload["reply_to"] = reply_to
    r = client.post("/v1/events", json={
        "type": "workspace.message.posted", "source": f"human:{by}",
        "target": f"channel/{channel}", "network": workspace["id"], "payload": payload,
    }, headers=_tok(workspace))
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    return data["id"], data["metadata"] or {}


def agent_post(client, workspace, channel, agent, content, message_type="status", metadata=None):
    r = client.post("/v1/events", json={
        "type": "workspace.message.posted", "source": f"openagents:{agent}",
        "target": f"channel/{channel}", "network": workspace["id"],
        "payload": {"content": content, "message_type": message_type}, "metadata": metadata or {},
    }, headers=_tok(workspace))
    assert r.status_code == 200, r.text


def skip_notice(client, workspace, channel):
    """agent-alpha's connector is back for one page of old messages, says it
    skipped them (BaseAdapter._postNotice), and is gone before the next page."""
    set_online(workspace, "agent-alpha", True)
    agent_post(client, workspace, channel, "agent-alpha", "Skipped 500 message(s) sent more than 60 minutes ago "
               "while this agent was offline — resend if still needed.", "chat", {"notice": True})
    set_online(workspace, "agent-alpha", False)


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
    """WeJot review (12-21): a plain @mention of another agent used to withdraw
    everything the offline agent held, an independent task included. Only a
    reply to the request hands it over now; a plain mention is pointed out."""

    def test_asking_another_agent_for_something_else_keeps_both(self, client, workspace, team):
        ch = thread(client, workspace)
        first, meta = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        assert meta["target_agents"] == ["agent-alpha"]

        _, meta = post(client, workspace, ch, "mia", "@agent-beta something unrelated: update the docs")
        assert meta["target_agents"] == ["agent-beta"]

        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert first in agent_poll(client, workspace, "agent-alpha")
        assert notices(workspace, ch, "offline_agent_handed_over") == []
        # The person is told the offline agent still holds it, and how to take it back.
        [notice] = notices(workspace, ch, "offline_agent_pending")
        assert notice.metadata_["agent"] == "agent-alpha"
        assert notice.metadata_["pending_message_ids"] == [first]
        assert notice.metadata_["withdrawn_message_ids"] == []
        text = notice.payload["content"]
        assert "1 request" in text and "reply to that request and mention agent-beta" in text

        # Said once: further messages to agent-beta do not repeat it.
        post(client, workspace, ch, "mia", "@agent-beta and the changelog")
        assert len(notices(workspace, ch, "offline_agent_pending")) == 1
        # A new request to agent-alpha is pointed out again, with both.
        second, _ = post(client, workspace, ch, "mia", "@agent-alpha also add a test")
        post(client, workspace, ch, "mia", "@agent-beta one more doc page")
        latest = notices(workspace, ch, "offline_agent_pending")[-1]
        assert sorted(latest.metadata_["pending_message_ids"]) == sorted([first, second])

    def test_replying_to_the_request_hands_it_over(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        assert first in agent_poll(client, workspace, "agent-alpha")

        _, meta = post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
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
        assert notice.metadata_["pending_message_ids"] == []
        assert "agent-beta" in notice.payload["content"]

    def test_handing_over_one_of_two_requests_keeps_the_other(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        second, _ = post(client, workspace, ch, "mia", "@agent-alpha and refresh the screenshots")

        post(client, workspace, ch, "mia", "@agent-beta take the login bug", reply_to=first)

        assert record(first)[0]["target_agents"] == ["__no_response__"]
        assert record(second)[0]["target_agents"] == ["agent-alpha"]
        assert agent_poll(client, workspace, "agent-alpha") == [second]
        [notice] = notices(workspace, ch, "offline_agent_handed_over")
        assert notice.metadata_["withdrawn_message_ids"] == [first]
        assert notice.metadata_["pending_message_ids"] == [second]
        assert "1 other request" in notice.payload["content"]

    def test_an_online_agent_keeps_its_work(self, client, workspace, team):
        set_online(workspace, "agent-alpha", True)
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta take this over", reply_to=first)
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_handed_over") == []
        assert notices(workspace, ch, "offline_agent_pending") == []

    def test_a_started_request_is_left_alone(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        agent_post(client, workspace, ch, "agent-alpha", "Reading the auth module…", "thinking")
        set_online(workspace, "agent-alpha", False)  # then the lid closed
        post(client, workspace, ch, "mia", "@agent-beta take over", reply_to=first)
        assert record(first)[0]["target_agents"] == ["agent-alpha"]

    # WeJot Windows retest (12-22): the connector's own "Skipped 500 messages"
    # counted as the agent at work, so a newer request it had not even read
    # was taken for started: B got the job and A still ran it when it was back.
    def test_a_skip_notice_does_not_mean_the_request_was_started(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        skip_notice(client, workspace, ch)
        post(client, workspace, ch, "mia", "@agent-beta take over", reply_to=first)
        assert first not in agent_poll(client, workspace, "agent-alpha")
        assert [w["reason"] for w in record(first)[0]["withdrawn_from"]] == ["handed_over"]

    def test_a_request_behind_a_skip_notice_is_still_pointed_out(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        skip_notice(client, workspace, ch)
        post(client, workspace, ch, "mia", "@agent-beta update the docs")
        [notice] = notices(workspace, ch, "offline_agent_pending")
        assert notice.metadata_["pending_message_ids"] == [first]

    def test_a_thread_the_agent_reported_busy_is_left_alone(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        set_online(workspace, "agent-alpha", False, busy=[ch])
        post(client, workspace, ch, "mia", "@agent-beta take over", reply_to=first)
        assert record(first)[0]["target_agents"] == ["agent-alpha"]

    def test_naming_both_agents_keeps_both(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta @agent-alpha pair on it", reply_to=first)
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_pending") == []

    def test_another_persons_request_is_not_theirs_to_take_back(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "ned", "@agent-beta take over", reply_to=first)
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_handed_over") == []
        # Nor is ned told about mia's requests.
        assert notices(workspace, ch, "offline_agent_pending") == []

    def test_a_message_that_addresses_no_agent_takes_nothing_back(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@ned@acme.test can you review when it lands?", reply_to=first)
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_pending") == []

    # The connector skips requests over an hour old only on the first page it
    # reads when it is back; behind 500 others, an old one still runs.
    def test_a_request_older_than_the_replay_limit_is_handed_over_too(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        backdate(first, 120)
        post(client, workspace, ch, "mia", "@agent-beta take over", reply_to=first)
        assert first not in agent_poll(client, workspace, "agent-alpha")
        assert len(notices(workspace, ch, "offline_agent_handed_over")) == 1
        assert notices(workspace, ch, "offline_agent_pending") == []

    @pytest.mark.parametrize("took_it", ["at work within the hour", "answered it later"])
    def test_an_old_request_the_agent_took_is_left_alone(self, client, workspace, team, took_it):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        after, meta = (90, {"in_reply_to": first}) if took_it == "answered it later" else (10, {})
        age(workspace, ch, after)
        agent_post(client, workspace, ch, "agent-alpha", "Fixed the login page.", "chat", meta)
        age(workspace, ch, 120 - after)
        post(client, workspace, ch, "mia", "@agent-beta take over", reply_to=first)
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert "withdrawn_from" not in record(first)[0]

    def test_an_old_request_nobody_replied_to_is_left_to_the_connector(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        backdate(first, 120)
        post(client, workspace, ch, "mia", "@agent-beta take over")
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_pending") == []


class TestHandOverWaitsForApproval:
    """WeJot review (12-21): handing over to an agent that needs approval
    withdrew the request at once; a rejection then left it with nobody."""

    @pytest.fixture
    def gated(self, workspace, team):
        s = TestingSessionLocal()
        beta = s.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == workspace["id"],
                                                       WorkspaceMember.agent_name == "agent-beta")).scalar_one()
        beta.request_approver_email = "ned@acme.test"
        s.commit(); s.close()

    def pending_approval(self, workspace):
        s = TestingSessionLocal()
        row = s.execute(select(ApprovalRequest).where(ApprovalRequest.workspace_id == workspace["id"],
                                                      ApprovalRequest.status == "pending")).scalar_one()
        s.close()
        return row.id

    def test_withdrawn_only_once_the_new_agent_is_approved(self, client, workspace, team, gated):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)

        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        [waiting] = notices(workspace, ch, "offline_agent_handover_pending")
        assert waiting.metadata_["pending_message_ids"] == [first]

        approval = self.pending_approval(workspace)
        r = client.post(f"/v1/approvals/{approval}/approve", headers={"Authorization": "Bearer ned"},
                        json={"network": workspace["id"]})
        assert r.status_code == 200, r.text

        withdrawn, _ = record(first)
        assert withdrawn["target_agents"] == ["__no_response__"]
        assert withdrawn["withdrawn_from"][0]["reason"] == "handed_over"
        assert len(notices(workspace, ch, "offline_agent_handed_over")) == 1

    def test_a_rejected_hand_over_leaves_the_request_with_the_offline_agent(self, client, workspace, team, gated):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        approval = self.pending_approval(workspace)
        r = client.post(f"/v1/approvals/{approval}/reject", headers={"Authorization": "Bearer ned"},
                        json={"network": workspace["id"]})
        assert r.status_code == 200, r.text
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert first in agent_poll(client, workspace, "agent-alpha")

    def approve(self, client, workspace, expect=200):
        approval = self.pending_approval(workspace)
        r = client.post(f"/v1/approvals/{approval}/approve", headers={"Authorization": "Bearer ned"},
                        json={"network": workspace["id"]})
        assert r.status_code == expect, r.text
        return r

    # WeJot Windows retest (12-22): the offline agent came back and did the job
    # while the approval waited; approving then started the new agent on it too.
    @pytest.mark.parametrize("came_back", ["replied", "online"])
    def test_not_started_if_the_offline_agent_took_it_meanwhile(self, client, workspace, team, gated, came_back):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        set_online(workspace, "agent-alpha", True)
        assert first in agent_poll(client, workspace, "agent-alpha")
        if came_back == "replied":
            agent_post(client, workspace, ch, "agent-alpha", "Fixed the login page.", "chat")

        self.approve(client, workspace)

        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert agent_poll(client, workspace, "agent-beta") == []
        assert notices(workspace, ch, "offline_agent_handed_over") == []
        [notice] = notices(workspace, ch, "offline_agent_handover_taken")
        assert notice.metadata_["agent"] == "agent-alpha"
        assert "agent-beta was not started" in notice.payload["content"]

    # WeJot Windows retest (12-22): once a hand-over of a request had waited for
    # an approval, every later approval of a reply to it was taken for the same
    # hand-over, and the agent got nothing.
    @pytest.mark.parametrize("before", ["rejected", "taken", "only_pointed_out"])
    def test_a_later_approval_is_not_the_earlier_hand_over(self, client, workspace, team, gated, before):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        replied_to = first
        if before == "only_pointed_out":  # waiting too, never handed over
            replied_to, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the sign-up page")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        if before != "taken":
            r = client.post(f"/v1/approvals/{self.pending_approval(workspace)}/reject",
                            headers={"Authorization": "Bearer ned"}, json={"network": workspace["id"]})
            assert r.status_code == 200, r.text
        set_online(workspace, "agent-alpha", True)
        assert first in agent_poll(client, workspace, "agent-alpha")
        agent_post(client, workspace, ch, "agent-alpha", "Fixed the login page.", "chat")
        if before == "taken":
            self.approve(client, workspace)
        told = len(notices(workspace, ch, "offline_agent_handover_taken"))
        assert told == (1 if before == "taken" else 0)
        assert agent_poll(client, workspace, "agent-beta") == []

        post(client, workspace, ch, "mia", "@agent-beta please write the tests", reply_to=replied_to)
        self.approve(client, workspace)

        assert len(agent_poll(client, workspace, "agent-beta")) == 1
        assert len(notices(workspace, ch, "offline_agent_handover_taken")) == told

    # WeJot Windows retest (12-22): any post by the offline agent counted as it
    # taking the request, its connector's "Skipped 1 message" notice included.
    @pytest.mark.parametrize("gone_again", [False, True])
    @pytest.mark.parametrize("came_back,started", [
        ("not at all", True),
        ("too late, says nothing", True),
        ("too late, posts a status", True),
        ("too late, says it skipped the request", True),
        ("too late, answers a newer request", True),
        # Approved after the hour, but the job was taken within it.
        ("in time, finished within the hour", False),
        ("in time, finished after the hour", False),
        ("in time, still at work", False),
    ])
    def test_approved_more_than_an_hour_after_the_request(self, client, workspace, team, gated,
                                                          came_back, started, gone_again):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        in_time = came_back.startswith("in time")
        age(workspace, ch, 10 if in_time else 61)
        if came_back != "not at all":
            set_online(workspace, "agent-alpha", True)
        if came_back.endswith("posts a status"):
            agent_post(client, workspace, ch, "agent-alpha", "Syncing the status of another thread")
        elif came_back.endswith("skipped the request"):  # BaseAdapter._postNotice
            agent_post(client, workspace, ch, "agent-alpha", "Skipped 1 message(s) sent more than 60 minutes ago "
                       "while this agent was offline — resend if still needed.", "chat", {"notice": True})
        elif came_back.endswith("answers a newer request"):
            newer, _ = post(client, workspace, ch, "mia", "@agent-alpha check the home page copy")
            agent_post(client, workspace, ch, "agent-alpha", "The copy is fine.", "chat", {"in_reply_to": newer})
        elif came_back.endswith("within the hour"):
            agent_post(client, workspace, ch, "agent-alpha", "Fixed the login page.", "chat")
            age(workspace, ch, 55)
        elif came_back.endswith("after the hour"):
            age(workspace, ch, 55)
            agent_post(client, workspace, ch, "agent-alpha", "Fixed the login page.", "chat", {"in_reply_to": first})
        elif came_back.endswith("still at work"):
            agent_post(client, workspace, ch, "agent-alpha", "Reading the login page")
            age(workspace, ch, 55)

        if gone_again:
            set_online(workspace, "agent-alpha", False)

        self.approve(client, workspace)

        assert len(agent_poll(client, workspace, "agent-beta")) == (1 if started else 0)
        assert len(notices(workspace, ch, "offline_agent_handover_taken")) == (0 if started else 1)
        if gone_again or not started:
            # Whoever does the job, only one of them can still be given it.
            assert (first in agent_poll(client, workspace, "agent-alpha")) is not started

    @pytest.mark.parametrize("over_ms,taken", [(0, True), (1, False)])
    def test_the_hour_ends_where_the_connector_ends_it(self, db, workspace, team, over_ms, taken):
        """STALE_MESSAGE_MAX_AGE_MS: exactly an hour old still runs, older is skipped."""
        from app.models import Channel, Workspace
        from app.services.offline_withdrawal import PENDING_WINDOW_MS, _picked_up
        set_online(workspace, "agent-alpha", True)
        row = EventRecord(id=str(uuid.uuid4()), network_id=workspace["id"], type="workspace.message.posted",
                          source="human:mia", target="channel/login-fix", timestamp=1_000,
                          payload={"content": "fix"}, metadata_={"target_agents": ["agent-alpha"]})
        assert _picked_up(db, db.get(Workspace, workspace["id"]), Channel(name="login-fix"), "agent-alpha",
                          row, 1_000 + PENDING_WINDOW_MS + over_ms) is taken

    def test_a_request_never_handed_over_does_not_hold_up_an_approval(self, client, workspace, team, gated):
        ch = thread(client, workspace)
        set_online(workspace, "agent-alpha", True)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        agent_post(client, workspace, ch, "agent-alpha", "Fixed the login page.", "chat")
        post(client, workspace, ch, "mia", "@agent-beta please write the tests", reply_to=first)
        self.approve(client, workspace)
        assert len(agent_poll(client, workspace, "agent-beta")) == 1
        assert notices(workspace, ch, "offline_agent_handover_taken") == []

    def test_started_as_asked_if_nobody_took_it(self, client, workspace, team, gated):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        self.approve(client, workspace)
        assert len(agent_poll(client, workspace, "agent-beta")) == 1
        assert first not in agent_poll(client, workspace, "agent-alpha")

    @pytest.mark.parametrize("skipped", ["before the reply", "while the approval waited"])
    def test_approved_after_the_offline_agent_only_said_it_skipped_others(self, client, workspace, team, gated, skipped):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        if skipped == "before the reply":
            skip_notice(client, workspace, ch)
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        if skipped == "while the approval waited":
            skip_notice(client, workspace, ch)
        self.approve(client, workspace)
        assert len(agent_poll(client, workspace, "agent-beta")) == 1
        assert first not in agent_poll(client, workspace, "agent-alpha")
        assert [w["reason"] for w in record(first)[0]["withdrawn_from"]] == ["handed_over"]
        assert notices(workspace, ch, "offline_agent_handover_taken") == []

    def test_a_skip_notice_before_the_reply_does_not_hide_the_hand_over(self, client, workspace, team, gated):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        skip_notice(client, workspace, ch)
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        assert len(notices(workspace, ch, "offline_agent_handover_pending")) == 1
        set_online(workspace, "agent-alpha", True)
        agent_post(client, workspace, ch, "agent-alpha", "Fixed the login page.", "chat", {"in_reply_to": first})
        self.approve(client, workspace)
        assert agent_poll(client, workspace, "agent-beta") == []
        assert len(notices(workspace, ch, "offline_agent_handover_taken")) == 1

    def test_started_as_asked_if_the_request_was_stopped_meanwhile(self, client, workspace, team, gated):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        stop(client, workspace, ch, "agent-alpha")
        self.approve(client, workspace)
        assert len(agent_poll(client, workspace, "agent-beta")) == 1
        assert notices(workspace, ch, "offline_agent_handover_taken") == []

    # WeJot Windows retest (12-22): a reply asking A to carry on and B to help
    # lost A's request once B was approved: the approved copy only knew B.
    @pytest.mark.parametrize("content", [
        "@agent-alpha @agent-beta alpha carries on, beta writes the tests",
        "@agent-beta @agent-alpha beta writes the tests, alpha carries on",
    ])
    def test_an_agent_the_reply_asked_to_carry_on_keeps_its_request(self, client, workspace, team, gated, content):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        reply, meta = post(client, workspace, ch, "mia", content, reply_to=first)
        assert meta["target_agents"] == ["agent-alpha"]

        self.approve(client, workspace)

        meta, _ = record(first)
        assert meta["target_agents"] == ["agent-alpha"] and "withdrawn_from" not in meta
        assert notices(workspace, ch, "offline_agent_handed_over") == []
        assert {first, reply} <= set(agent_poll(client, workspace, "agent-alpha"))
        assert len(agent_poll(client, workspace, "agent-beta")) == 1

    # WeJot Windows retest (12-22): approving a request for an agent removed in
    # the meantime started it anyway and took the work from the offline agent.
    @pytest.mark.parametrize("how", ["removed", "deleted"])
    def test_an_agent_removed_while_waiting_cannot_be_started(self, client, workspace, team, gated, how):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        s = TestingSessionLocal()
        beta = s.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == workspace["id"],
                                                       WorkspaceMember.agent_name == "agent-beta")).scalar_one()
        if how == "removed":
            beta.status = "removed"
        else:
            s.delete(beta)
        s.commit(); s.close()

        r = self.approve(client, workspace, expect=409)

        assert "agent-beta was removed" in r.text
        assert self.pending_approval(workspace)  # still there to reject
        assert record(first)[0]["target_agents"] == ["agent-alpha"]
        assert notices(workspace, ch, "offline_agent_handed_over") == []
        assert first in agent_poll(client, workspace, "agent-alpha")

    def test_an_agent_that_is_only_offline_can_be_started(self, client, workspace, team, gated):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)
        set_online(workspace, "agent-beta", False)
        self.approve(client, workspace)
        assert record(first)[0]["target_agents"] == ["__no_response__"]

    # WeJot Windows retest (12-22): the hand-over check's savepoint released
    # the approval push before the message committed.
    def test_the_reviewer_is_pushed_once_the_message_is_committed(self, client, workspace, team, gated, monkeypatch):
        import app.services.notify as notify_mod
        import app.services.push as push_mod
        sent = []
        monkeypatch.setattr(notify_mod, "SessionLocal", TestingSessionLocal)
        monkeypatch.setattr(notify_mod, "_dispatch", notify_mod._send)  # in-line, so the order is fixed
        monkeypatch.setattr(push_mod, "fanout_for_notification", lambda snapshot: sent.append(snapshot))
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")

        post(client, workspace, ch, "mia", "@agent-beta please take this over", reply_to=first)

        assert self.pending_approval(workspace)
        assert [p["recipient_email"] for p in sent] == ["ned@acme.test"]


def age(workspace, channel, minutes):
    """Move everything in the thread that many minutes into the past."""
    s = TestingSessionLocal()
    for row in s.execute(select(EventRecord).where(EventRecord.network_id == workspace["id"],
                                                   EventRecord.target == f"channel/{channel}")).scalars():
        row.timestamp -= minutes * 60 * 1000
    s.commit(); s.close()


def backdate(message_id, minutes):
    s = TestingSessionLocal()
    s.get(EventRecord, message_id).timestamp = int(time.time() * 1000) - minutes * 60 * 1000
    s.commit(); s.close()


def chatter(workspace, channel, after_message_id, count):
    """`count` chat messages in the thread, a second apart, after the given one; none for agent-alpha."""
    _, ts = record(after_message_id)
    s = TestingSessionLocal()
    for i in range(count):
        s.add(EventRecord(id=str(uuid.uuid4()), network_id=workspace["id"], type="workspace.message.posted",
                          source="human:ned", target=f"channel/{channel}", timestamp=ts + (i + 1) * 1000,
                          payload={"content": f"note {i}", "message_type": "chat"},
                          metadata_={"target_agents": ["__no_response__"]}))
    s.commit(); s.close()


class TestBusyThreads:
    """WeJot review (12-21): only the newest 50 messages were read, so a request
    with more chatter after it was never found, by Stop or by a hand-over."""

    def test_stop_finds_requests_behind_a_long_conversation(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        second, _ = post(client, workspace, ch, "mia", "@agent-alpha and add a test")
        backdate(first, 20)
        chatter(workspace, ch, first, 60)
        backdate(second, 10)
        chatter(workspace, ch, second, 260)  # past one page as well

        stop(client, workspace, ch, "agent-alpha")

        assert record(first)[0]["target_agents"] == ["__no_response__"]
        assert record(second)[0]["target_agents"] == ["__no_response__"]
        [notice] = notices(workspace, ch, "offline_agent_stopped")
        assert notice.metadata_["withdrawn_message_ids"] == [first, second]

    def test_a_reply_hands_over_a_request_behind_a_long_conversation(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        backdate(first, 10)
        chatter(workspace, ch, first, 60)
        post(client, workspace, ch, "mia", "@agent-beta take this over", reply_to=first)
        assert record(first)[0]["target_agents"] == ["__no_response__"]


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

    def test_stop_withdraws_a_request_behind_a_skip_notice(self, client, workspace, team):
        ch = thread(client, workspace)
        first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
        skip_notice(client, workspace, ch)
        stop(client, workspace, ch, "agent-alpha")
        assert first not in agent_poll(client, workspace, "agent-alpha")
        assert record(first)[0]["withdrawn_from"][0]["reason"] == "stopped"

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
    monkeypatch.setattr(withdrawal, "review_handover", boom)
    monkeypatch.setattr(withdrawal, "withdraw_on_stop", boom)
    ch = thread(client, workspace)
    first, _ = post(client, workspace, ch, "mia", "@agent-alpha fix the login bug")
    second, meta = post(client, workspace, ch, "mia", "@agent-beta take over", reply_to=first)
    assert meta["target_agents"] == ["agent-beta"]
    stop(client, workspace, ch, "agent-alpha")
    assert record(first)[0]["target_agents"] == ["agent-alpha"]
    assert record(second)[0]["target_agents"] == ["agent-beta"]
