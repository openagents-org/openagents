"""Token usage: a reply's reported tokens are kept and summed for the usage page."""
from datetime import datetime, timedelta, timezone

from app.models import Channel, EventRecord, TokenUsage, WorkspaceMember
from app.services.token_usage import clean_usage
from sqlalchemy import select
from tests.test_briefs import _bearer, _tok, no_push, people  # noqa: F401

USAGE = {"input_tokens": 10, "output_tokens": 5, "cache_read_tokens": 100, "cache_write_tokens": 20,
         "total_tokens": 135, "cost_usd": 0.0123}


def _record(db, ws, source, *, target=None, metadata=None, message_type=None, event_id=None):
    """What the posted-message handler does with a message's usage."""
    from app.services.token_usage import record_reply_usage
    from openagents.core.onm_events import Event
    payload = {"content": "text"}
    if message_type:
        payload["message_type"] = message_type
    kwargs = {"id": event_id} if event_id else {}
    event = Event(type="workspace.message.posted", source=source, target=target or "channel/a",
                  payload=payload, metadata=metadata or {}, network=ws["id"], **kwargs)
    record_reply_usage(db, ws["id"], event)
    return event


def _row(db, ws, i, *, agent="agent-alpha", channel="a", email="mia@acme.test", total=100, days_ago=0, cost=None):
    when = datetime.now(timezone.utc) - timedelta(days=days_ago)
    db.add(TokenUsage(id=f"u-{i}", workspace_id=ws["id"], agent_name=agent, channel=channel,
                      requester_email=email, model="m-1", day=when.strftime("%Y-%m-%d"),
                      input_tokens=total, output_tokens=0, cache_read_tokens=0, cache_write_tokens=0,
                      total_tokens=total, cost_usd=cost, created_at=when))


def _usage(client, ws, who=None, **params):
    headers = _bearer(who, ws) if who else _tok(ws)
    r = client.get("/v1/usage", headers=headers, params={"network": ws["id"], **params})
    assert r.status_code == 200, r.text
    return r.json()


def test_clean_usage_recomputes_the_total_and_drops_junk():
    assert clean_usage({"input_tokens": 3, "output_tokens": 4, "total_tokens": 999, "cost_usd": -1, "x": 1}) == {
        "input_tokens": 3, "output_tokens": 4, "cache_read_tokens": 0, "cache_write_tokens": 0, "total_tokens": 7}
    assert clean_usage({"input_tokens": "many", "output_tokens": -5, "cache_read_tokens": True}) is None
    assert clean_usage("12") is None


def test_a_reply_with_usage_is_recorded_once(workspace, db):
    metadata = {"usage": dict(USAGE, total_tokens=1), "model": "claude-opus-5-5", "requester_email": "mia@acme.test"}
    event = _record(db, workspace, "openagents:agent-alpha", metadata=metadata)
    _record(db, workspace, "openagents:agent-alpha", metadata=dict(metadata), event_id=event.id)   # a retried post
    rows = db.execute(select(TokenUsage)).scalars().all()
    assert len(rows) == 1
    row = rows[0]
    assert (row.id, row.agent_name, row.channel, row.model) == (event.id, "agent-alpha", "a", "claude-opus-5-5")
    assert row.requester_email == "mia@acme.test"
    assert (row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens) == (10, 5, 100, 20)
    assert row.total_tokens == 135 and row.cost_usd == 0.0123
    # The message keeps the cleaned value, which is what the thread shows.
    assert event.metadata["usage"] == USAGE


def test_only_an_agents_final_reply_may_carry_usage(workspace, db):
    for event in (
        _record(db, workspace, "human:test@example.com", metadata={"usage": USAGE}),
        _record(db, workspace, "openagents:agent-alpha", metadata={"usage": USAGE}, message_type="status"),
        _record(db, workspace, "openagents:agent-alpha", metadata={"usage": USAGE}, target="human:mia@acme.test"),
        _record(db, workspace, "openagents:agent-alpha", metadata={"usage": {"input_tokens": 0}}),
    ):
        assert "usage" not in event.metadata
    assert db.execute(select(TokenUsage)).scalars().all() == []


def test_the_message_handler_records_usage(client, workspace, db):
    # A person's message goes through the whole handler; its usage is removed.
    r = client.post("/v1/events", headers=_tok(workspace), json={
        "type": "workspace.message.posted", "source": "human:test@example.com",
        "target": f"channel/{workspace['channel']['name']}", "network": workspace["id"],
        "payload": {"content": "hello"}, "metadata": {"usage": USAGE},
    })
    assert r.status_code == 200, r.text
    stored = db.execute(select(EventRecord).where(EventRecord.type == "workspace.message.posted")).scalars().all()
    assert stored and all("usage" not in (e.metadata_ or {}) for e in stored)


