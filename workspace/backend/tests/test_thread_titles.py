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


def test_schedule_is_noop_without_any_title_model(monkeypatch):
    from app.config import config
    from app.mods import workspace_mod
    monkeypatch.setattr(config, "MESSAGE_ROUTER_MODEL", "")
    monkeypatch.setattr(workspace_mod, "_get_router_api_key", lambda: "")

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


def _backup_client(monkeypatch, content="Reconcile Stripe payouts", key="k"):
    from unittest.mock import MagicMock
    from app.mods import workspace_mod
    client = MagicMock()
    client.with_options.return_value = client
    client.chat.completions.create.return_value = MagicMock(choices=[MagicMock(message=MagicMock(content=content))])
    monkeypatch.setattr(workspace_mod, "_get_router_api_key", lambda: key)
    monkeypatch.setattr(workspace_mod, "_get_llm_client", lambda: (client, "openai"))
    monkeypatch.setattr(workspace_mod, "_get_router_model", lambda: "deepseek-v4.1-flash")
    return client


@pytest.mark.parametrize("dedicated", [RuntimeError("offline"), "", "line one\nline two"])
def test_router_llm_backs_up_the_dedicated_model(monkeypatch, dedicated):
    from app.services import message_router

    def fake(messages, max_tokens, timeout=10):
        if isinstance(dedicated, Exception):
            raise dedicated
        return dedicated
    monkeypatch.setattr(message_router, "dedicated_text", fake)
    backup = _backup_client(monkeypatch)
    assert thread_titles._model_title("reconcile the october stripe payouts with xero pls") == "Reconcile Stripe payouts"
    kwargs = backup.chat.completions.create.call_args.kwargs
    assert kwargs["extra_body"] == {"thinking": {"type": "disabled"}}
    assert "reconcile the october stripe payouts" in kwargs["messages"][0]["content"]


def test_dedicated_title_skips_the_backup(monkeypatch):
    from app.services import message_router
    monkeypatch.setattr(message_router, "dedicated_text", lambda *a, **k: "Stripe payout reconciliation")
    backup = _backup_client(monkeypatch)
    assert thread_titles._model_title("msg") == "Stripe payout reconciliation"
    backup.chat.completions.create.assert_not_called()


def test_no_backup_key_keeps_first_line(monkeypatch):
    from app.services import message_router

    def boom(*a, **k):
        raise RuntimeError("offline")
    monkeypatch.setattr(message_router, "dedicated_text", boom)
    _backup_client(monkeypatch, key="")
    assert thread_titles._model_title("msg") is None
