# -*- coding: utf-8 -*-
"""
Unit, concurrency, security & lifecycle tests for Telegram "typing…" indicator (issue #1068).

All async tests use deterministic latches / bounded ``_wait_until`` predicates
instead of tight wall-clock sleep assertions so they remain rock-solid on slow
CI runners.
"""

import asyncio
import email.utils
import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from types import MappingProxyType

import httpx
from app import cache
from app.services.telegram_typing import (
    MAX_RETRY_AFTER_SECONDS,
    SendOutcome,
    TelegramTypingManager,
    _db_has_newer_reply_or_inactive,
    _parse_retry_after,
    install_telegram_log_redaction,
    normalize_thread_id,
    redact_telegram_tokens,
    telegram_typing,
)


async def _wait_until(predicate, *, timeout: float = 2.0, step: float = 0.005) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError("condition not met within timeout")
        await asyncio.sleep(step)


class FakeRedis:
    """Minimal in-memory Redis stub matching app.cache.{get,set,delete}_bytes."""

    def __init__(self):
        self.store = {}

    def get_bytes(self, key: str):
        return self.store.get(key)

    def set_bytes(self, key: str, value: bytes, ttl_seconds: float):
        self.store[key] = value

    def delete_key(self, key: str):
        self.store.pop(key, None)


