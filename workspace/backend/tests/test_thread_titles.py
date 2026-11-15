"""Model-written thread titles replace the first-line title unless someone renamed the thread."""
import asyncio

import pytest

from app.models import Channel
from app.services import thread_titles


def _channel(db, workspace, title, manual=False):
    ch = Channel(workspace_id=workspace["id"], name="session-title-test", title=title, title_manually_set=manual)
    db.add(ch)
    db.commit()
    return ch.id


@pytest.mark.parametrize("raw,expected", [
    ("Fix checkout button overflow", "Fix checkout button overflow"),
    ('"Q3 churn analysis."', "Q3 churn analysis"),
    ("「来週の面接調整」", "来週の面接調整"),
    ("", None), ("line one\nline two", None), ("x" * 81, None),
])
def test_clean_title(raw, expected):
    assert thread_titles.clean_title(raw) == expected


def test_model_title_replaces_placeholder(db, workspace, monkeypatch):
    cid = _channel(db, workspace, "@pixel-coder the checkout button overflows on iPhone SE in Sa...")
    monkeypatch.setattr(thread_titles, "_model_title", lambda message: "Fix checkout button overflow on iPhone")
    asyncio.run(thread_titles._run(cid, "@pixel-coder the checkout button overflows on iPhone SE in Sa...", "msg"))
    db.expire_all()
    assert db.get(Channel, cid).title == "Fix checkout button overflow on iPhone"


def test_renamed_thread_keeps_its_title(db, workspace, monkeypatch):
    cid = _channel(db, workspace, "My own name", manual=True)
    monkeypatch.setattr(thread_titles, "_model_title", lambda message: "Model title")
    sleeps = []

    async def no_sleep(seconds):
        sleeps.append(seconds)
    monkeypatch.setattr(thread_titles.asyncio, "sleep", no_sleep)
    asyncio.run(thread_titles._run(cid, "My own name", "msg"))
    db.expire_all()
    assert db.get(Channel, cid).title == "My own name"


def test_title_changed_meanwhile_is_not_overwritten(db, workspace, monkeypatch):
    cid = _channel(db, workspace, "Renamed by a connector")
    monkeypatch.setattr(thread_titles, "_model_title", lambda message: "Model title")

    async def no_sleep(seconds):
        return None
    monkeypatch.setattr(thread_titles.asyncio, "sleep", no_sleep)
    asyncio.run(thread_titles._run(cid, "first line placeholder", "msg"))
    db.expire_all()
    assert db.get(Channel, cid).title == "Renamed by a connector"


def test_model_failure_keeps_placeholder(db, workspace, monkeypatch):
    cid = _channel(db, workspace, "first line")

    def boom(message):
        raise RuntimeError("offline")
    monkeypatch.setattr(thread_titles, "_model_title", boom)
    asyncio.run(thread_titles._run(cid, "first line", "msg"))
    db.expire_all()
    assert db.get(Channel, cid).title == "first line"


def test_schedule_is_noop_without_dedicated_model(monkeypatch):
    from app.config import config
    monkeypatch.setattr(config, "MESSAGE_ROUTER_MODEL", "")

    async def go():
        return thread_titles.schedule("id", "title", "message")
    assert asyncio.run(go()) is None


def test_prompt_sends_bounded_message(monkeypatch):
    from app.services import message_router
    seen = {}

    def fake(messages, max_tokens, timeout=10):
        seen["content"] = messages[0]["content"]
        return "Long spec review"
    monkeypatch.setattr(message_router, "dedicated_text", fake)
    assert thread_titles._model_title("a" * 5000) == "Long spec review"
    assert seen["content"].endswith("a" * 2000 + "…")
