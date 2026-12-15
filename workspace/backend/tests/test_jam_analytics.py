# -*- coding: utf-8 -*-
"""Jam product analytics: which events a jam's life sends, who they belong to, and what they never carry."""

import sqlite3

import pytest

from app.models import Workspace
from app.services import analytics, jam_analytics
from tests.test_share_links import _account, _guest, _join, _published, _test_accounts, _token  # noqa: F401
from tests.test_visibility import no_push  # noqa: F401

BROWSER = {"User-Agent": "Mozilla/5.0 (Macintosh) Chrome/131"}
PHONE = {"User-Agent": "Mozilla/5.0 (iPhone) Safari/605"}


@pytest.fixture
def sent(monkeypatch):
    events = []
    monkeypatch.setattr(analytics, "analytics_enabled", lambda: True)
    monkeypatch.setattr(analytics, "capture", lambda distinct_id, event, properties=None, set_props=None, **_:
                        events.append((distinct_id, event, dict(properties or {}))) or True)
    jam_analytics._seen.clear()
    jam_analytics._marks.clear()
    return events


def _named(sent, name):
    return [(who, props) for who, event, props in sent if event == name]


def _setup(client, headers=BROWSER, auth=None):
    draft = {"title": "Secret roadmap", "agent_name": "reviewer", "agent_type": "codex", "intro": "Hello",
             "excerpts": [{"author": "owner", "text": "the plan is confidential"}]}
    setup = client.post("/v1/jam/setup", json=draft, headers={"User-Agent": "curl/8.5"}).json()["data"]
    h = {**headers, "X-Jam-Setup": setup["setupToken"], **({"Authorization": f"Bearer {auth}"} if auth else {})}
    assert client.get("/v1/jam/setup", headers=h).status_code == 200
    selection = {"title": "Secret roadmap", "files": [], "excerpts": [0], "guests_can_post": True, "hosting": "local",
                 "guest_agent_access": "approval", "guests_can_bring_agents": False, "access": "link", "expiry": "never"}
    r = client.post("/v1/jam/setup/confirm", json=selection, headers=h)
    assert r.status_code == 200, r.text
    return r.json()["data"]


def test_the_creator_funnel_from_draft_to_jam_is_one_flow_and_one_person(client, db, no_push, sent):
    state = _setup(client)
    (draft_who, draft), = _named(sent, "jam_draft_created")
    (opened_who, opened), = _named(sent, "jam_setup_opened")
    (created_who, created), = _named(sent, "jam_created")
    # The agent's draft is nobody's activity; the person who opened the page and created the jam is one visitor.
    assert draft["$process_person_profile"] is False and draft["active"] is False and draft["agent_type"] == "codex"
    assert opened_who == created_who and opened_who.startswith("jv_")
    assert opened["active"] is True and created["role"] == "owner" and created["signed_in"] is False
    # One id runs through the whole flow, so the funnel can be counted per jam.
    assert draft["jam_flow"] == opened["jam_flow"] == created["jam_flow"] == draft_who
    assert created["via"] == "setup_page" and created["hosting"] == "local" and created["topics"] == 1
    workspace = db.query(Workspace).filter(Workspace.slug == created["jam_id"]).one()
    assert workspace.settings["openagents_share"]["analytics"] == {"flow": draft_who, "hosting": "local", "aid": created_who}
    # Nothing of what the jam says or how to get in.
    text = repr(sent)
    for secret in ("Secret roadmap", "confidential", "reviewer", "Hello", workspace.password_hash, state.get("published", {}).get("token") or "\0"):
        assert secret not in text
    assert all(props["product"] == "jam" for _, _, props in sent)