def _install_fake_redis(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(cache, "_disabled", False)
    monkeypatch.setattr(cache, "get_bytes", fake.get_bytes)
    monkeypatch.setattr(cache, "set_bytes", fake.set_bytes)
    monkeypatch.setattr(cache, "delete_key", fake.delete_key)
    return fake


def test_normalize_thread_id_omits_general_topic_and_invalid_values():
    assert normalize_thread_id(None) is None
    assert normalize_thread_id(0) is None
    assert normalize_thread_id(-5) is None
    assert normalize_thread_id(1) is None  # Telegram General topic rejects thread_id=1
    assert normalize_thread_id("1") is None
    assert normalize_thread_id("bad") is None
    assert normalize_thread_id(float("inf")) is None
    assert normalize_thread_id(2) == 2
    assert normalize_thread_id("42") == 42


def test_parse_retry_after_handles_json_headers_http_date_and_non_finite():
    assert _parse_retry_after({"parameters": {"retry_after": 35}}, {}) == 35.0
    assert _parse_retry_after({"parameters": {"retry_after": 1}}, {}) == 5.0  # min clamp
    assert _parse_retry_after({"parameters": {"retry_after": 99999}}, {}) == MAX_RETRY_AFTER_SECONDS
    assert _parse_retry_after({"parameters": {"retry_after": 600}}, {}) == 600.0  # honors >120s flood-wait
    assert _parse_retry_after({"parameters": {"retry_after": "nan"}}, {}) == 10.0
    assert _parse_retry_after({"parameters": {"retry_after": "inf"}}, {}) == 10.0
    assert _parse_retry_after(None, {"Retry-After": "42"}) == 42.0

    future = datetime.now(timezone.utc) + timedelta(seconds=60)
    parsed = _parse_retry_after(None, {"Retry-After": email.utils.format_datetime(future)})
    assert 40.0 <= parsed <= 70.0


def test_token_redaction_helper_and_httpx_log_filter(caplog):
    secret = "123456:AA_VERY_SECRET_BOT_TOKEN_999"
    assert redact_telegram_tokens(f"https://api.telegram.org/bot{secret}/sendChatAction") == (
        "https://api.telegram.org/bot<redacted>/sendChatAction"
    )
    assert redact_telegram_tokens(f"https://api.telegram.org/file/bot{secret}/photos/1.jpg") == (
        "https://api.telegram.org/file/bot<redacted>/photos/1.jpg"
    )
    assert redact_telegram_tokens(f"https://api.telegram.org/bot{secret}") == ("https://api.telegram.org/bot<redacted>")
    assert redact_telegram_tokens(f"https://api.telegram.org/bot{secret}?x=1") == (
        "https://api.telegram.org/bot<redacted>?x=1"
    )

    install_telegram_log_redaction()
    httpx_logger = logging.getLogger("httpx")

    class BrokenStr:
        def __str__(self):
            raise RuntimeError("boom")

    caller_mapping = {"url": f"https://api.telegram.org/bot{secret}/sendMessage"}
    readonly_mapping = MappingProxyType({"url": f"https://api.telegram.org/bot{secret}/getMe"})

    with caplog.at_level(logging.INFO, logger="httpx"):
        httpx_logger.info("HTTP Request: %s %s", "POST", f"https://api.telegram.org/bot{secret}/sendChatAction")
        httpx_logger.info("plain url https://api.telegram.org/bot%s/sendMessage" % secret)
        httpx_logger.info("dict url %(url)s", caller_mapping)
        httpx_logger.info("proxy url %(url)s", readonly_mapping)
        # Filter must never raise on a broken __str__ object.
        record = httpx_logger.makeRecord("httpx", logging.INFO, __file__, 1, "obj %s", (BrokenStr(),), None)
        for flt in httpx_logger.filters:
            assert flt.filter(record) is True

    # Caller's dict was not mutated in place.
    assert secret in caller_mapping["url"]
    assert len(caplog.records) >= 4
    for rec in caplog.records:
        msg = rec.getMessage()
        assert secret not in msg
        assert "<redacted>" in msg


def test_start_refreshes_periodically_and_stops_cleanly():
    async def run():
        calls = []

        async def send_fn(token, chat_id, thread_id):
            calls.append((token, chat_id, thread_id))
            return SendOutcome(kind="ok", status_code=200)

        mgr = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=0.015,
            idle_ttl_seconds=5.0,
            hard_max_ttl_seconds=10.0,
            send_fn=send_fn,
        )
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            turn_id = mgr.start("b1", "tok-1", "555", channel_name="ext-telegram-b1-555")
            assert turn_id is not None
            await _wait_until(lambda: len(calls) >= 2)
            assert calls[0] == ("tok-1", "555", None)

            mgr.stop("b1", "555")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 0 and mgr.stats()["draining_loops"] == 0)
            count_after_stop = len(calls)
            await asyncio.sleep(0.05)
            assert len(calls) == count_after_stop
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_initial_debounce_cancels_before_first_http_call():
    async def run():
        calls = []

        async def send_fn(token, chat_id, thread_id):
            calls.append((token, chat_id, thread_id))
            return SendOutcome(kind="ok", status_code=200)

        mgr = TelegramTypingManager(
            initial_delay_seconds=5.0,
            refresh_seconds=5.0,
            send_fn=send_fn,
        )
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            mgr.start("b1", "tok-1", "555")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 1)
            mgr.stop("b1", "555")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 0 and mgr.stats()["draining_loops"] == 0)
            assert calls == []
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_rapid_burst_coalesces_into_single_loop_and_isolates_chats():
    async def run():
        calls = []

        async def send_fn(token, chat_id, thread_id):
            calls.append(chat_id)
            return SendOutcome(kind="ok", status_code=200)

        mgr = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=0.02,
            idle_ttl_seconds=5.0,
            hard_max_ttl_seconds=10.0,
            send_fn=send_fn,
        )
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            t1 = mgr.start("b1", "tok-1", "chat-a")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 1)
            t2 = mgr.start("b1", "tok-1", "chat-a")
            mgr.start("b1", "tok-1", "chat-b")
            assert t1 != t2
            await _wait_until(lambda: mgr.stats()["active_loops"] == 2 and mgr.stats()["extended"] == 1)

            # Stopping chat-a must not disturb chat-b.
            mgr.stop("b1", "chat-a")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 1)
            b_before = calls.count("chat-b")
            await _wait_until(lambda: calls.count("chat-b") > b_before)
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_stop_waits_for_inflight_send_chat_action_even_after_non_blocking_stop():
    """Sync threadpool stop(wait_inflight=True) must wait for an in-flight
    sendChatAction so sendMessage never overtakes sendChatAction on the wire,
    even if an earlier stop(wait_inflight=False) popped the slot first."""
    order = []
    send_started = threading.Event()
    release_send = threading.Event()
    loop_ready = threading.Event()
    stop_loop_future = []

    async def send_fn(token, chat_id, thread_id):
        order.append("chat_action_start")
        send_started.set()
        await asyncio.to_thread(release_send.wait, 2.0)
        order.append("chat_action_end")
        return SendOutcome(kind="ok", status_code=200)

    mgr = TelegramTypingManager(
        initial_delay_seconds=0.0,
        refresh_seconds=5.0,
        inflight_wait_seconds=2.0,
        send_fn=send_fn,
    )

    def run_event_loop():
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        mgr.bind_loop(loop)
        done = loop.create_future()
        stop_loop_future.append((loop, done))
        loop_ready.set()
        loop.run_until_complete(done)
        loop.run_until_complete(mgr.shutdown())
        loop.close()

    t = threading.Thread(target=run_event_loop, daemon=True)
    t.start()
    try:
        assert loop_ready.wait(timeout=2.0)
        turn_id = mgr.start("b1", "tok-1", "555")
        assert send_started.wait(timeout=2.0)

        # Simulate cloud-agent finally calling non-blocking stop(turn_id=...) first.
        mgr.stop("b1", "555", turn_id=turn_id, wait_inflight=False)

        def release_soon():
            time.sleep(0.05)
            release_send.set()

        threading.Thread(target=release_soon, daemon=True).start()

        # Then relay_for_event calls stop(wait_inflight=True) before sendMessage.
        mgr.stop("b1", "555", wait_inflight=True)
        order.append("send_message")

        assert order == ["chat_action_start", "chat_action_end", "send_message"]
    finally:
        if stop_loop_future:
            lp, fut = stop_loop_future[0]
            lp.call_soon_threadsafe(fut.set_result, None)
        t.join(timeout=2.0)