def test_an_admin_sees_the_workspace_by_agent_thread_and_person(client, workspace, db, people):
    db.add(Channel(workspace_id=workspace["id"], name="a", title="Launch plan"))
    _row(db, workspace, 1, agent="agent-alpha", channel="a", email="mia@acme.test", total=100, cost=0.5)
    _row(db, workspace, 2, agent="agent-alpha", channel="a", email="ned@acme.test", total=50, days_ago=1)
    _row(db, workspace, 3, agent="coder", channel="b", email="mia@acme.test", total=25, days_ago=2)
    _row(db, workspace, 4, agent="coder", channel="b", email=None, total=5, days_ago=3)
    _row(db, workspace, 5, agent="coder", channel="b", email="mia@acme.test", total=1000, days_ago=10)   # previous period
    _row(db, workspace, 6, agent="coder", channel="b", email="mia@acme.test", total=7000, days_ago=40)   # too old
    db.commit()

    data = _usage(client, workspace, "adam", days=7)["data"]
    assert data["scope"] == "workspace" and data["can_see_workspace"] is True
    assert data["totals"]["total_tokens"] == 180 and data["totals"]["replies"] == 4
    assert data["totals"]["cost_usd"] == 0.5
    assert data["previous_total_tokens"] == 1000
    assert [(a["agent"], a["total_tokens"]) for a in data["agents"]] == [("agent-alpha", 150), ("coder", 30)]
    assert [(p["email"], p["total_tokens"]) for p in data["people"]] == [
        ("mia@acme.test", 125), ("ned@acme.test", 50), (None, 5)]
    assert data["people"][0]["display_name"] == "Mia"
    threads = {t["channel"]: t for t in data["threads"]}
    assert threads["a"]["title"] == "Launch plan" and threads["a"]["total_tokens"] == 150
    assert len(data["daily"]) == 7
    assert data["daily"][-1] == {"date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
                                 "total_tokens": 100, "agents": {"agent-alpha": 100}}
    assert sum(d["total_tokens"] for d in data["daily"]) == 180


def test_a_member_sees_what_they_asked_for_and_what_their_own_agents_spent(client, workspace, db, people):
    db.add(WorkspaceMember(workspace_id=workspace["id"], agent_name="neds-codex", owner_email="ned@acme.test"))
    _row(db, workspace, 1, agent="agent-alpha", email="mia@acme.test", total=100)
    _row(db, workspace, 2, agent="agent-alpha", email="ned@acme.test", total=50)
    _row(db, workspace, 3, agent="neds-codex", email="mia@acme.test", total=25)
    _row(db, workspace, 4, agent="neds-codex", email="adam@acme.test", total=7)
    db.commit()

    mia = _usage(client, workspace, "mia", scope="workspace")["data"]
    assert mia["scope"] == "mine" and mia["can_see_workspace"] is False
    assert mia["totals"]["total_tokens"] == 125
    assert {p["email"] for p in mia["people"]} == {"mia@acme.test"}

    ned = _usage(client, workspace, "ned")["data"]
    assert ned["totals"]["total_tokens"] == 82          # his request + all of his agent's replies
    assert {a["agent"]: a["total_tokens"] for a in ned["agents"]} == {"agent-alpha": 50, "neds-codex": 32}

    adam = _usage(client, workspace, "adam", scope="mine")["data"]
    assert adam["scope"] == "mine" and adam["totals"]["total_tokens"] == 7


def test_a_thread_the_viewer_cannot_open_is_counted_but_not_named(client, workspace, db, people):
    from tests.test_briefs import _create_thread
    _create_thread(client, workspace, name="secret", by="ned", visibility="private")
    db.add(WorkspaceMember(workspace_id=workspace["id"], agent_name="mias-claude", owner_email="mia@acme.test"))
    _row(db, workspace, 1, agent="mias-claude", channel="secret", email="ned@acme.test", total=40)
    _row(db, workspace, 2, agent="mias-claude", channel="gone", email="mia@acme.test", total=2)
    db.commit()

    threads = _usage(client, workspace, "mia")["data"]["threads"]
    assert [(t["channel"], t["title"], t["private"], t["deleted"], t["total_tokens"]) for t in threads] == [
        (None, None, True, False, 40), (None, None, False, True, 2)]
    own = _usage(client, workspace, "ned")["data"]["threads"]
    assert own[0]["channel"] == "secret" and own[0]["private"] is False


def test_connected_agents_without_counts_are_listed_with_the_reason(client, workspace, db, people):
    now = datetime.now(timezone.utc)
    db.add_all([
        WorkspaceMember(workspace_id=workspace["id"], agent_name="gem", agent_type="gemini", status="online"),
        WorkspaceMember(workspace_id=workspace["id"], agent_name="old-codex", agent_type="codex", status="offline",
                        last_heartbeat=now - timedelta(days=2), owner_email="mia@acme.test"),
        WorkspaceMember(workspace_id=workspace["id"], agent_name="gone", agent_type="claude", status="offline",
                        last_heartbeat=now - timedelta(days=60)),
        WorkspaceMember(workspace_id=workspace["id"], agent_name="counted", agent_type="claude", status="online"),
    ])
    _row(db, workspace, 1, agent="counted", total=10)
    db.commit()

    rows = _usage(client, workspace, "adam", days=7)["data"]["not_reporting"]
    listed = {r["agent"]: r["reason"] for r in rows}
    assert listed["gem"] == "unsupported" and listed["old-codex"] == "no_counts"
    assert "gone" not in listed and "counted" not in listed

    mine = _usage(client, workspace, "mia", days=7)["data"]["not_reporting"]
    assert [r["agent"] for r in mine] == ["old-codex"]


def test_the_page_can_be_limited_to_one_agent(client, workspace, db, people):
    _row(db, workspace, 1, agent="agent-alpha", channel="a", email="mia@acme.test", total=100)
    _row(db, workspace, 2, agent="coder", channel="b", email="ned@acme.test", total=30)
    _row(db, workspace, 3, agent="coder", channel="c", email="mia@acme.test", total=5)
    db.commit()

    data = _usage(client, workspace, "adam", agent="coder")["data"]
    assert data["agent"] == "coder" and data["totals"]["total_tokens"] == 35
    assert [a["agent"] for a in data["agents"]] == ["coder"]
    assert {t["total_tokens"] for t in data["threads"]} == {30, 5}
    assert data["not_reporting"] == []
    # The filter narrows what the viewer may see; it never widens it.
    assert _usage(client, workspace, "mia", agent="coder")["data"]["totals"]["total_tokens"] == 5
