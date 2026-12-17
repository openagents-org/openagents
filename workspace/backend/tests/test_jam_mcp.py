"""The OpenAgents Jam MCP server (/jam/mcp): drafts stay private until the person
creates the jam on the review page; tools act only as the signed-in person."""
import json

import pytest

from app.config import config
from app.firebase_auth import mint_workspace_session
from app.models import JamSetupDraft, User
from tests.test_visibility import no_push  # noqa: F401


@pytest.fixture(autouse=True)
def session_secret(monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_SESSION_SECRET", "test-session-secret-at-least-32-bytes")


def _person(client, db, email, name):
    db.add(User(email=email, display_name=name))
    db.commit()
    token, _ = mint_workspace_session({"email": email, "display_name": name})
    session = {"Authorization": f"Bearer {token}"}
    key = client.post("/v1/account/api-keys", headers=session, json={"name": "ChatGPT"}).json()["data"]["key"]
    return {"session": session, "mcp": {"Authorization": f"Bearer {key}"}, "email": email}


@pytest.fixture
def alex(client, db):
    return _person(client, db, "alex@acme.test", "Alex")


@pytest.fixture
def maya(client, db):
    return _person(client, db, "maya@acme.test", "Maya")


def rpc(client, who, method, params=None, msg_id=1):
    r = client.post("/jam/mcp", headers=who["mcp"], json={"jsonrpc": "2.0", "id": msg_id, "method": method,
                                                          "params": params or {}})
    assert r.status_code == 200, r.text
    return r.json()


def tool(client, who, name, **args):
    result = rpc(client, who, "tools/call", {"name": name, "arguments": args})["result"]
    return result.get("structuredContent"), result["isError"], result["content"][0]["text"]


DRAFT = dict(title="PR reviewer", intro="Mention @pr-reviewer with a PR.", agent_name="pr-reviewer",
             agent_type="claude", excerpts=[{"author": "owner", "text": "Review PR #18."},
                                            {"author": "agent", "text": "Focus is lost after saving."}],
             files=["review.md", "notes.md"])
SELECT = dict(title="PR reviewer", excerpts=[0, 1], files=[0], guest_agent_access="approval", access="link",
              guests_can_post=True, guests_can_bring_agents=True)


def _create(client, who, draft_id):
    r = client.post("/v1/jam/setup/confirm", json=SELECT, headers={"X-Jam-Draft": draft_id, **who["session"]})
    assert r.status_code == 200, r.text
    return r.json()["data"]


def test_needs_a_sign_in_and_advertises_its_oauth_resource(client):
    r = client.post("/jam/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize"})
    assert r.status_code == 401
    assert "/.well-known/oauth-protected-resource" in r.headers["www-authenticate"]
    meta = client.get("/.well-known/oauth-protected-resource/jam/mcp").json()
    assert meta["resource"].endswith("/mcp") and meta["authorization_servers"]