def test_tombstone_blocks_stale_start_and_precise_handoff_seq():
    async def run():
        calls = []
        sent_ev = asyncio.Event()

        async def send_fn(token, chat_id, thread_id):
            calls.append(chat_id)
            sent_ev.set()
            return SendOutcome(kind="ok", status_code=200)

        now_ms = [1000]
        mgr = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=5.0,
            send_fn=send_fn,
            wall_ms=lambda: now_ms[0],
        )
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            # Agent A stops at t=1000ms.
            stop_seq_a = mgr.stop("b1", "555")
            # Stale inbound message with timestamp 999ms must be dropped.
            assert mgr.start("b1", "tok-1", "555", trigger_ts_ms=999) is None
            assert mgr.stats()["dropped_tombstone"] == 1

            # Precise handoff matching stop_seq_a succeeds.
            turn_id = mgr.start("b1", "tok-1", "555", trigger_ts_ms=999, ignore_tombstone_seq=stop_seq_a)
            assert turn_id is not None
            await asyncio.wait_for(sent_ev.wait(), timeout=2.0)
            assert calls == ["555"]

            # Now simulate Agent B replying BEFORE Agent A's handoff start() runs:
            # Agent B creates a newer stop_seq_b != stop_seq_a, blocking Agent A's stale handoff!
            now_ms[0] = 1050
            stop_seq_b = mgr.stop("b1", "555")
            assert stop_seq_b > stop_seq_a
            assert mgr.start("b1", "tok-1", "555", trigger_ts_ms=999, ignore_tombstone_seq=stop_seq_a) is None
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_touch_channel_extends_idle_ttl_up_to_hard_cap():
    async def run():
        calls = []
        now = [100.0]

        async def send_fn(token, chat_id, thread_id):
            calls.append(now[0])
            return SendOutcome(kind="ok", status_code=200)

        mgr = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=0.015,
            idle_ttl_seconds=0.06,
            hard_max_ttl_seconds=0.14,
            send_fn=send_fn,
            clock=lambda: now[0],
        )
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            mgr.start("b1", "tok-1", "555", channel_name="ext-telegram-b1-555")
            await _wait_until(lambda: len(calls) >= 1)

            # Advance clock near idle deadline (100.06) and extend via status event.
            now[0] = 100.05
            assert mgr.touch_channel("ext-telegram-b1-555") is True
            assert mgr.touch_channel("ext-telegram-other") is False

            # Past original idle (100.06) but within extended (100.11) -> loop stays alive.
            now[0] = 100.08
            before = len(calls)
            await _wait_until(lambda: len(calls) > before)
            assert mgr.stats()["active_loops"] == 1

            # Past hard cap 100.14 -> loop exits even if touched again.
            now[0] = 100.20
            mgr.touch_channel("ext-telegram-b1-555")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 0 and mgr.stats()["ttl_expired"] == 1)
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_http_transport_error_matrix_circuit_breakers_and_cooldown_expiry(caplog):
    """Test real httpx.AsyncClient over MockTransport for 200, 403, 400, 429
    (cancelling sibling chat), 401, 404, 502 HTML, ConnectError, 500, and
    cooldown expiry + token redaction."""
    secret_token = "999888777:SUPER_SECRET_BOT_TOKEN_XYZ"

    async def run():
        seen_requests = []
        responses = []
        now = [1000.0]

        def handler(request: httpx.Request) -> httpx.Response:
            seen_requests.append((str(request.url), request.content.decode()))
            action = responses.pop(0)
            if isinstance(action, Exception):
                raise action
            return action

        transport = httpx.MockTransport(handler)
        mgr = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=0.01,
            idle_ttl_seconds=10.0,
            hard_max_ttl_seconds=20.0,
            clock=lambda: now[0],
        )
        mgr._http_client = httpx.AsyncClient(transport=transport)
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            # 1) 200 OK with forum thread_id > 1, then 403 chat error -> chat cooldown only
            responses.extend(
                [
                    httpx.Response(200, json={"ok": True, "result": True}),
                    httpx.Response(403, json={"ok": False, "error_code": 403, "description": "bot was blocked"}),
                ]
            )
            mgr.start("b-chat", secret_token, "111", thread_id=42)
            await _wait_until(lambda: mgr.stats()["chat_errors"] == 1 and mgr.stats()["active_loops"] == 0)
            assert mgr.stats()["sent"] == 1
            assert '"message_thread_id":42' in seen_requests[0][1].replace(" ", "")
            assert mgr.start("b-chat", secret_token, "111", thread_id=42) is None
            assert mgr.stats()["dropped_cooldown"] == 1

            # 2) 400 Bad Request -> chat cooldown
            responses.append(
                httpx.Response(400, json={"ok": False, "error_code": 400, "description": "chat not found"})
            )
            mgr.start("b-chat", secret_token, "112")
            await _wait_until(lambda: mgr.stats()["chat_errors"] == 2 and mgr.stats()["active_loops"] == 0)
            assert mgr.start("b-chat", secret_token, "112") is None

            # 3) 429 rate limit -> binding-wide cooldown AND cancels active sibling chat
            # Start sibling chat first (long initial delay so it stays active in-memory)
            mgr._initial_delay_seconds = 5.0
            mgr.start("b-rl", secret_token, "223")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 1)
            mgr._initial_delay_seconds = 0.0
            responses.append(
                httpx.Response(
                    429,
                    json={
                        "ok": False,
                        "error_code": 429,
                        "description": "Too Many Requests: retry after 12",
                        "parameters": {"retry_after": 12},
                    },
                )
            )
            mgr.start("b-rl", secret_token, "222")
            await _wait_until(lambda: mgr.stats()["rate_limited"] == 1 and mgr.stats()["active_loops"] == 0)
            # Sibling chat 223 was cancelled and new starts on b-rl are cooled down.
            assert mgr.start("b-rl", secret_token, "224") is None
            # Advance fake clock past 12s cooldown -> new start succeeds!
            now[0] += 15.0
            responses.append(httpx.Response(200, json={"ok": True, "result": True}))
            assert mgr.start("b-rl", secret_token, "224") is not None
            await _wait_until(lambda: mgr.stats()["sent"] == 2)
            mgr.stop("b-rl", "224")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 0)

            # 4) 401 and 404 -> binding-wide cooldown
            responses.append(httpx.Response(401, json={"ok": False, "error_code": 401, "description": "Unauthorized"}))
            mgr.start("b-auth-401", secret_token, "333")
            await _wait_until(lambda: mgr.stats()["auth_errors"] == 1 and mgr.stats()["active_loops"] == 0)
            assert mgr.start("b-auth-401", secret_token, "334") is None

            responses.append(httpx.Response(404, json={"ok": False, "error_code": 404, "description": "Not Found"}))
            mgr.start("b-auth-404", secret_token, "335")
            await _wait_until(lambda: mgr.stats()["auth_errors"] == 2 and mgr.stats()["active_loops"] == 0)
            assert mgr.start("b-auth-404", secret_token, "336") is None

            # 5) 3 transient errors (502 HTML + ConnectError + 500) -> exits cleanly without token leak
            responses.extend(
                [
                    httpx.Response(502, text="<html>Bad Gateway</html>"),
                    httpx.ConnectError(
                        f"failed connecting to https://api.telegram.org/bot{secret_token}/sendChatAction"
                    ),
                    httpx.Response(500, json={"ok": False, "description": "Internal"}),
                ]
            )
            with caplog.at_level(logging.DEBUG):
                mgr.start("b-trans", secret_token, "444")
                await _wait_until(lambda: mgr.stats()["transient_errors"] == 3 and mgr.stats()["active_loops"] == 0)
            for record in caplog.records:
                assert secret_token not in record.getMessage()
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_concurrency_caps_and_stop_binding_multi_chat_and_stop_channel():
    async def run():
        async def send_fn(token, chat_id, thread_id):
            return SendOutcome(kind="ok", status_code=200)

        mgr = TelegramTypingManager(
            initial_delay_seconds=10.0,
            refresh_seconds=10.0,
            max_active_per_binding=2,
            max_active_loops=3,
            send_fn=send_fn,
        )
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            assert mgr.start("b1", "tok1", "c1", channel_name="ext-telegram-b1-c1") is not None
            await _wait_until(lambda: mgr.stats()["active_loops"] == 1)
            assert mgr.start("b1", "tok1", "c2", channel_name="ext-telegram-b1-c2") is not None
            await _wait_until(lambda: mgr.stats()["active_loops"] == 2)
            # 3rd chat on b1 hits per-binding cap (2)
            assert mgr.start("b1", "tok1", "c3") is None
            # Different binding b2 succeeds (total 3 == global cap)
            assert mgr.start("b2", "tok2", "c1", channel_name="ext-telegram-b2-c1") is not None
            await _wait_until(lambda: mgr.stats()["active_loops"] == 3)
            # 4th loop hits global cap (3)
            assert mgr.start("b2", "tok2", "c2") is None
            assert mgr.stats()["dropped_cap"] == 2

            # stop_binding("b1") cancels BOTH chats on b1 while preserving b2!
            mgr.stop_binding("b1")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 1)

            # stop_channel stops b2's chat cleanly.
            mgr.stop_channel("ext-telegram-b2-c1")
            await _wait_until(lambda: mgr.stats()["active_loops"] == 0)
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_group_chat_uses_gentler_refresh_interval():
    mgr = TelegramTypingManager()
    assert mgr._refresh_interval_for("555") == 4.0
    assert mgr._refresh_interval_for("-1001234567890") == 4.5