def test_owner_and_guest_activity_and_what_counts_as_active(client, db, no_push, sent):
    data = _published(client, headers=BROWSER)
    token, owner = _token(data), {**BROWSER, "X-Workspace-Token": data["token"]}
    (owner_who, created), = _named(sent, "jam_created")
    assert created["via"] == "direct" and created["jam_flow"] == data["slug"]

    # The owner page polls: one "opened" per visit.
    for _ in range(3):
        assert client.get(f"/v1/guest-links/jam?network={data['slug']}", headers=owner).status_code == 200
    assert len(_named(sent, "jam_owner_opened")) == 1

    # The owner looking at their own guest link is still the owner; another browser is a guest.
    client.get(f"/v1/guest-links/public/{token}", headers=BROWSER)
    client.get(f"/v1/guest-links/public/{token}", headers=PHONE)
    client.get(f"/v1/guest-links/public/{token}", headers={"User-Agent": "python-requests/2"})   # a script is not a view
    views = _named(sent, "jam_viewed")
    assert [props["role"] for _, props in views] == ["owner", "guest"] and views[0][0] == owner_who

    # The agent connects for the first time: the owner's "agent ready", which is not the owner being active.
    _join(client, data, ["guest_turns"])
    _join(client, data, ["guest_turns"])
    (ready_who, ready), = _named(sent, "jam_agent_ready")
    assert ready_who == owner_who and ready["active"] is False and ready["agent_hosting"] == "local"

    # A guest signs in and asks: their account is the person, joined to what the browser did before.
    bearer = _account("Maya")
    h = {**PHONE, "Authorization": f"Bearer {bearer}"}
    joined = client.post(f"/v1/guest-links/public/{token}/guests", json={"name": "Maya"}, headers=h).json()["data"]
    r = client.post(f"/v1/guest-links/public/{token}/messages", json={"content": "is this done?"},
                    headers={**h, "X-Guest-Session": joined["session"]})
    assert r.status_code == 200, r.text
    (guest_who, _), = _named(sent, "jam_guest_joined")
    assert guest_who == "maya@guest-acct.test"
    (identified, link), = _named(sent, "$identify")
    assert identified == guest_who and link["$anon_distinct_id"] == views[1][0]
    (msg_who, msg), = _named(sent, "jam_message_posted")
    assert msg_who == guest_who and msg["role"] == "guest" and msg["active"] is True
    # The owner learns a guest came and wrote, without that making the owner active.
    for name in ("jam_guest_arrived", "jam_guest_message_received"):
        (who, props), = _named(sent, name)
        assert who == owner_who and props["active"] is False
    assert "is this done?" not in repr(sent) and "Maya" not in repr(sent)

    # The owner answers and claims the jam: from here on the account is the owner.
    assert client.post(f"/v1/guest-links/jam/messages?network={data['slug']}", json={"content": "yes"}, headers=owner).status_code == 200
    assert _named(sent, "jam_message_posted")[-1][1]["role"] == "owner"
    alex = _account("Alex")
    r = client.post("/v1/guest-links/claim", json={"network": data["slug"]}, headers={**owner, "Authorization": f"Bearer {alex}"})
    assert r.status_code == 200, r.text
    (claim_who, _), = _named(sent, "jam_claimed")
    assert claim_who == "alex@guest-acct.test"
    assert ("alex@guest-acct.test", owner_who) in [(who, p["$anon_distinct_id"]) for who, p in _named(sent, "$identify")]
    db.expire_all()
    assert jam_analytics.owner_actor(db.query(Workspace).filter(Workspace.slug == data["slug"]).one()) == "alex@guest-acct.test"


def test_an_agents_answer_counts_and_its_status_lines_do_not(client, db, no_push, sent):
    data = _published(client, headers=BROWSER)
    workspace = db.query(Workspace).filter(Workspace.slug == data["slug"]).one()
    sent.clear()
    jam_analytics.agent_replied(workspace, "openagents:pr-reviewer", {"content": "Reading files", "message_type": "status"})
    jam_analytics.agent_replied(workspace, "human:owner", {"content": "hello", "message_type": "chat"})
    jam_analytics.agent_replied(workspace, "openagents:pr-reviewer", {"content": "Here is the answer", "message_type": "chat"})
    (who, props), = _named(sent, "jam_agent_replied")
    assert who == "ja_" + data["slug"] and props["$process_person_profile"] is False and props["active"] is False
    assert "Here is the answer" not in repr(sent)


