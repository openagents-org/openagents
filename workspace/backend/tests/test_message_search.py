"""Thread-list message search: GET /v1/events/search.

The search scans newest-first in bounded windows and pages by cursor, so a
large workspace never runs one unbounded statement (it used to hit the 30 s
statement timeout and the thread list showed "no matching threads").
"""
import uuid

import pytest
from sqlalchemy.exc import OperationalError

from app.models import Channel, EventRecord
from app.services import message_search


def _tok(ws):
    return {"X-Workspace-Token": ws["token"]}


@pytest.fixture
def add(db, workspace):
    clock = {"ts": 1_700_000_000_000}

    def _add(content, *, thread="t1", message_type="chat", type="workspace.message.posted",
             source="human:user", target=None, visibility="channel"):
        clock["ts"] += 1000
        row = EventRecord(id=str(uuid.uuid4()), network_id=workspace["id"], type=type, source=source,
                          target=target or f"channel/{thread}", visibility=visibility,
                          payload={"content": content, "message_type": message_type},
                          metadata_={}, timestamp=clock["ts"])
        db.add(row)
        db.commit()
        return row
    return _add


def _search(client, ws, q, **params):
    r = client.get("/v1/events/search", params={"network": ws["id"], "q": q, **params}, headers=_tok(ws))
    assert r.status_code == 200, r.text
    return r.json()["data"]


def test_newest_hit_per_thread_newest_first(client, workspace, add):
    add("launch plan draft", thread="a")
    add("unrelated", thread="b")
    add("LAUNCH moved to friday", thread="b")
    newest = add("launch checklist", thread="a")
    data = _search(client, workspace, "launch")
    assert [(h["thread"], h["snippet"]) for h in data["hits"]] == [
        ("a", "launch checklist"), ("b", "LAUNCH moved to friday")]
    assert data["hits"][0]["id"] == newest.id
    assert data["has_more"] is False and data["next_cursor"] is None and data["timed_out"] is False


def test_skips_what_the_chat_view_hides(client, workspace, add):
    for hidden in ("thinking", "status", "todos"):
        add(f"launch {hidden}", thread=hidden, message_type=hidden)
    add("launch tool output", thread="tool", type="workspace.tool_result")
    add("launch notice", thread="notice", message_type="notice")
    assert [h["thread"] for h in _search(client, workspace, "launch")["hits"]] == ["notice"]


def test_matches_message_text_not_payload_keys(client, workspace, add):
    add("hello there")
    assert _search(client, workspace, "content")["hits"] == []
    assert _search(client, workspace, "message_type")["hits"] == []


def test_like_wildcards_are_literal(client, workspace, add):
    add("growth 100% done", thread="pct")
    add("growth 1000 done", thread="plain")
    add("snake_case name", thread="under")
    add("snakeXcase name", thread="x")
    assert [h["thread"] for h in _search(client, workspace, "100%")["hits"]] == ["pct"]
    assert [h["thread"] for h in _search(client, workspace, "snake_case")["hits"]] == ["under"]


def test_chinese_text(client, workspace, add):
    add("我们聊一下外贸 B2B 轻创业的方向", thread="cn")
    hits = _search(client, workspace, "外贸 B2B 轻创业")["hits"]
    assert [h["thread"] for h in hits] == ["cn"]


def test_pages_back_through_windows(client, workspace, add, monkeypatch):
    monkeypatch.setattr(message_search, "WINDOW_ROWS", 3)
    monkeypatch.setattr(message_search, "TIME_BUDGET_SECONDS", 0)  # one window per request
    monkeypatch.setattr(message_search, "TIME_BUDGET_WITH_HITS_SECONDS", 0)
    add("needle old", thread="old")
    for i in range(4):
        add(f"filler {i}", thread="noise")
    add("needle new", thread="new")
    first = _search(client, workspace, "needle")
    assert [h["thread"] for h in first["hits"]] == ["new"]
    assert first["has_more"] and first["scanned_until"]
    seen, cursor, pages = ["new"], first["next_cursor"], 0
    while cursor:
        page = _search(client, workspace, "needle", cursor=cursor)
        seen += [h["thread"] for h in page["hits"]]
        cursor = page["next_cursor"] if page["has_more"] else None
        pages += 1
    assert seen == ["new", "old"] and pages == 2


def test_budget_lets_one_request_cover_several_windows(client, workspace, add, monkeypatch):
    monkeypatch.setattr(message_search, "WINDOW_ROWS", 2)
    add("needle old", thread="old")
    for i in range(5):
        add(f"filler {i}", thread="noise")
    data = _search(client, workspace, "needle")
    assert [h["thread"] for h in data["hits"]] == ["old"] and data["has_more"] is False


def test_a_hit_is_returned_without_waiting_to_fill_the_page(client, workspace, add, monkeypatch):
    monkeypatch.setattr(message_search, "WINDOW_ROWS", 2)
    monkeypatch.setattr(message_search, "TIME_BUDGET_SECONDS", 60)
    monkeypatch.setattr(message_search, "TIME_BUDGET_WITH_HITS_SECONDS", 0)
    add("needle old", thread="old")
    for i in range(3):
        add(f"filler {i}", thread="noise")
    add("needle new", thread="new")
    # Nothing in the first windows: keeps reading. A hit: returns right away.
    assert [h["thread"] for h in _search(client, workspace, "old")["hits"]] == ["old"]
    data = _search(client, workspace, "needle")
    assert [h["thread"] for h in data["hits"]] == ["new"] and data["has_more"] is True