def test_cross_worker_redis_stop_supersede_cooldown_and_coalesce(monkeypatch):
    fake_redis = _install_fake_redis(monkeypatch)

    async def run():
        calls = []

        async def send_fn(token, chat_id, thread_id):
            calls.append(chat_id)
            return SendOutcome(kind="ok", status_code=200)

        worker_a = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=0.015,
            send_fn=send_fn,
        )
        worker_b = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=0.015,
            send_fn=send_fn,
        )
        loop = asyncio.get_running_loop()
        worker_a.bind_loop(loop)
        worker_b.bind_loop(loop)
        try:
            # 1) Worker A starts typing; Worker B relays reply -> deletes Redis key -> Worker A exits.
            worker_a.start("b1", "tok", "chat-1")
            await _wait_until(lambda: "chat-1" in calls)
            assert "integr:tg:typing:b1:chat-1" in fake_redis.store

            worker_b.stop("b1", "chat-1")
            assert "integr:tg:typing:b1:chat-1" not in fake_redis.store
            await _wait_until(lambda: worker_a.stats()["active_loops"] == 0)
            assert worker_a.stats()["stopped_cross_worker"] >= 1

            # 2) Worker A starts typing; Worker C overwrites turn_id -> Worker A exits.
            worker_a.start("b1", "tok", "chat-2")
            await _wait_until(lambda: "chat-2" in calls)
            fake_redis.store["integr:tg:typing:b1:chat-2"] = b"newer-turn-from-worker-c"
            await _wait_until(lambda: worker_a.stats()["active_loops"] == 0)

            # 3) Worker B disables binding -> Worker A sees binding-stop marker and exits;
            # clear_binding_stop deletes the Redis marker on re-enable.
            worker_a.start("b2", "tok", "chat-3")
            await _wait_until(lambda: "chat-3" in calls)
            worker_b.stop_binding("b2")
            await _wait_until(lambda: worker_a.stats()["active_loops"] == 0)
            assert "integr:tg:typing:stop:b2" in fake_redis.store
            worker_b.clear_binding_stop("b2")
            assert "integr:tg:typing:stop:b2" not in fake_redis.store

            # 4) Worker B notes 429 rate limit -> Redis cooldown stops Worker A and blocks starts.
            worker_a.start("b3", "tok", "chat-4")
            await _wait_until(lambda: "chat-4" in calls)
            worker_b.note_rate_limit("b3", retry_after=15.0)
            await _wait_until(lambda: worker_a.stats()["active_loops"] == 0)
            assert worker_a.start("b3", "tok", "chat-5") is None
        finally:
            await worker_a.shutdown()
            await worker_b.shutdown()

    asyncio.run(run())