@pytest.mark.skipif(sqlite3.sqlite_version_info < (3, 38), reason="posting an agent's chat message needs SQLite's ->> operator")
def test_the_agents_answer_is_counted_without_a_person(client, db, no_push, sent):
    data = _published(client, headers=BROWSER)
    post = lambda payload: client.post("/v1/events", json={
        "type": "workspace.message.posted", "source": "openagents:pr-reviewer", "target": f"channel/{data['channel']['name']}",
        "payload": payload, "network": data["workspaceId"]}, headers={"X-Workspace-Token": data["token"]})
    assert post({"content": "Here is the answer", "message_type": "chat"}).status_code == 200
    post({"content": "Reading files", "message_type": "status"})
    (who, props), = _named(sent, "jam_agent_replied")
    assert who == "ja_" + data["slug"] and props["$process_person_profile"] is False and props["active"] is False
    assert "Here is the answer" not in repr(sent)


def test_nothing_is_sent_when_analytics_is_off_or_for_the_example_profiles(client, db, no_push, monkeypatch):
    calls = []
    monkeypatch.setattr(analytics, "capture", lambda *a, **k: calls.append(a) or True)
    _published(client, headers=BROWSER)   # analytics is off in tests
    assert calls == []
    monkeypatch.setattr(analytics, "analytics_enabled", lambda: True)
    assert jam_analytics.emit("seed-tom-becker@openagents.org", "jam_viewed", role="guest") is False
    assert jam_analytics.emit("jv_abc", "jam_viewed", role="guest") is True
    assert calls[-1][2]["product"] == "jam"
    # A hash of the address and browser: stable, and neither can be read back from it.
    one = jam_analytics.visitor_hash("203.0.113.9", "Mozilla/5.0")
    assert one == jam_analytics.visitor_hash("203.0.113.9", "Mozilla/5.0") != jam_analytics.visitor_hash("203.0.113.10", "Mozilla/5.0")
    assert "203.0.113.9" not in one and len(one) == 27


def test_a_copied_guest_link_is_reported_by_the_page(client, db, no_push, sent):
    data = _published(client, headers=BROWSER)
    owner = {**BROWSER, "X-Workspace-Token": data["token"]}
    sent.clear()
    for _ in range(2):   # a double click is one copy
        assert client.post("/v1/jam/signal", json={"name": "guest_link_copied", "network": data["slug"]}, headers=owner).status_code == 200
    client.post("/v1/jam/signal", json={"name": "guest_link_copied", "token": _token(data)}, headers=PHONE)
    copies = _named(sent, "jam_link_copied")
    assert [props["role"] for _, props in copies] == ["owner", "guest"]
    # Unknown names, a wrong credential and a dead link are not counted, and not an error for the page.
    sent.clear()
    assert client.post("/v1/jam/signal", json={"name": "anything_else", "network": data["slug"]}, headers=owner).status_code == 200
    assert client.post("/v1/jam/signal", json={"name": "guest_link_copied", "network": data["slug"]}, headers=BROWSER).status_code == 200
    assert client.post("/v1/jam/signal", json={"name": "guest_link_copied", "token": "nope"}, headers=BROWSER).status_code == 200
    assert sent == []


def test_a_visit_is_counted_once_across_backend_processes(monkeypatch):
    """A page's polls land on every process in turn: the shared cache decides who counts."""
    from app import cache

    class Shared:
        def __init__(self): self.keys = {}
        def set(self, name, value, nx=False, ex=None):
            if nx and name in self.keys:
                return None
            self.keys[name] = ex
            return True
    shared = Shared()
    monkeypatch.setattr(cache, "_lazy_client", lambda: shared)
    jam_analytics._seen.clear()
    assert jam_analytics.once("view:jam:visitor", 1800) is True
    assert jam_analytics.once("view:jam:visitor", 1800) is False       # this process remembers
    jam_analytics._seen.clear()                                         # another process, same cache
    assert jam_analytics.once("view:jam:visitor", 1800) is False
    assert jam_analytics.once("view:jam:someone-else", 1800) is True
    assert all("visitor" not in name for name in shared.keys) and set(shared.keys.values()) == {1800}

    def down():
        raise RuntimeError("cache down")
    monkeypatch.setattr(cache, "_lazy_client", down)
    jam_analytics._seen.clear()
    assert jam_analytics.once("view:jam:visitor", 1800) is True         # counted here instead