def test_full_page_continues_before_the_next_thread(client, workspace, add):
    for name in ("t1", "t2", "t3", "t4"):
        add(f"needle in {name}", thread=name)
        add(f"needle again in {name}", thread=name)
    first = _search(client, workspace, "needle", limit=2)
    assert [h["thread"] for h in first["hits"]] == ["t4", "t3"] and first["has_more"]
    rest = _search(client, workspace, "needle", limit=2, cursor=first["next_cursor"])
    assert [h["thread"] for h in rest["hits"]] == ["t2", "t1"]


def test_snippet_centres_the_match(client, workspace, add):
    add("intro " * 40 + "the launch window\nopens at noon " + "tail " * 40, thread="long")
    snippet = _search(client, workspace, "launch")["hits"][0]["snippet"]
    assert snippet.startswith("…") and snippet.endswith("…")
    assert "the launch window opens" in snippet and snippet.index("launch") <= 30


def test_rejects_bad_input(client, workspace):
    base = f"/v1/events/search?network={workspace['id']}"
    assert client.get(base + "&q=%20%20", headers=_tok(workspace)).status_code == 400
    assert client.get(base + "&q=x&cursor=nope", headers=_tok(workspace)).status_code == 400
    assert client.get(base + "&q=x", headers={"X-Workspace-Token": "wrong"}).status_code == 401


def test_a_canceled_window_returns_what_was_found(client, workspace, add, monkeypatch):
    monkeypatch.setattr(message_search, "WINDOW_ROWS", 2)
    add("needle old", thread="old")
    add("filler", thread="noise")
    add("needle new", thread="new")
    real = message_search._window_matches
    calls = {"n": 0}

    class Canceled(Exception):
        pgcode = "57014"

    def slow_second_window(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 2:
            raise OperationalError("SELECT", {}, Canceled())
        return real(*args, **kwargs)
    monkeypatch.setattr(message_search, "_window_matches", slow_second_window)
    data = _search(client, workspace, "needle")
    assert [h["thread"] for h in data["hits"]] == ["new"]
    assert data["timed_out"] is True and data["has_more"] is True and data["next_cursor"]
    monkeypatch.setattr(message_search, "_window_matches", real)
    rest = _search(client, workspace, "needle", cursor=data["next_cursor"])
    assert [h["thread"] for h in rest["hits"]] == ["old"]


def test_other_database_errors_still_propagate(client, workspace, add, monkeypatch):
    add("needle")

    def broken(*args, **kwargs):
        raise OperationalError("SELECT", {}, Exception("connection lost"))
    monkeypatch.setattr(message_search, "_window_matches", broken)
    r = client.get(f"/v1/events/search?network={workspace['id']}&q=needle", headers=_tok(workspace))
    assert r.status_code == 503


def test_make_snippet_without_match_keeps_the_start():
    assert message_search.make_snippet("a\n b   c", "zzz") == "a b c"
    assert message_search.make_snippet(None, "x") == ""


def test_deleted_threads_take_no_page_slot(client, db, workspace, add):
    add("needle kept", thread="kept")
    add("needle archived", thread="archived")
    add("needle gone", thread="gone")
    add("needle dm", target="openagents:bot", source="human:user", visibility="direct")
    for name, status in (("kept", "active"), ("archived", "archived"), ("gone", "deleted")):
        db.add(Channel(workspace_id=workspace["id"], name=name, status=status))
    db.commit()
    # With room for two threads the deleted one, though newest of the three
    # channels, neither appears nor pushes a listed thread to the next page.
    first = _search(client, workspace, "needle", limit=2)
    assert [h["thread"] for h in first["hits"]] == ["dm:human:user,openagents:bot", "archived"]
    rest = _search(client, workspace, "needle", limit=2, cursor=first["next_cursor"])
    assert [h["thread"] for h in rest["hits"]] == ["kept"]


def test_a_deleted_thread_in_another_workspace_does_not_hide_a_same_named_one(client, db, workspace, add):
    from app.models import Workspace
    other = Workspace(slug=f"other-{uuid.uuid4().hex[:8]}", name="Other", password_hash="x")
    db.add(other)
    db.flush()
    db.add(Channel(workspace_id=other.id, name="shared-name", status="deleted"))
    db.commit()
    add("needle here", thread="shared-name")
    assert [h["thread"] for h in _search(client, workspace, "needle")["hits"]] == ["shared-name"]


# GET /v1/events?search= — the older substring search over the whole payload.

def _events(client, ws, **params):
    return client.get("/v1/events", params={"network": ws["id"], **params}, headers=_tok(ws))


def test_events_search_needs_a_thread(client, workspace, add):
    add("launch plan", thread="a")
    for params in ({}, {"type": "workspace.message"}, {"member": "bot"}):
        r = _events(client, workspace, search="launch", **params)
        assert r.status_code == 400, r.text
        assert "/v1/events/search" in r.json()["message"]
    # Without `search` the same reads are served as before.
    assert _events(client, workspace, type="workspace.message").status_code == 200


def test_events_search_inside_a_thread_still_works(client, workspace, add):
    add("launch plan", thread="a")
    add("lunch plan", thread="a")
    add("launch elsewhere", thread="b")
    add("launch dm", target="openagents:bot", source="human:user", visibility="direct")

    def found(**params):
        r = _events(client, workspace, search="LAUNCH", **params)
        assert r.status_code == 200, r.text
        return [e["payload"]["content"] for e in r.json()["data"]["events"]]

    assert found(channel="a", type="workspace.message") == ["launch plan"]
    assert found(target="channel/b") == ["launch elsewhere"]
    assert found(conversation="human:user,openagents:bot") == ["launch dm"]
