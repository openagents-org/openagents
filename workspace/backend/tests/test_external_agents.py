"""Agents from other apps: linking, the agent's inbox and replies, and waking it."""

import base64
import json
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select

from app.config import config
from app.firebase_auth import mint_workspace_session
from app.models import EventRecord, ExternalAgent, HubEventSubscription, User, WorkspaceMember, WorkspaceMembership
from app.services import external_agents

SECRET = "whsec_" + base64.b64encode(b"k" * 32).decode()
CALLBACK = "https://receiver.example.com/mcp-events/callback_1"


@pytest.fixture(autouse=True)
def session_secret(monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_SESSION_SECRET", "test-session-secret-at-least-32-bytes")
    monkeypatch.setattr(external_agents, "RETRY_WAITS", (0, 0))


@pytest.fixture(autouse=True)
def no_push_thread(monkeypatch):
    """Keep the phone-push thread out of these tests.

    A message to a person files a notification, and its push is sent from a
    separate thread with its own session. The suite's sessions all share one
    in-memory SQLite connection, so that thread closing its session could roll
    back a write the request thread had not committed yet: the reply's
    "handled" mark was lost in roughly one run in six. PostgreSQL gives every
    session its own connection, so this is a property of the test database.
    """
    import app.services.notify as notify_mod
    monkeypatch.setattr(notify_mod, "_dispatch", lambda snapshot: None)


@pytest.fixture(autouse=True)
def no_cloud_dispatch():
    with patch("app.services.cloud_agent.invoke_cloud_agents", new_callable=AsyncMock):
        yield


def _person(db, workspace, email, name, role):
    user = User(email=email, display_name=name)
    db.add(user)
    db.flush()
    db.add(WorkspaceMembership(workspace_id=workspace["id"], user_id=user.id, role=role))
    db.commit()
    token, _ = mint_workspace_session({"email": email, "display_name": name})
    return {"user": user, "headers": {"Authorization": f"Bearer {token}"}}


@pytest.fixture
def person(db, workspace):
    return _person(db, workspace, "test@example.com", "Tess", "owner")


@pytest.fixture
def key(client, person):
    return client.post("/v1/account/api-keys", headers=person["headers"], json={"name": "Dot"}).json()["data"]["key"]


@pytest.fixture
def posts():
    """Capture outgoing webhook calls; answer 200 and echo a verification challenge."""
    calls = []

    def fake(url, body, headers):
        calls.append({"url": url, "body": json.loads(body), "raw": body, "headers": headers})
        parsed = calls[-1]["body"]
        answer = json.dumps({"challenge": parsed.get("challenge")}).encode() if parsed.get("type") == "verification" else b"{}"
        return 200, answer, None

    with patch.object(external_agents, "_post", side_effect=fake):
        yield calls


def rpc(client, key, method, params=None, msg_id=1):
    response = client.post("/mcp", headers={"Authorization": f"Bearer {key}"},
                           json={"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params or {}})
    assert response.status_code == 200, response.text
    return response.json()


def tool(client, key, name, **args):
    result = rpc(client, key, "tools/call", {"name": name, "arguments": args})["result"]
    return result.get("structuredContent") or result["content"][0]["text"], result["isError"]


def add(client, person, workspace, name="dot", app="chatgpt"):
    response = client.post("/v1/external-agents", headers=person["headers"],
                           json={"network": workspace["id"], "agent_name": name, "app": app, "display_name": "Dot"})
    assert response.status_code == 200, response.text
    assert response.json()["code"] == 0, response.text
    return response.json()["data"]


def linked(client, person, key, workspace, **kwargs):
    setup = add(client, person, workspace, **kwargs)
    data, is_error = tool(client, key, "link_agent", code=setup["linkCode"])
    assert not is_error, data
    return setup


def say(client, person, workspace, thread, text):
    response = client.post("/v1/events", headers=person["headers"], json={
        "network": workspace["id"], "type": "workspace.message.posted", "source": "human:test@example.com",
        "target": f"channel/{thread}", "payload": {"content": text, "sender_type": "human"}})
    assert response.status_code == 200 and response.json()["code"] == 0, response.text
    return response.json()["data"]


def test_add_shows_setup_and_an_unlinked_agent(client, db, person, workspace):
    setup = add(client, person, workspace)
    assert setup["linkCode"].startswith("oa-") and setup["linkCode"] in setup["setupMessage"]
    assert "agent.mention" in setup["setupMessage"] and setup["mcpUrl"].endswith("/mcp")
    assert setup["linked"] is False and setup["delivery"] == "check_in"
    member = db.get(WorkspaceMember, (workspace["id"], "dot"))
    assert member.agent_type == "external:chatgpt" and member.status == "offline" and member.owner_email == "test@example.com"
    # Only the hash of the code is kept.
    row = db.execute(select(ExternalAgent)).scalar_one()
    assert row.link_code_hash and setup["linkCode"] not in (row.link_code_hash,)
    listed = client.get(f"/v1/external-agents?network={workspace['id']}", headers=person["headers"]).json()["data"]
    assert [a["agentName"] for a in listed["external_agents"]] == ["dot"] and listed["external_agents"][0]["mine"]
    # The name is taken now, as an agent name and as a label.
    again = client.post("/v1/external-agents", headers=person["headers"],
                        json={"network": workspace["id"], "agent_name": "dot", "app": "grok"})
    assert again.json()["code"] == 409
    assert client.post("/v1/external-agents", headers=person["headers"],
                       json={"network": workspace["id"], "agent_name": "x y", "app": "grok"}).json()["code"] == 400
    assert client.post("/v1/external-agents", headers=person["headers"],
                       json={"network": workspace["id"], "agent_name": "muse", "app": "nope"}).json()["code"] == 400


def test_link_code_is_single_use_and_bound_to_the_owner(client, db, person, key, workspace):
    setup = add(client, person, workspace)
    other = _person(db, workspace, "sam@example.com", "Sam", "member")
    other_key = client.post("/v1/account/api-keys", headers=other["headers"], json={"name": "x"}).json()["data"]["key"]
    data, is_error = tool(client, other_key, "link_agent", code=setup["linkCode"])
    assert is_error and "another OpenAgents account" in data
    data, is_error = tool(client, key, "link_agent", code="oa-000000000000")
    assert is_error and "not valid" in data
    data, is_error = tool(client, key, "link_agent", code=setup["linkCode"])
    assert not is_error and data["agent"] == "dot" and data["linked"] is True
    db.expire_all()
    assert db.get(WorkspaceMember, (workspace["id"], "dot")).status == "online"
    data, is_error = tool(client, key, "link_agent", code=setup["linkCode"])
    assert is_error
    # Someone who does not own the agent cannot manage it.
    assert client.post(f"/v1/external-agents/dot/link-code?network={workspace['id']}",
                       headers=other["headers"]).json()["code"] == 403
    listed = client.get(f"/v1/external-agents?network={workspace['id']}", headers=person["headers"]).json()["data"]
    assert listed["external_agents"][0]["linked"] is True and listed["external_agents"][0]["linkedClientName"]


def test_agent_tools_need_a_link(client, person, key, workspace):
    data, is_error = tool(client, key, "get_inbox")
    assert is_error and "link_agent" in data


def test_inbox_read_and_reply(client, db, person, key, workspace):
    linked(client, person, key, workspace)
    started, _ = tool(client, key, "delegate_task", task="Draft the launch note", agents=["dot"])
    thread = started["thread"]
    inbox, is_error = tool(client, key, "get_inbox")
    assert not is_error, inbox
    assert len(inbox["pending"]) == 1
    item = inbox["pending"][0]
    assert item["thread"] == thread and item["content"].endswith("Draft the launch note") and item["from"] == "Tess"
    # Reading does not clear it.
    assert len(tool(client, key, "get_inbox")[0]["pending"]) == 1
    read, is_error = tool(client, key, "read_thread", thread=thread)
    assert not is_error and read["messages"][-1]["id"] == item["message_id"]

    # A second mention lands after the agent last looked: the reply must not swallow it.
    late = say(client, person, workspace, thread, "@dot also add the pricing")
    reply, is_error = tool(client, key, "post_reply", thread=thread, content="Here is the draft.",
                           in_reply_to=item["message_id"])
    assert not is_error, reply
    assert reply["posted"] and reply["still_pending"] == 1
    posted = db.get(EventRecord, reply["message_id"])
    assert posted.source == "openagents:dot" and posted.target == f"channel/{thread}"
    assert posted.payload["content"] == "Here is the draft." and posted.metadata_["external_app"] == "chatgpt"
    assert posted.metadata_["in_reply_to"] == item["message_id"]
    inbox, _ = tool(client, key, "get_inbox")
    assert [m["message_id"] for m in inbox["pending"]] == [late["id"]]
    handled, is_error = tool(client, key, "mark_handled", thread=thread)
    assert not is_error and handled["still_pending"] == 0
    # Its own reply never shows up as waiting.
    assert tool(client, key, "get_inbox")[0]["pending"] == []
    # The person sees the agent's reply through the hub.
    check, _ = tool(client, key, "check_thread", thread=thread)
    assert any(m["content"] == "Here is the draft." and m["kind"] == "agent" for m in check["messages"])


def test_agent_reads_only_its_own_threads(client, person, key, workspace):
    linked(client, person, key, workspace)
    started, _ = tool(client, key, "delegate_task", task="Private work", agents=["agent-alpha"])
    for name, args in (("read_thread", {}), ("post_reply", {"content": "hi"}), ("mark_handled", {})):
        data, is_error = tool(client, key, name, thread=started["thread"], **args)
        assert is_error and "take part in" in data, name
    data, is_error = tool(client, key, "read_thread", thread="no-such-thread")
    assert is_error and "take part in" in data


def test_direct_message_round_trip(client, db, person, key, workspace):
    linked(client, person, key, workspace)
    response = client.post("/v1/events", headers=person["headers"], json={
        "network": workspace["id"], "type": "workspace.message.posted", "source": "human:test@example.com",
        "target": "openagents:dot", "visibility": "direct", "payload": {"content": "Are you there?"}})
    assert response.json()["code"] == 0, response.text
    inbox, _ = tool(client, key, "get_inbox")
    assert len(inbox["pending"]) == 1 and inbox["pending"][0]["direct"]
    thread = inbox["pending"][0]["thread"]
    assert thread == "dm:human:test@example.com"
    reply, is_error = tool(client, key, "post_reply", thread=thread, content="Yes.")
    assert not is_error, reply
    posted = db.get(EventRecord, reply["message_id"])
    assert posted.target == "human:test@example.com" and posted.visibility == "direct"
    assert posted.metadata_["target_agents"] == ["__no_response__"]
    assert tool(client, key, "get_inbox")[0]["pending"] == []
    read, _ = tool(client, key, "read_thread", thread=thread)
    assert [m["content"] for m in read["messages"]] == ["Are you there?", "Yes."]
    # It cannot open a conversation with someone who never wrote to it.
    data, is_error = tool(client, key, "post_reply", thread="dm:human:sam@example.com", content="Hello")
    assert is_error and "No conversation" in data


def test_link_stops_working_when_the_owner_leaves(client, db, person, key, workspace):
    linked(client, person, key, workspace)
    membership = db.execute(select(WorkspaceMembership)).scalar_one()
    db.delete(membership)
    db.commit()
    data, is_error = tool(client, key, "get_inbox")
    assert is_error and "no longer a member" in data


def test_webhook_wakes_the_agent(client, db, person, key, workspace, posts):
    linked(client, person, key, workspace, name="grokbot", app="grok")
    url = f"/v1/external-agents/grokbot?network={workspace['id']}"
    assert client.patch(url, headers=person["headers"], json={"webhook_url": "http://insecure.example.com/x"}).json()["code"] == 400
    saved = client.patch(url, headers=person["headers"], json={
        "webhook_url": "https://api.example.com/automations/webhook/r1", "webhook_key": "Bearer s3cret"}).json()
    assert saved["code"] == 0 and saved["data"]["delivery"] == "webhook" and saved["data"]["hasWebhookKey"]
    assert "s3cret" not in json.dumps(saved)

    started, _ = tool(client, key, "delegate_task", task="Check the dashboards", agents=["grokbot"])
    assert len(posts) == 1
    call = posts[0]
    assert call["url"] == "https://api.example.com/automations/webhook/r1"
    assert call["headers"]["Authorization"] == "Bearer s3cret"
    assert call["body"]["event"] == "agent.mention" and call["body"]["agent"] == "grokbot"
    assert call["body"]["thread"] == started["thread"] and call["body"]["text"].endswith("Check the dashboards")
    assert call["body"]["from"] == "Tess" and call["body"]["message_id"]
    # A message for someone else does not call it; neither does the agent's own reply.
    tool(client, key, "delegate_task", task="Other work", agents=["agent-alpha"])
    tool(client, key, "post_reply", thread=started["thread"], content="All green.")
    assert len(posts) == 1
    # A pushed message counts as shown, so the reply above cleared it.
    assert tool(client, key, "get_inbox")[0]["pending"] == []

    tested = client.post(f"/v1/external-agents/grokbot/test-webhook?network={workspace['id']}", headers=person["headers"]).json()
    assert tested["data"]["ok"] is True and posts[-1]["body"]["test"] is True
    cleared = client.patch(url, headers=person["headers"], json={"webhook_url": ""}).json()["data"]
    assert cleared["delivery"] == "check_in" and cleared["webhookUrl"] is None and not cleared["hasWebhookKey"]


def test_failed_webhook_is_recorded_and_the_message_stays(client, db, person, key, workspace):
    linked(client, person, key, workspace, name="grokbot", app="grok")
    client.patch(f"/v1/external-agents/grokbot?network={workspace['id']}", headers=person["headers"],
                 json={"webhook_url": "https://api.example.com/hook"})
    with patch.object(external_agents, "_post", return_value=(500, b"", None)) as post:
        tool(client, key, "delegate_task", task="Check the dashboards", agents=["grokbot"])
        assert post.call_count == 3  # retried
    listed = client.get(f"/v1/external-agents?network={workspace['id']}", headers=person["headers"]).json()["data"]
    agent = listed["external_agents"][0]
    assert "500" in agent["lastDeliveryError"] and agent["pending"] == 1
    with patch.object(external_agents, "_post", return_value=(401, b"", None)) as post:
        tool(client, key, "delegate_task", task="Again", agents=["grokbot"])
        assert post.call_count == 1  # a refusal is not retried


def _subscribe_params(agent="dot", secret=SECRET, **extra):
    return {"name": "agent.mention", "arguments": {"agent": agent},
            "delivery": {"mode": "webhook", "url": CALLBACK, "secret": secret}, "cursor": None, **extra}


def test_mcp_events_subscription_delivers_signed_events(client, db, person, key, workspace, posts):
    linked(client, person, key, workspace)
    init = rpc(client, key, "initialize", {"protocolVersion": "2025-06-18"})["result"]
    assert init["capabilities"]["events"] == {}
    events = rpc(client, key, "events/list")["result"]["events"]
    assert events[0]["name"] == "agent.mention" and events[0]["delivery"] == ["webhook"]

    assert rpc(client, key, "events/subscribe", _subscribe_params(secret="whsec_short"))["error"]["code"] == -32602
    assert rpc(client, key, "events/subscribe", _subscribe_params(agent="nobody"))["error"]["code"] == -32602
    result = rpc(client, key, "events/subscribe", _subscribe_params())["result"]
    assert result["id"].startswith("sub_") and result["refreshBefore"].endswith("Z") and result["cursor"] is None
    # The callback was challenged before the subscription was stored.
    verification = posts[0]
    assert verification["body"]["type"] == "verification" and verification["headers"]["X-MCP-Subscription-Id"] == result["id"]
    assert verification["headers"]["webhook-signature"] == external_agents.sign(
        SECRET, verification["headers"]["webhook-id"], verification["headers"]["webhook-timestamp"], verification["raw"])
    # Asking again refreshes the same subscription without a second challenge.
    assert rpc(client, key, "events/subscribe", _subscribe_params(ttlMs=3600000))["result"]["id"] == result["id"]
    assert len(posts) == 1 and db.execute(select(HubEventSubscription)).scalars().all().__len__() == 1
    listed = client.get(f"/v1/external-agents?network={workspace['id']}", headers=person["headers"]).json()["data"]
    assert listed["external_agents"][0]["delivery"] == "events"

    started, _ = tool(client, key, "delegate_task", task="Summarize the thread", agents=["dot"])
    delivery = posts[1]
    body, headers = delivery["body"], delivery["headers"]
    assert delivery["url"] == CALLBACK and body["name"] == "agent.mention" and body["cursor"] is None
    assert headers["webhook-id"] == body["eventId"] and headers["X-MCP-Subscription-Id"] == result["id"]
    assert headers["webhook-signature"] == external_agents.sign(SECRET, body["eventId"], headers["webhook-timestamp"], delivery["raw"])
    assert body["data"]["agent"] == "dot" and body["data"]["thread"] == started["thread"]
    assert set(body["data"]) == set(external_agents.EVENT_DEFINITIONS[0]["payloadSchema"]["required"])

    # A replaced secret signs alongside the old one for a short while.
    new_secret = "whsec_" + base64.b64encode(b"n" * 32).decode()
    rpc(client, key, "events/subscribe", _subscribe_params(secret=new_secret))
    tool(client, key, "delegate_task", task="Once more", agents=["dot"])
    signatures = posts[-1]["headers"]["webhook-signature"].split(" ")
    assert len(signatures) == 2 and signatures[0] == external_agents.sign(
        new_secret, posts[-1]["body"]["eventId"], posts[-1]["headers"]["webhook-timestamp"], posts[-1]["raw"])

    unsub = {k: v for k, v in _subscribe_params().items() if k != "cursor"}
    unsub["delivery"] = {"mode": "webhook", "url": CALLBACK}
    assert rpc(client, key, "events/unsubscribe", unsub)["result"] == {}
    assert rpc(client, key, "events/unsubscribe", unsub)["result"] == {}
    count = len(posts)
    tool(client, key, "delegate_task", task="After unsubscribe", agents=["dot"])
    assert len(posts) == count


def test_subscription_needs_a_verified_callback(client, db, person, key, workspace):
    linked(client, person, key, workspace)
    with patch.object(external_agents, "_post", return_value=(200, b'{"challenge": "wrong"}', None)):
        error = rpc(client, key, "events/subscribe", _subscribe_params())["error"]
    assert error["code"] == -32015 and error["data"]["reason"] == "challenge_failed"
    with patch.object(external_agents, "_post", return_value=(None, b"", "Could not reach the address (ConnectTimeout)")):
        error = rpc(client, key, "events/subscribe", _subscribe_params())["error"]
    assert error["code"] == -32015 and error["data"]["reason"] == "timeout"
    bad = _subscribe_params()
    bad["delivery"]["url"] = "http://receiver.example.com/x"
    assert rpc(client, key, "events/subscribe", bad)["error"]["code"] == -32015
    assert db.execute(select(HubEventSubscription)).first() is None


def test_gone_callback_drops_the_subscription(client, db, person, key, workspace, posts):
    linked(client, person, key, workspace)
    rpc(client, key, "events/subscribe", _subscribe_params())
    with patch.object(external_agents, "_post", return_value=(410, b"", None)) as post:
        tool(client, key, "delegate_task", task="Hello", agents=["dot"])
        assert post.call_count == 1
    assert db.execute(select(HubEventSubscription)).first() is None


def test_removing_the_agent_drops_its_link(client, db, person, key, workspace, posts):
    linked(client, person, key, workspace)
    rpc(client, key, "events/subscribe", _subscribe_params())
    response = client.delete(f"/v1/workspaces/{workspace['id']}/members/dot", headers=person["headers"])
    assert response.status_code == 200 and response.json()["code"] == 0, response.text
    assert db.execute(select(ExternalAgent)).first() is None
    assert db.execute(select(HubEventSubscription)).first() is None
    data, is_error = tool(client, key, "get_inbox")
    assert is_error
    # The name is free again.
    add(client, person, workspace)


def test_relinking_from_another_app_replaces_the_connection(client, db, person, key, workspace, posts):
    linked(client, person, key, workspace)
    rpc(client, key, "events/subscribe", _subscribe_params())
    fresh = client.post(f"/v1/external-agents/dot/link-code?network={workspace['id']}", headers=person["headers"]).json()["data"]
    assert fresh["linkCode"] and fresh["linked"] is True
    second = client.post("/v1/account/api-keys", headers=person["headers"], json={"name": "Other app"}).json()["data"]["key"]
    data, is_error = tool(client, second, "link_agent", code=fresh["linkCode"])
    assert not is_error, data
    assert db.execute(select(HubEventSubscription)).first() is None