def test_cross_worker_db_fallback_when_redis_disabled(monkeypatch):
    monkeypatch.setattr(cache, "_disabled", True)
    monkeypatch.setenv("WEB_CONCURRENCY", "2")

    async def run():
        calls = []
        reply_landed = [False]

        async def send_fn(token, chat_id, thread_id):
            calls.append(chat_id)
            return SendOutcome(kind="ok", status_code=200)

        mgr = TelegramTypingManager(
            initial_delay_seconds=0.0,
            refresh_seconds=0.015,
            send_fn=send_fn,
            db_stop_check=lambda *args: reply_landed[0],
        )
        mgr.bind_loop(asyncio.get_running_loop())
        try:
            mgr.start(
                "b1",
                "tok",
                "555",
                workspace_id="ws1",
                channel_name="ext-telegram-b1-555",
                trigger_event_id="ev1",
                trigger_ts_ms=1000,
            )
            await _wait_until(lambda: len(calls) >= 1)
            reply_landed[0] = True
            await _wait_until(lambda: mgr.stats()["active_loops"] == 0 and mgr.stats()["stopped_cross_worker"] == 1)
        finally:
            await mgr.shutdown()

    asyncio.run(run())


def test_db_stop_check_detects_newer_reply_ignores_system_and_checks_binding(workspace, db, monkeypatch):
    from app.models import EventRecord, IntegrationBinding

    from tests.conftest import TestingSessionLocal

    monkeypatch.setattr("app.services.telegram_typing.SessionLocal", TestingSessionLocal)
    binding = IntegrationBinding(
        workspace_id=workspace["id"],
        platform="telegram",
        name="bot",
        bot_token="123:ABC",
        status="active",
    )
    db.add(binding)
    db.commit()
    ch = f"ext-telegram-{str(binding.id)[:8]}-555"

    # Trigger event itself does not stop typing.
    db.add(
        EventRecord(
            id="ev-in",
            network_id=workspace["id"],
            type="workspace.message.posted",
            source="human:telegram-jane",
            target=f"channel/{ch}",
            payload={"content": "hi", "message_type": "chat"},
            metadata_={"integration": {"platform": "telegram"}},
            timestamp=1000,
        )
    )
    db.commit()
    assert _db_has_newer_reply_or_inactive(str(binding.id), workspace["id"], ch, "ev-in", 1000) is False

    # Intermediate status event and system:timer chatter do NOT stop typing.
    db.add(
        EventRecord(
            id="ev-status",
            network_id=workspace["id"],
            type="workspace.message.posted",
            source="openagents:agent-alpha",
            target=f"channel/{ch}",
            payload={"content": "thinking...", "message_type": "status"},
            metadata_={},
            timestamp=1005,
        )
    )
    db.add(
        EventRecord(
            id="ev-timer",
            network_id=workspace["id"],
            type="workspace.message.posted",
            source="system:timer",
            target=f"channel/{ch}",
            payload={"content": "reminder fired", "message_type": "chat"},
            metadata_={},
            timestamp=1006,
        )
    )
    db.commit()
    assert _db_has_newer_reply_or_inactive(str(binding.id), workspace["id"], ch, "ev-in", 1000) is False

    # Outbound agent chat reply stops typing.
    db.add(
        EventRecord(
            id="ev-reply",
            network_id=workspace["id"],
            type="workspace.message.posted",
            source="openagents:agent-alpha",
            target=f"channel/{ch}",
            payload={"content": "hello!", "message_type": "chat"},
            metadata_={},
            timestamp=1010,
        )
    )
    db.commit()
    assert _db_has_newer_reply_or_inactive(str(binding.id), workspace["id"], ch, "ev-in", 1000) is True

    # Disabled binding also stops typing even with no newer reply.
    binding.status = "disabled"
    db.commit()
    assert _db_has_newer_reply_or_inactive(str(binding.id), workspace["id"], ch, "ev-reply", 2000) is True


def test_lifespan_binds_loop_even_when_background_jobs_disabled(monkeypatch):
    """HTTP-only replicas (BACKGROUND_JOBS_ENABLED=false) still receive webhooks
    and must bind/shutdown telegram_typing in lifespan."""
    import app.main as main
    from app.browser import BrowserManager

    monkeypatch.setenv("BACKGROUND_JOBS_ENABLED", "false")
    monkeypatch.setattr("app.skill_registry.bootstrap_builtin_registry", lambda: None)

    async def noop_shutdown():
        return None

    monkeypatch.setattr(BrowserManager.get(), "shutdown", noop_shutdown)

    async def run():
        async with main.lifespan(main.app):
            assert telegram_typing._loop is asyncio.get_running_loop()
            assert telegram_typing._shutting_down is False
        assert telegram_typing._loop is None
        assert telegram_typing.stats()["active_loops"] == 0

    asyncio.run(run())


def test_start_is_safe_noop_without_bound_loop():
    mgr = TelegramTypingManager()
    assert mgr.start("b1", "tok", "555") is None
    assert mgr.stats()["active_loops"] == 0