def test_the_jam_host_serves_the_mcp_server_and_its_discovery(client, alex, monkeypatch):
    monkeypatch.setattr(config, "JAM_HOST", "jam.test")
    host = {"Host": "jam.test"}
    meta = client.get("/.well-known/oauth-protected-resource/mcp", headers=host).json()
    assert meta["resource"] == "https://jam.test/mcp"
    assert client.get("/.well-known/oauth-protected-resource", headers=host).json() == meta
    assert client.get("/.well-known/oauth-authorization-server", headers=host).json()["token_endpoint"].endswith("/oauth/token")
    r = client.post("/mcp", headers={**host, **alex["mcp"]}, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert r.status_code == 200 and r.json()["result"]["tools"]
    unauth = client.post("/mcp", headers=host, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert unauth.status_code == 401 and "https://jam.test/.well-known/oauth-protected-resource/mcp" in unauth.headers["www-authenticate"]


def test_tools_never_include_publishing(client, alex):
    init = rpc(client, alex, "initialize", {"protocolVersion": "2025-06-18"})["result"]
    assert init["serverInfo"]["name"] == "openagents-jam"
    names = {t["name"] for t in rpc(client, alex, "tools/list")["result"]["tools"]}
    assert names == {"prepare_jam", "get_jam_setup_status", "add_jam_file", "list_jams", "get_jam",
                     "read_jam_messages", "post_jam_message", "get_jam_message"}


def test_discovery_limits_drafts_to_selected_notes_and_describes_uploads(client, alex):
    tools = {t["name"]: t for t in rpc(client, alex, "tools/list")["result"]["tools"]}
    schema = tools["prepare_jam"]["inputSchema"]
    assert "excerpts" not in schema["properties"]
    assert "topics" in schema["required"]
    assert schema["properties"]["topics"]["minItems"] == 1
    assert tools["add_jam_file"]["annotations"]["openWorldHint"] is True


def test_prepare_makes_a_private_draft_and_reveals_no_secret(client, db, alex):
    data, err, text = tool(client, alex, "prepare_jam", **DRAFT, retry_key="k1")
    assert not err, text
    assert data["status"] == "draft" and data["review_url"].endswith("#draft:" + data["draft_id"])
    row = db.query(JamSetupDraft).one()
    assert row.published_workspace is None, "nothing is shared yet"
    for secret in (row.draft["idempotency_key"], row.key_hash):
        assert secret not in text
    # A retry with the same key is the same draft.
    again, _, _ = tool(client, alex, "prepare_jam", **DRAFT, retry_key="k1")
    assert again["draft_id"] == data["draft_id"] and again["existing_draft"] is True
    assert db.query(JamSetupDraft).count() == 1
    status, _, _ = tool(client, alex, "get_jam_setup_status", draft_id=data["draft_id"])
    assert status["status"] == "draft"


def test_the_review_page_opens_only_for_the_account_that_asked(client, alex, maya):
    draft_id = tool(client, alex, "prepare_jam", **DRAFT)[0]["draft_id"]
    assert client.get("/v1/jam/setup", headers={"X-Jam-Draft": draft_id}).status_code == 401
    assert client.get("/v1/jam/setup", headers={"X-Jam-Draft": draft_id, **maya["session"]}).status_code == 404
    mine = client.get("/v1/jam/setup", headers={"X-Jam-Draft": draft_id, **alex["session"]})
    assert mine.status_code == 200 and mine.json()["data"]["status"] == "draft"
    assert "_mcp" not in mine.json()["data"]["draft"]
    # Someone else can't create it, nor read its status through the tools.
    r = client.post("/v1/jam/setup/confirm", json=SELECT, headers={"X-Jam-Draft": draft_id, **maya["session"]})
    assert r.status_code == 404
    assert tool(client, maya, "get_jam_setup_status", draft_id=draft_id)[0]["status"] == "expired_or_unknown"


def test_after_create_jam_the_owner_shares_reads_posts_and_adds_files(client, db, alex, no_push):
    draft_id = tool(client, alex, "prepare_jam", **DRAFT)[0]["draft_id"]
    _create(client, alex, draft_id)
    status, err, text = tool(client, alex, "get_jam_setup_status", draft_id=draft_id)
    assert not err and status["status"] == "published", text
    jam = status["jam"]
    assert jam["guest_url"] and jam["role"] == "owner" and jam["manage_url"].endswith("/jam/own/" + jam["manage_url"].rsplit("/", 1)[1])
    assert status["agent_online"] is False and "No agent is connected" in status["next"]
    assert status["selected_files"] == ["review.md"]
    assert "token" not in json.dumps(status).lower().replace("jam_id", ""), "no workspace or owner token"
    assert "?token=" not in text

    listed = tool(client, alex, "list_jams")[0]
    assert [j["jam_id"] for j in listed["owned"]] == [jam["jam_id"]] and listed["joined"] == []

    posted, err, text = tool(client, alex, "post_jam_message", jam_id=jam["jam_id"], content="Hello team", idempotency_key="p1")
    assert not err and posted["as"] == "owner" and posted["asked_agents"] == [], text
    again, _, _ = tool(client, alex, "post_jam_message", jam_id=jam["jam_id"], content="Hello team", idempotency_key="p1")
    messages = tool(client, alex, "read_jam_messages", jam_id=jam["jam_id"])[0]["messages"]
    assert [m["text"] for m in messages].count("Hello team") == 1, "a retry posts once"
    asked = tool(client, alex, "post_jam_message", jam_id=jam["jam_id"], content="@pr-reviewer review #19")[0]
    assert asked["asked_agents"] == [{"name": "pr-reviewer", "online": False}]

    bad, err, text = tool(client, alex, "add_jam_file", jam_id=jam["jam_id"], filename="notes.md", content="x")
    assert err and "selected" in text, "only files picked on the review page"
    ok, err, text = tool(client, alex, "add_jam_file", jam_id=jam["jam_id"], filename="review.md", content="# Review\n")
    assert not err and ok["stored"], text
    retry, _, _ = tool(client, alex, "add_jam_file", jam_id=jam["jam_id"], filename="review.md", content="# Review\n")
    assert retry.get("already") is True
    assert tool(client, alex, "add_jam_file", jam_id=jam["jam_id"], filename="../etc/passwd", content="x")[1]


def test_a_participant_posts_as_their_account_and_can_find_the_jam_again(client, db, alex, maya, no_push):
    draft_id = tool(client, alex, "prepare_jam", **DRAFT)[0]["draft_id"]
    _create(client, alex, draft_id)
    jam_id = tool(client, alex, "get_jam_setup_status", draft_id=draft_id)[0]["jam"]["jam_id"]
    # Owner-only things stay owner-only.
    assert tool(client, maya, "add_jam_file", jam_id=jam_id, filename="review.md", content="x")[1]
    assert "manage_url" not in tool(client, maya, "get_jam", jam_id=jam_id)[0]
    posted, err, text = tool(client, maya, "post_jam_message", jam_id=jam_id, content="Thanks!")
    assert not err and posted["as"] == "participant", text
    msgs = tool(client, maya, "read_jam_messages", jam_id=jam_id)[0]["messages"]
    assert msgs[-1]["text"] == "Thanks!" and "Maya" in msgs[-1]["from"]
    joined = tool(client, maya, "list_jams")[0]["joined"]
    assert [j["jam_id"] for j in joined] == [jam_id]
    # A jam's workspace slug only works for its owner.
    slug = tool(client, alex, "list_jams")[0]["owned"][0]["manage_url"].rsplit("/", 1)[1]
    assert tool(client, maya, "read_jam_messages", jam_id=slug)[1]


def test_invite_only_jams_stay_closed_to_others(client, alex, maya, no_push):
    draft_id = tool(client, alex, "prepare_jam", **{**DRAFT, "access": "invited", "invited_emails": ["sam@acme.test"]})[0]["draft_id"]
    r = client.post("/v1/jam/setup/confirm", json={**SELECT, "access": "invited", "invited_emails": ["sam@acme.test"]},
                    headers={"X-Jam-Draft": draft_id, **alex["session"]})
    assert r.status_code == 200, r.text
    jam_id = tool(client, alex, "get_jam_setup_status", draft_id=draft_id)[0]["jam"]["jam_id"]
    for name, args in (("read_jam_messages", {}), ("post_jam_message", {"content": "hi"}), ("get_jam", {})):
        assert tool(client, maya, name, jam_id=jam_id, **args)[1], name


def test_draft_limits_are_enforced(client, alex):
    too_many = [{"author": "owner", "text": "x"}] * 41
    assert tool(client, alex, "prepare_jam", **{**DRAFT, "excerpts": too_many})[1]
    assert not tool(client, alex, "prepare_jam", **{**DRAFT, "excerpts": too_many[:40]})[1]
    assert tool(client, alex, "prepare_jam", **{**DRAFT, "files": ["a/b.md"]})[1]
    assert tool(client, alex, "prepare_jam", **{**DRAFT, "files": ["a.md", "a.md"]})[1]
    assert tool(client, alex, "prepare_jam", **{**DRAFT, "files": [f"f{i}.md" for i in range(41)]})[1]
    long = [{"author": "owner", "text": "x" * 8001}]
    assert tool(client, alex, "prepare_jam", **{**DRAFT, "excerpts": long})[1]
    assert tool(client, alex, "prepare_jam", **{**DRAFT, "agent_name": "bad name!"})[1]
    assert tool(client, alex, "prepare_jam", **{**DRAFT, "access": "signed_in"})[1]


def test_open_drafts_are_capped_per_account(client, alex, monkeypatch):
    from app.services import jam_mcp
    monkeypatch.setattr(jam_mcp, "MAX_OPEN_DRAFTS", 2)
    assert not tool(client, alex, "prepare_jam", **DRAFT)[1]
    assert not tool(client, alex, "prepare_jam", **DRAFT)[1]
    data, err, text = tool(client, alex, "prepare_jam", **DRAFT)
    assert err and "waiting for review" in text


# ── Review of 2026-12-03 (PR #1336): regressions ───────────────────────────

def _published_jam(client, alex):
    draft_id = tool(client, alex, "prepare_jam", **DRAFT)[0]["draft_id"]
    _create(client, alex, draft_id)
    return tool(client, alex, "get_jam_setup_status", draft_id=draft_id)[0]["jam"]["jam_id"]


def test_posting_without_a_key_is_not_advertised_as_idempotent(client, alex):
    tools = {t["name"]: t for t in rpc(client, alex, "tools/list")["result"]["tools"]}
    for name in ("post_jam_message", "prepare_jam"):
        t = tools[name]
        key = "idempotency_key" if name == "post_jam_message" else "retry_key"
        assert t["annotations"]["idempotentHint"] is False or key in t["inputSchema"]["required"], name


def test_a_retry_that_loses_the_race_gets_the_stored_draft(client, db, alex, monkeypatch):
    """Two requests with one retry_key at once: the second misses the lookup (the first hasn't
    committed yet), then its insert hits the same key and returns the stored draft."""
    first = tool(client, alex, "prepare_jam", **DRAFT, retry_key="race")[0]
    import app.routers.jam_setup as setup
    real = setup.mcp_drafts
    monkeypatch.setattr(setup, "mcp_drafts", lambda db, uid, lock=False: [])
    second, err, text = tool(client, alex, "prepare_jam", **DRAFT, retry_key="race")
    monkeypatch.setattr(setup, "mcp_drafts", real)
    assert not err, text
    assert second["draft_id"] == first["draft_id"] and db.query(JamSetupDraft).count() == 1
    other = tool(client, alex, "prepare_jam", **DRAFT, retry_key="race-2")[0]
    assert other["draft_id"] != first["draft_id"]


def test_reader_can_page_through_the_whole_history_once(client, alex, no_push):
    jam_id = _published_jam(client, alex)
    for i in range(5):
        assert not tool(client, alex, "post_jam_message", jam_id=jam_id, content=f"m{i}")[1]
    page = tool(client, alex, "read_jam_messages", jam_id=jam_id, limit=2)[0]
    seen = [m["text"] for m in page["messages"]]
    while page.get("older_cursor"):
        page = tool(client, alex, "read_jam_messages", jam_id=jam_id, limit=2, before=page["older_cursor"])[0]
        seen = [m["text"] for m in page["messages"]] + seen
    posted = [t for t in seen if t.startswith("m")]
    assert posted == ["m0", "m1", "m2", "m3", "m4"] and len(seen) == len(set(seen)) + 0
    # Polling for newer ones from the newest id returns nothing new, and then the next one.
    newest = tool(client, alex, "read_jam_messages", jam_id=jam_id)[0]["newer_cursor"]
    assert tool(client, alex, "read_jam_messages", jam_id=jam_id, after=newest)[0]["messages"] == []
    tool(client, alex, "post_jam_message", jam_id=jam_id, content="m5")
    assert [m["text"] for m in tool(client, alex, "read_jam_messages", jam_id=jam_id, after=newest)[0]["messages"]] == ["m5"]


def test_reader_can_recover_a_full_long_message(client, alex, no_push):
    jam_id = _published_jam(client, alex)
    body = "x" * 7990 + "END-MARKER"
    tool(client, alex, "post_jam_message", jam_id=jam_id, content=body)
    last = tool(client, alex, "read_jam_messages", jam_id=jam_id)[0]["messages"][-1]
    if last.get("truncated"):
        full, offset = "", 0
        while offset is not None:
            chunk = tool(client, alex, "get_jam_message", jam_id=jam_id, message_id=last["id"], offset=offset)[0]
            full += chunk["text"]
            offset = chunk.get("next_offset")
        assert full == body
    else:
        assert last["text"] == body


def test_a_128_character_key_works_for_a_participant(client, alex, maya, no_push):
    jam_id = _published_jam(client, alex)
    key = "k" * 128
    first, err, text = tool(client, maya, "post_jam_message", jam_id=jam_id, content="hi", idempotency_key=key)
    assert not err, text
    again = tool(client, maya, "post_jam_message", jam_id=jam_id, content="hi", idempotency_key=key)[0]
    assert again["message_id"] == first["message_id"]
    other = tool(client, maya, "post_jam_message", jam_id=jam_id, content="hi", idempotency_key="k" * 127 + "j")[0]
    assert other["message_id"] != first["message_id"], "distinct keys never collapse into one"


def test_prepare_takes_topic_summaries_and_the_jam_opens_with_them(client, db, alex):
    topics = [{"title": "Keyboard review of PR 18", "summary": "Reviewed PR #18. **One issue:** focus is lost after saving.", "files": ["review.md"]},
              {"title": "Test plan", "summary": "Agreed to add a Playwright test for the settings dialog."}]
    draft = {k: v for k, v in DRAFT.items() if k != "excerpts"}
    # Something to share is required: topics, or the older excerpts.
    assert tool(client, alex, "prepare_jam", **draft)[1]
    data, err, text = tool(client, alex, "prepare_jam", **draft, topics=topics)
    assert not err, text
    mine = client.get("/v1/jam/setup", headers={"X-Jam-Draft": data["draft_id"], **alex["session"]}).json()["data"]["draft"]
    assert [t["title"] for t in mine["topics"]] == ["Keyboard review of PR 18", "Test plan"] and mine["excerpts"] == []
    # The person keeps the first topic only; the jam opens with its summary and no raw messages.
    r = client.post("/v1/jam/setup/confirm", json={**SELECT, "excerpts": [], "topics": [{"index": 0}]},
                    headers={"X-Jam-Draft": data["draft_id"], **alex["session"]})
    assert r.status_code == 200 and r.json()["code"] == 0, r.text
    token = r.json()["data"]["jam"]["guestUrl"].rsplit("/", 1)[1]
    seeds = [m for m in client.get(f"/v1/guest-links/public/{token}/messages").json()["data"]["messages"] if (m["metadata"] or {}).get("share_seed_kind") == "topic"]
    assert [m["payload"]["content"].splitlines()[0] for m in seeds] == ["## Keyboard review of PR 18"]