def test_reading_the_skill_file_is_counted_with_the_kind_of_reader(client, db, no_push, sent):
    for agent in ("curl/8.5", "Claude-User/1.0", "Mozilla/5.0 (compatible; Twitterbot/1.0)", "Mozilla/5.0 (Macintosh) Chrome/131"):
        assert client.get("/jam/start.md", headers={"User-Agent": agent}).status_code == 200
    assert client.get("/jam/start.md", headers={"User-Agent": "curl/8.5"}).status_code == 200   # again within ten minutes: one read
    assert client.get("/jam/skill.md", headers={"User-Agent": "node"}).status_code == 200
    reads = _named(sent, "jam_instructions_read")
    assert [(props["doc"], props["reader"]) for _, props in reads] == [
        ("start", "command_line"), ("start", "claude"), ("start", "crawler"), ("start", "browser"), ("skill", "node")]
    assert all(props["$process_person_profile"] is False and "curl" not in repr(props) for _, props in reads)


def test_our_own_and_test_accounts_are_marked_so_dashboards_leave_them_out(sent, monkeypatch):
    monkeypatch.setattr(jam_analytics.config, "JAM_TEAM_EMAILS", "lead@ours.io")
    monkeypatch.setattr(jam_analytics.config, "JAM_ANALYTICS_EXCLUDE", "tester@mail.io, @throwaway.net")
    for email, ours in (("lead@ours.io", True), ("lead+trial@ours.io", True), ("tester@mail.io", True), ("x@throwaway.net", True),
                        ("someone@mail.io", False), ("lead@ours.io.evil.com", False), ("x@notthrowaway.net.org", False)):
        assert jam_analytics._listed(email) is ours, email

    def at(browser, network, ours=False):
        jam_analytics._visitor.set(browser)
        jam_analytics._place.set(network)
        jam_analytics._ours.set(ours)

    def last():
        return sent[-1][2].get("team", False)

    # A stranger, before anyone of ours was seen there.
    at("jv_stranger", "jp_cafe")
    jam_analytics.emit("jv_stranger", "jam_viewed", role="guest")
    assert last() is False
    # One of ours signs in from a browser: that event is marked, and the person is flagged for PostHog's own filter.
    at("jv_laptop", "jp_office")
    jam_analytics.emit("lead@ours.io", "jam_created", role="owner")
    assert last() is True
    # The same browser signed out, another browser on the same network, and an agent fetching from it: all ours.
    jam_analytics.emit("jv_laptop", "jam_viewed", role="guest")
    assert last() is True
    at("jv_phone", "jp_office")
    jam_analytics.emit("jv_phone", "jam_viewed", role="guest")
    assert last() is True
    jam_analytics.emit("jd_draft", "jam_draft_created", role="agent", person=False)
    assert last() is True
    # Elsewhere, the stranger is still a stranger; a listed test machine is always ours.
    at("jv_stranger", "jp_cafe")
    jam_analytics.emit("jv_stranger", "jam_viewed", role="guest")
    assert last() is False
    at("jv_bot", "jp_lab", ours=True)
    jam_analytics.emit("jv_bot", "jam_viewed", role="guest")
    assert last() is True
    # What a jam's agent does follows the jam; a real guest in our jam still counts.
    at(None, None)
    jam_analytics.emit("ja_slug", "jam_agent_replied", {"team_jam": True}, role="agent", person=False)
    assert last() is True and "team_jam" not in sent[-1][2]
    jam_analytics.emit("guest@mail.io", "jam_message_posted", {"team_jam": True}, role="guest")
    assert last() is False and "team_jam" not in sent[-1][2]


def test_a_jam_made_by_one_of_ours_is_noted_as_ours(client, db, no_push, sent, monkeypatch):
    monkeypatch.setattr(jam_analytics.config, "JAM_ANALYTICS_EXCLUDE", "@guest-acct.test")
    _setup(client, auth=_account("Our Tester"))
    (who, created), = _named(sent, "jam_created")
    assert who == "our.tester@guest-acct.test" and created["team"] is True
    workspace = db.query(Workspace).filter(Workspace.slug == created["jam_id"]).one()
    assert workspace.settings["openagents_share"]["analytics"]["team"] is True
    assert jam_analytics.jam_props(workspace)["team_jam"] is True
