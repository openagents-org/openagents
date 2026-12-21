# -*- coding: utf-8 -*-
"""Agents handing a thread back and forth with "@the-other …" stop at a limit.

WeJot review (12-21): explicit agent hand-offs skip the router, so two agents
that keep opening their replies with each other's name passed the turn 12
times (and on) in workflow and passive threads with nothing to end it. The
hand-off document's acceptance asks that a task never bounce between two
agents forever.
"""
import pytest
from sqlalchemy import select

from app.config import config
from app.models import Channel, EventRecord
from tests.conftest import TestingSessionLocal
from tests.test_director_rule import _tok, no_push  # noqa: F401
from tests.test_offline_withdrawal import notices, post, team, thread  # noqa: F401

LIMIT = 4


def agent_says(client, workspace, channel, agent, content):
    r = client.post("/v1/events", json={
        "type": "workspace.message.posted", "source": f"openagents:{agent}",
        "target": f"channel/{channel}", "network": workspace["id"],
        "payload": {"content": content, "message_type": "chat"},
    }, headers=_tok(workspace))
    assert r.status_code == 200, r.text
    return r.json()["data"]["metadata"] or {}


def set_mode(workspace, channel, mode):
    s = TestingSessionLocal()
    row = s.execute(select(Channel).where(Channel.workspace_id == workspace["id"],
                                          Channel.name == channel)).scalar_one()
    if mode == "workflow":
        row.orchestration_mode = "workflow"
        row.orchestration_instruction = "agent-alpha drafts, agent-beta reviews, until it is right."
    elif mode == "passive":
        row.response_mode = "passive"
    s.commit(); s.close()


def ping_pong(client, workspace, channel, turns):
    out = []
    for i in range(turns):
        sender, other = ("agent-alpha", "agent-beta") if i % 2 == 0 else ("agent-beta", "agent-alpha")
        out.append(agent_says(client, workspace, channel, sender, f"@{other} your turn ({i})"))
    return out


@pytest.mark.parametrize("mode", ["dynamic", "workflow", "passive"])
def test_agents_handing_back_and_forth_stop_at_the_limit(client, workspace, team, mode, monkeypatch):
    monkeypatch.setattr(config, "COMPLETION_ROUTING_MAX_HANDOFFS", LIMIT)
    ch = thread(client, workspace)
    set_mode(workspace, ch, mode)
    post(client, workspace, ch, "mia", "@agent-alpha draft the release plan")

    turns = ping_pong(client, workspace, ch, LIMIT + 2)

    assert [t["target_agents"] for t in turns[:LIMIT]] == [["agent-beta"], ["agent-alpha"]] * (LIMIT // 2)
    for held in turns[LIMIT:]:
        assert held["target_agents"] == ["__no_response__"]
        assert held["loop_guard"] == "agent_handoff"
    # Said once per run, not on every held message.
    [notice] = notices(workspace, ch, "agent_handoff_limit")
    assert "Mention an agent to continue" in notice.payload["content"]

    # A person writing starts a new run.
    post(client, workspace, ch, "mia", "@agent-alpha keep going")
    assert ping_pong(client, workspace, ch, 1)[0]["target_agents"] == ["agent-beta"]


def test_hops_are_counted_since_the_last_person_only(client, workspace, team, monkeypatch):
    monkeypatch.setattr(config, "COMPLETION_ROUTING_MAX_HANDOFFS", LIMIT)
    ch = thread(client, workspace)
    for _ in range(3):
        post(client, workspace, ch, "mia", "@agent-alpha next step")
        turns = ping_pong(client, workspace, ch, LIMIT)
        assert all(t["target_agents"] != ["__no_response__"] for t in turns)
    assert notices(workspace, ch, "agent_handoff_limit") == []


def test_replies_that_hand_off_to_nobody_do_not_count(client, workspace, team, monkeypatch):
    monkeypatch.setattr(config, "COMPLETION_ROUTING_MAX_HANDOFFS", LIMIT)
    ch = thread(client, workspace)
    set_mode(workspace, ch, "passive")
    post(client, workspace, ch, "mia", "@agent-alpha draft the release plan")
    for i in range(LIMIT + 2):
        assert agent_says(client, workspace, ch, "agent-alpha", f"progress note {i}")["target_agents"] == ["__no_response__"]
    assert ping_pong(client, workspace, ch, 1)[0]["target_agents"] == ["agent-beta"]
    s = TestingSessionLocal()
    assert not [r for r in s.execute(select(EventRecord)).scalars() if (r.metadata_ or {}).get("loop_guard")]
    s.close()
