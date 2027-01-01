# -*- coding: utf-8 -*-
"""A browser tab belongs to one person; a thread it is shown in opens it to that thread.

Owner and the owner's agents: use. People in the tab's thread: use. Other people's
agents in that thread: watch only. Everyone else: the tab does not exist.
"""

import pytest
from sqlalchemy import select

from app.models import (BrowserContext, BrowserTab, Channel, ChannelHumanMember, ChannelMember,
                        WorkspaceMember)
from tests.test_visibility import _bearer, _create_thread, _tok, no_push, people  # noqa: F401


def _agent(ws, name):
    return {**_tok(ws), "X-Agent-Name": name}


@pytest.fixture
def setup(client, db, workspace, people):
    wid = workspace["id"]
    alpha = db.execute(select(WorkspaceMember).where(
        WorkspaceMember.workspace_id == wid, WorkspaceMember.agent_name == "agent-alpha")).scalar_one()
    alpha.owner_email = "mia@acme.test"
    db.add(WorkspaceMember(workspace_id=wid, agent_name="vic-bot", owner_email="vic@acme.test", status="online"))
    thread = _create_thread(client, workspace, name="research", by="mia")
    channel = db.execute(select(Channel).where(Channel.workspace_id == wid, Channel.name == thread)).scalar_one()
    tabs = {
        # Opened by Mia's agent while working in the thread.
        "thread": BrowserTab(workspace_id=wid, created_by="openagents:agent-alpha", owner_email="mia@acme.test",
                             url="https://example.com/a", status="active", artifact_channels=[thread]),
        # Opened by Mia herself, shown nowhere.
        "private": BrowserTab(workspace_id=wid, created_by="human:user", owner_email="mia@acme.test",
                              url="https://example.com/b", status="active"),
        # From before owners were recorded: by an agent, and by "a person".
        "old-agent": BrowserTab(workspace_id=wid, created_by="openagents:vic-bot", url="https://example.com/c", status="active"),
        "old-person": BrowserTab(workspace_id=wid, created_by="human:user", url="https://example.com/d", status="active"),
    }
    db.add_all(tabs.values())
    db.commit()
    return {"ws": workspace, "channel": channel, "ids": {k: t.id for k, t in tabs.items()}}


def _listed(client, setup, headers):
    data = client.get(f"/v1/browser/tabs?network={setup['ws']['id']}", headers=headers).json()["data"]
    by_id = {t["id"]: t for t in data["tabs"]}
    return {name: by_id[i] for name, i in setup["ids"].items() if i in by_id}


def test_each_person_sees_their_own_tabs(client, setup):
    ws = setup["ws"]
    mia = _listed(client, setup, _bearer("mia", ws))
    assert set(mia) == {"thread", "private"}
    assert all(t["mine"] and t["access"] == "use" and t["owner"] == "mia@acme.test" for t in mia.values())
    # Vic is not in Mia's private thread: he gets only the tab his own agent opened long ago.
    assert set(_listed(client, setup, _bearer("vic", ws))) == {"old-agent"}
    # A tab nobody is recorded for stays with the admins.
    assert set(_listed(client, setup, _bearer("adam", ws))) >= {"old-person"}
    assert "old-person" not in _listed(client, setup, _bearer("mia", ws))


def test_an_owners_agents_use_the_tab_and_other_agents_do_not_see_it(client, setup):
    ws = setup["ws"]
    assert set(_listed(client, setup, _agent(ws, "agent-alpha"))) == {"thread", "private"}
    assert set(_listed(client, setup, _agent(ws, "vic-bot"))) == {"old-agent"}
    hidden = setup["ids"]["private"]
    assert client.get(f"/v1/browser/tabs/{hidden}", headers=_agent(ws, "vic-bot")).json()["code"] == 404
    assert client.get(f"/v1/browser/tabs/{hidden}/snapshot", headers=_agent(ws, "vic-bot")).json()["code"] == 404


def test_people_in_the_thread_use_its_tab_and_other_peoples_agents_only_watch(client, db, setup):
    ws, channel, tab = setup["ws"], setup["channel"], setup["ids"]["thread"]
    db.add(ChannelHumanMember(channel_id=channel.id, user_email="vic@acme.test"))
    db.add(ChannelMember(channel_id=channel.id, agent_name="vic-bot"))
    db.commit()

    vic = _listed(client, setup, _bearer("vic", ws))["thread"]
    assert vic["access"] == "use" and vic["mine"] is False and vic["owner"] == "mia@acme.test"
    bot = _listed(client, setup, _agent(ws, "vic-bot"))["thread"]
    assert bot["access"] == "watch" and bot["mine"] is False
    assert client.get(f"/v1/browser/tabs/{tab}", headers=_agent(ws, "vic-bot")).json()["code"] == 0

    # Watching is not using: every action is refused before the browser is touched.
    for action, body in (("navigate", {"url": "https://example.org"}), ("click", {"selector": "a"}),
                         ("type", {"selector": "input", "text": "x"}), ("press_key", {"key": "Enter"}),
                         ("evaluate", {"expression": "1"})):
        r = client.post(f"/v1/browser/tabs/{tab}/{action}", json=body, headers=_agent(ws, "vic-bot"))
        assert r.status_code == 403 or r.json().get("code") == 403, (action, r.text)
    assert client.delete(f"/v1/browser/tabs/{tab}", headers=_agent(ws, "vic-bot")).status_code == 403
    # Naming itself in the body instead of the header changes nothing.
    r = client.post(f"/v1/browser/tabs/{tab}/navigate", json={"url": "https://example.org", "source": "openagents:vic-bot"},
                    headers=_tok(ws))
    assert r.status_code == 403 or r.json().get("code") == 403

    # The thread opens only the tab shown in it, not the owner's other tabs.
    assert "private" not in _listed(client, setup, _bearer("vic", ws))


def test_a_saved_sign_in_is_its_owners_alone(client, db, setup):
    ws = setup["ws"]
    db.add(BrowserContext(workspace_id=ws["id"], name="Mia's Google", domain="google.com",
                          created_by="human:user", owner_email="mia@acme.test"))
    db.add(BrowserContext(workspace_id=ws["id"], name="Old login", domain="example.com", created_by="human:user"))
    db.commit()

    def names(headers):
        data = client.get(f"/v1/browser/contexts?network={ws['id']}", headers=headers).json()["data"]
        return {c["name"] for c in data["contexts"]}

    assert names(_bearer("mia", ws)) == {"Mia's Google"}
    assert names(_agent(ws, "agent-alpha")) == {"Mia's Google"}
    assert names(_bearer("vic", ws)) == set() and names(_agent(ws, "vic-bot")) == set()
    assert names(_bearer("adam", ws)) == {"Old login"}
    mine = db.execute(select(BrowserContext).where(BrowserContext.name == "Mia's Google")).scalar_one()
    assert client.delete(f"/v1/browser/contexts/{mine.id}", headers=_bearer("vic", ws)).json()["code"] == 404
    r = client.post("/v1/browser/tabs", json={"network": ws["id"], "context_id": mine.id}, headers=_bearer("vic", ws))
    assert r.json()["code"] == 404


def test_a_connection_that_names_no_agent_keeps_its_old_access(client, setup):
    assert set(_listed(client, setup, _tok(setup["ws"]))) == {"thread", "private", "old-agent", "old-person"}
