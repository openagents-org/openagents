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


# WeJot Windows retest (12-22): only the newest 500 agent messages were read,
# so enough messages that woke nobody pushed earlier hops out of the count.
@pytest.mark.parametrize("plain", [5, 6, 7])
def test_messages_that_wake_nobody_never_reset_the_count(client, workspace, team, monkeypatch, plain):
    import app.mods.workspace_mod as workspace_mod
    monkeypatch.setattr(config, "COMPLETION_ROUTING_MAX_HANDOFFS", LIMIT)
    monkeypatch.setattr(workspace_mod, "_HOP_PAGE", 3)  # the 500 rows, scaled down
    ch = thread(client, workspace)
    set_mode(workspace, ch, "passive")
    post(client, workspace, ch, "mia", "@agent-alpha draft the release plan")
    assert ping_pong(client, workspace, ch, LIMIT + 1)[-1]["target_agents"] == ["__no_response__"]

    for i in range(plain):
        assert agent_says(client, workspace, ch, "agent-alpha", f"plain {i}")["target_agents"] == ["__no_response__"]
    again = agent_says(client, workspace, ch, "agent-alpha", "@agent-beta review once more")

    assert again["target_agents"] == ["__no_response__"]
    assert len(notices(workspace, ch, "agent_handoff_limit")) == 1
    post(client, workspace, ch, "mia", "@agent-alpha go on")
    assert agent_says(client, workspace, ch, "agent-alpha", "@agent-beta over to you")["target_agents"] == ["agent-beta"]


@pytest.fixture
def router(monkeypatch):
    """A routing model that always picks the agent that did not just speak."""
    import app.mods.workspace_mod as workspace_mod
    calls = []

    async def route(channel, event, db, workspace, **kwargs):
        calls.append(event.source)
        return ["agent-beta" if event.source == "openagents:agent-alpha" else "agent-alpha"]
    monkeypatch.setattr(config, "ROUTER_LLM_ENABLED", True)
    monkeypatch.setattr(workspace_mod, "_routing_model_configured", lambda: True)
    monkeypatch.setattr(workspace_mod, "_route_with_llm", route)
    return calls


# WeJot Windows retest (12-22): hops the router chose were never counted
# against the limit, so a workflow thread went on past it.
@pytest.mark.parametrize("explicit_hops", [LIMIT, 0])
def test_hops_the_router_chose_count_too(client, workspace, team, monkeypatch, router, explicit_hops):
    monkeypatch.setattr(config, "COMPLETION_ROUTING_MAX_HANDOFFS", LIMIT)
    ch = thread(client, workspace)
    set_mode(workspace, ch, "workflow")
    post(client, workspace, ch, "mia", "@agent-alpha draft the release plan")

    turns = ping_pong(client, workspace, ch, explicit_hops)
    for i in range(explicit_hops, LIMIT + 2):
        sender = "agent-alpha" if i % 2 == 0 else "agent-beta"
        turns.append(agent_says(client, workspace, ch, sender, f"done with step {i}, carrying on"))

    assert [t["target_agents"] for t in turns[:LIMIT]] == [["agent-beta"], ["agent-alpha"]] * (LIMIT // 2)
    assert [t["target_agents"] for t in turns[LIMIT:]] == [["__no_response__"]] * 2
    assert len(notices(workspace, ch, "agent_handoff_limit")) == 1
    post(client, workspace, ch, "mia", "@agent-alpha keep going")
    assert agent_says(client, workspace, ch, "agent-alpha", "next step")["target_agents"] == ["agent-beta"]


def test_hops_the_fallback_chose_count_too(client, workspace, team, monkeypatch):
    """No routing model: the fallback hands an agent's message to the thread's master."""
    import app.mods.workspace_mod as workspace_mod
    monkeypatch.setattr(config, "COMPLETION_ROUTING_MAX_HANDOFFS", 2)
    monkeypatch.setattr(workspace_mod, "_routing_model_configured", lambda: False)
    ch = thread(client, workspace)
    set_mode(workspace, ch, "workflow")
    s = TestingSessionLocal()
    row = s.execute(select(Channel).where(Channel.workspace_id == workspace["id"], Channel.name == ch)).scalar_one()
    row.master_agent = "agent-alpha"
    s.commit(); s.close()
    post(client, workspace, ch, "mia", "@agent-beta start")
    hops = [agent_says(client, workspace, ch, "agent-beta", f"step {i} done")["target_agents"] for i in range(3)]
    assert hops == [["agent-alpha"], ["agent-alpha"], ["__no_response__"]]

