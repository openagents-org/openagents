# -*- coding: utf-8 -*-
"""
Telegram "typing…" chat-action indicator manager.

Telegram's ``sendChatAction(action="typing")`` lasts up to ~5 seconds and is
automatically cleared by Telegram clients when the bot delivers a message via
``sendMessage`` (there is no ``stopTyping`` API).

Design invariants:
- **Zero threadpool pinning & zero DB session holding**: inbound webhooks and
  outbound relays run synchronously in the AnyIO threadpool (sized 1:1 with the
  DB pool). Typing refresh loops run strictly as non-blocking ``asyncio.Task``s
  on uvicorn's main event loop using a single shared ``httpx.AsyncClient`` and
  are bridged safely from sync threads via ``loop.call_soon_threadsafe``.
- **Happens-before anti-ghost-typing**: ``stop()`` runs strictly *before*
  ``_send_telegram()`` calls ``sendMessage``. It increments a monotonic sequence
  number, cancels sleeping loops, tracks any in-flight ``sendChatAction`` task
  in ``_draining_slots`` + ``_inflight_events`` (never aborting a mid-flight
  TCP request), clears cross-worker markers, records a bounded tombstone, and
  waits up to ``INFLIGHT_WAIT_SECONDS`` for any same-worker in-flight HTTP call
  to complete before ``sendMessage`` is sent.
- **Multi-worker coordination**: uses existing Redis (``app.cache``) when
  configured so a reply on Worker B stops Worker A's typing loop within one
  tick (and a rapid second message on Worker C supersedes Worker A without
  duplicate loops). When Redis is disabled on multi-worker/PostgreSQL deploys,
  falls back to a semaphore-bounded, indexed read-only DB check on refresh
  ticks only.
- **Shared Bot API rate-limit & token-leak protection**: ``sendChatAction``
  shares the same per-bot 30 req/s (and 20 req/min per-group) rate-limit bucket
  as ``sendMessage``. Concurrency is capped per-worker and per-binding, group
  chats use a gentler 4.5s refresh cadence, ``429 Retry-After`` pauses the
  entire binding locally and across workers via Redis, ``401/404`` cools down
  the binding, ``400/403`` cools down the chat, all in-memory maps are strictly
  bounded, and Telegram bot tokens embedded in URLs are redacted from logs.
"""

from __future__ import annotations

import asyncio
import email.utils
import logging
import math
import os
import re
import secrets
import threading
import time
from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, Optional, Set, Tuple

import httpx
from sqlalchemy import select

from app import cache
from app.database import SessionLocal, _is_sqlite
from app.models import EventRecord, IntegrationBinding

logger = logging.getLogger(__name__)

# Matches https://api.telegram.org/bot<TOKEN>/... , /file/bot<TOKEN>/..., and
# trailing-slash-less forms such as /bot<TOKEN> or /bot<TOKEN>?...
_TELEGRAM_BOT_URL_RE = re.compile(r"(https?://[^/\s]+(?:/file)?/bot)([^/\s?#\"']+)")


def redact_telegram_tokens(text: Optional[str]) -> Optional[str]:
    """Replace plaintext Telegram bot tokens embedded in Bot API URLs."""
    if not text or "/bot" not in text:
        return text
    return _TELEGRAM_BOT_URL_RE.sub(r"\1<redacted>", text)


def _safe_redact_value(value: Any) -> Tuple[Any, bool]:
    try:
        rendered = str(value)
    except Exception:
        return value, False
    if "/bot" in rendered and _TELEGRAM_BOT_URL_RE.search(rendered):
        return _TELEGRAM_BOT_URL_RE.sub(r"\1<redacted>", rendered), True
    return value, False


class _TelegramTokenRedactingFilter(logging.Filter):
    """Redact Telegram bot tokens embedded in URLs from log records."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            if isinstance(record.msg, str):
                if "/bot" in record.msg:
                    record.msg = _TELEGRAM_BOT_URL_RE.sub(r"\1<redacted>", record.msg)
            elif record.msg is not None:
                redacted_msg, changed = _safe_redact_value(record.msg)
                if changed:
                    record.msg = redacted_msg

            if record.args:
                if isinstance(record.args, tuple):
                    new_args = []
                    changed = False
                    for arg in record.args:
                        new_val, arg_changed = _safe_redact_value(arg)
                        new_args.append(new_val)
                        if arg_changed:
                            changed = True
                    if changed:
                        record.args = tuple(new_args)
                elif isinstance(record.args, Mapping):
                    new_dict: Dict[Any, Any] = {}
                    changed = False
                    for k, v in record.args.items():
                        new_val, val_changed = _safe_redact_value(v)
                        new_dict[k] = new_val
                        if val_changed:
                            changed = True
                    if changed:
                        # Replace with a fresh dict — never mutate caller's mapping in place.
                        record.args = new_dict
                else:
                    new_val, changed = _safe_redact_value(record.args)
                    if changed:
                        record.args = new_val

            if isinstance(record.exc_text, str) and "/bot" in record.exc_text:
                record.exc_text = _TELEGRAM_BOT_URL_RE.sub(r"\1<redacted>", record.exc_text)
        except Exception:
            # Never fail an application or HTTP call from inside a logging filter.
            pass
        return True


def install_telegram_log_redaction() -> None:
    """Attach the redaction filter idempotently to HTTP and integration loggers."""
    for logger_name in (
        "httpx",
        "httpcore",
        "app.services.telegram_typing",
        "app.services.integrations",
        "app.routers.integrations",
    ):
        target_logger = logging.getLogger(logger_name)
        if not any(isinstance(f, _TelegramTokenRedactingFilter) for f in target_logger.filters):
            target_logger.addFilter(_TelegramTokenRedactingFilter())


install_telegram_log_redaction()

# Refresh every 4.0s in DMs (Telegram expires typing after ~5s; 1.0s buffer
# absorbs RTT) and 4.5s in groups/supergroups (~13.3 req/min < 20 req/min cap,
# leaving headroom for multi-chunk sendMessage replies).
TYPING_REFRESH_SECONDS = 4.0
GROUP_TYPING_REFRESH_SECONDS = 4.5
# Short debounce before the first sendChatAction so sub-250ms replies/errors
# never fire a redundant HTTP request or risk racing with sendMessage.
INITIAL_DELAY_SECONDS = 0.25
# Idle ceiling when no intermediate status/thinking/todos events arrive.
IDLE_TTL_SECONDS = 90.0
# Absolute ceiling even when continuously extended by status/thinking events.
HARD_MAX_TTL_SECONDS = 300.0

# Concurrency caps to bound memory/sockets and reserve most of Telegram's
# 30 req/s per-bot rate-limit bucket for real sendMessage replies.
MAX_ACTIVE_LOOPS = 200
MAX_ACTIVE_PER_BINDING = 20
MAX_DB_CHECK_CONCURRENCY = 4

# Bounded state caps (prevent unbounded memory growth over months of uptime).
MAX_TOMBSTONES = 1000
MAX_BINDING_COOLDOWNS = 1000
MAX_CHAT_COOLDOWNS = 2000
MAX_CANCELLED_TURNS = 1000
MAX_BINDING_STOP_SEQS = 1000

# Error & cooldown bounds.
MAX_CONSECUTIVE_TRANSIENT_ERRORS = 3
DEFAULT_RETRY_AFTER_SECONDS = 10.0
MIN_RETRY_AFTER_SECONDS = 5.0
MAX_RETRY_AFTER_SECONDS = 1800.0
AUTH_COOLDOWN_SECONDS = 300.0
CHAT_COOLDOWN_SECONDS = 300.0

# Bounded happens-before wait for an in-flight same-worker sendChatAction call.
INFLIGHT_WAIT_SECONDS = 1.0
REQUEST_TIMEOUT_CONNECT = 3.0
REQUEST_TIMEOUT_READ = 5.0
SHUTDOWN_WAIT_SECONDS = 2.0

# Tombstone TTL prevents a late start() from resurrecting typing after a reply.
TOMBSTONE_TTL_SECONDS = 30.0

REDIS_KEY_PREFIX = "integr:tg:typing:"
REDIS_BINDING_STOP_PREFIX = "integr:tg:typing:stop:"
REDIS_BINDING_COOL_PREFIX = "integr:tg:typing:cool:"

TypingKey = Tuple[str, str, Optional[int]]


def normalize_thread_id(thread_id: Optional[int]) -> Optional[int]:
    """Normalize a Telegram forum ``message_thread_id``.

    Telegram rejects ``message_thread_id=1`` (the General topic) and non-positive
    values with ``400 Bad Request: message thread not found``; omit them.
    """
    if thread_id is None:
        return None
    try:
        tid = int(thread_id)
    except (TypeError, ValueError, OverflowError):
        return None
    return tid if tid > 1 else None


def _redis_active_key(binding_id: str, chat_id: str, thread_id: Optional[int]) -> str:
    if thread_id is not None:
        return f"{REDIS_KEY_PREFIX}{binding_id}:{chat_id}:{thread_id}"
    return f"{REDIS_KEY_PREFIX}{binding_id}:{chat_id}"


def _redis_binding_stop_key(binding_id: str) -> str:
    return f"{REDIS_BINDING_STOP_PREFIX}{binding_id}"


def _redis_binding_cool_key(binding_id: str) -> str:
    return f"{REDIS_BINDING_COOL_PREFIX}{binding_id}"


def _parse_retry_after(data: Optional[dict], headers: Any) -> float:
    raw: Any = None
    if isinstance(data, dict):
        params = data.get("parameters")
        if isinstance(params, dict):
            raw = params.get("retry_after")
    if raw is None and headers is not None:
        raw = headers.get("retry-after") or headers.get("Retry-After")

    val: Optional[float] = None
    if raw is not None:
        try:
            parsed = float(raw)
            if math.isfinite(parsed):
                val = parsed
        except (TypeError, ValueError):
            try:
                dt = email.utils.parsedate_to_datetime(str(raw))
                if dt is not None:
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    delta = (dt - datetime.now(timezone.utc)).total_seconds()
                    if math.isfinite(delta):
                        val = delta
            except (TypeError, ValueError, OverflowError):
                val = None

    if val is None:
        val = DEFAULT_RETRY_AFTER_SECONDS
    return max(MIN_RETRY_AFTER_SECONDS, min(MAX_RETRY_AFTER_SECONDS, val))


def _evict_ordered_cap(store: OrderedDict, max_size: int) -> None:
    while len(store) > max_size:
        store.popitem(last=False)


@dataclass(eq=False)
class SendOutcome:
    """Structured result of one Telegram ``sendChatAction`` attempt."""

    kind: str  # "ok" | "rate_limit" | "auth_error" | "chat_error" | "transient_error"
    retry_after: Optional[float] = None
    status_code: Optional[int] = None
    description: Optional[str] = None


@dataclass(eq=False)
class _TypingSlot:
    key: TypingKey
    binding_id: str
    bot_token: str
    chat_id: str
    thread_id: Optional[int]
    turn_id: str
    start_seq: int
    started_wall_ms: int
    idle_deadline: float
    hard_deadline: float
    workspace_id: Optional[str] = None
    channel_name: Optional[str] = None
    trigger_event_id: Optional[str] = None
    trigger_ts_ms: Optional[int] = None
    task: Optional[asyncio.Task] = None
    stop_requested: bool = False
    # Set when NO sendChatAction HTTP call is in-flight; cleared during the call.
    inflight_done: threading.Event = field(default_factory=threading.Event)

    def __post_init__(self) -> None:
        self.inflight_done.set()


def _is_multi_worker_env() -> bool:
    try:
        return int(os.environ.get("WEB_CONCURRENCY", "1")) > 1
    except ValueError:
        return False


def _db_fallback_enabled() -> bool:
    """Enable read-only DB stop-check when Redis is disabled on multi-worker
    or PostgreSQL deployments (covers Docker defaults where entrypoint.sh runs
    2 workers without exporting WEB_CONCURRENCY, and multi-replica pods).
    """
    return (not _is_sqlite) or _is_multi_worker_env()


def _db_has_newer_reply_or_inactive(
    binding_id: str,
    workspace_id: Optional[str],
    channel_name: Optional[str],
    trigger_event_id: Optional[str],
    trigger_ts_ms: Optional[int],
) -> bool:
    """Read-only cross-worker check used ONLY when Redis is disabled on
    multi-worker/Postgres deployments. Uses ``idx_events_network_type_target_ts``
    and closes its session immediately.
    """
    db = SessionLocal()
    try:
        binding = db.get(IntegrationBinding, binding_id)
        if binding is None or binding.status != "active":
            return True
        if not workspace_id or not channel_name or trigger_ts_ms is None:
            return False
        stmt = (
            select(
                EventRecord.id,
                EventRecord.source,
                EventRecord.payload,
                EventRecord.metadata_,
                EventRecord.timestamp,
            )
            .where(
                EventRecord.network_id == workspace_id,
                EventRecord.type == "workspace.message.posted",
                EventRecord.target == f"channel/{channel_name}",
                EventRecord.timestamp >= trigger_ts_ms,
            )
            .order_by(EventRecord.timestamp.desc())
            .limit(30)
        )
        rows = db.execute(stmt).all()
        for ev_id, source, payload, meta, ts in rows:
            if trigger_event_id and str(ev_id) == str(trigger_event_id):
                continue
            meta_dict = meta if isinstance(meta, dict) else {}
            payload_dict = payload if isinstance(payload, dict) else {}
            if meta_dict.get("integration"):
                # A strictly newer bridged inbound message with real targets on
                # another worker supersedes this worker's typing loop.
                if ts is not None and ts > trigger_ts_ms:
                    targets = [t for t in (meta_dict.get("target_agents") or []) if t != "__no_response__"]
                    if targets:
                        return True
                continue
            msg_type = (payload_dict.get("message_type") or "chat").lower()
            if msg_type == "error":
                return True
            if msg_type == "chat":
                src = str(source or "")
                # Ignore system:* chatter (timers/routines) — relay_for_event ignores it too.
                if src.startswith(("openagents:", "human:")) and str(payload_dict.get("content") or "").strip():
                    return True
        return False
    except Exception:
        logger.debug("telegram_typing: db stop-check failed for binding=%s", binding_id)
        return False
    finally:
        db.close()


class TelegramTypingManager:
    """Process-local coordinator for Telegram ``typing…`` heartbeat tasks."""

    def __init__(
        self,
        *,
        refresh_seconds: float = TYPING_REFRESH_SECONDS,
        group_refresh_seconds: Optional[float] = None,
        initial_delay_seconds: float = INITIAL_DELAY_SECONDS,
        idle_ttl_seconds: float = IDLE_TTL_SECONDS,
        hard_max_ttl_seconds: float = HARD_MAX_TTL_SECONDS,
        max_active_loops: int = MAX_ACTIVE_LOOPS,
        max_active_per_binding: int = MAX_ACTIVE_PER_BINDING,
        inflight_wait_seconds: float = INFLIGHT_WAIT_SECONDS,
        send_fn: Optional[Callable[[str, str, Optional[int]], Awaitable[SendOutcome]]] = None,
        clock: Callable[[], float] = time.monotonic,
        wall_ms: Callable[[], int] = lambda: int(time.time() * 1000),
        db_stop_check: Optional[
            Callable[[str, Optional[str], Optional[str], Optional[str], Optional[int]], bool]
        ] = None,
    ) -> None:
        self._refresh_seconds = refresh_seconds
        self._group_refresh_seconds = (
            group_refresh_seconds
            if group_refresh_seconds is not None
            else (GROUP_TYPING_REFRESH_SECONDS if refresh_seconds == TYPING_REFRESH_SECONDS else refresh_seconds)
        )
        self._initial_delay_seconds = initial_delay_seconds
        self._idle_ttl_seconds = idle_ttl_seconds
        self._hard_max_ttl_seconds = hard_max_ttl_seconds
        self._max_active_loops = max_active_loops
        self._max_active_per_binding = max_active_per_binding
        self._inflight_wait_seconds = inflight_wait_seconds
        self._custom_send_fn = send_fn
        self._clock = clock
        self._wall_ms = wall_ms
        self._db_stop_check = db_stop_check or _db_has_newer_reply_or_inactive

        # Protects cross-thread visibility of loop binding, sequence counter,
        # slots, draining/inflight tracking, cooldowns, tombstones, and stats.
        # Invariant: NEVER held across awaits, Redis/DB/HTTP I/O, or waits.
        self._lock = threading.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._shutting_down = False
        self._http_client: Optional[httpx.AsyncClient] = None
        self._db_sem: Optional[asyncio.Semaphore] = None
        self._seq: int = 0

        self._slots: Dict[TypingKey, _TypingSlot] = {}
        self._draining_slots: Set[_TypingSlot] = set()
        self._inflight_events: Dict[TypingKey, threading.Event] = {}
        self._channel_to_keys: Dict[str, Set[TypingKey]] = {}
        self._binding_cooldown_until: OrderedDict[str, float] = OrderedDict()
        self._chat_cooldown_until: OrderedDict[TypingKey, float] = OrderedDict()
        # Tombstone stores (wall_ms, mono, stop_seq) of most recent reply/stop.
        self._tombstones: OrderedDict[TypingKey, Tuple[int, float, int]] = OrderedDict()
        self._binding_stopped_seq: OrderedDict[str, int] = OrderedDict()
        self._cancelled_turns: OrderedDict[str, float] = OrderedDict()

        self._stats: Dict[str, int] = {
            "started": 0,
            "extended": 0,
            "stopped": 0,
            "sent": 0,
            "dropped_cap": 0,
            "dropped_cooldown": 0,
            "dropped_tombstone": 0,
            "rate_limited": 0,
            "auth_errors": 0,
            "chat_errors": 0,
            "transient_errors": 0,
            "ttl_expired": 0,
            "stopped_cross_worker": 0,
        }

    # ------------------------------------------------------------------
    # Lifespan & test lifecycle
    # ------------------------------------------------------------------

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        """Bind the running application event loop during FastAPI lifespan startup."""
        with self._lock:
            self._loop = loop
            self._db_sem = None
            self._shutting_down = False

    async def shutdown(self) -> None:
        """Cancel all active & draining typing loops and close the shared HTTP client."""
        with self._lock:
            self._shutting_down = True
            all_slots = list(self._slots.values()) + list(self._draining_slots)
            tasks = [s.task for s in all_slots if s.task is not None]
            for slot in all_slots:
                slot.stop_requested = True
            self._slots.clear()
            self._draining_slots.clear()
            self._inflight_events.clear()
            self._channel_to_keys.clear()
            client = self._http_client
            self._http_client = None
            self._db_sem = None
            self._loop = None

        for task in tasks:
            task.cancel()
        if tasks:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*tasks, return_exceptions=True),
                    timeout=SHUTDOWN_WAIT_SECONDS,
                )
            except asyncio.TimeoutError:
                logger.warning("telegram_typing: timed out waiting for %d tasks to cancel", len(tasks))

        if client is not None:
            try:
                await client.aclose()
            except Exception:
                logger.debug("telegram_typing: error closing http client", exc_info=True)

    def reset_for_tests(self) -> None:
        """Synchronous hard reset for test fixtures (never leaves leaked state)."""
        with self._lock:
            loop = self._loop
            all_slots = list(self._slots.values()) + list(self._draining_slots)
            tasks = [s.task for s in all_slots if s.task is not None]
            for slot in all_slots:
                slot.stop_requested = True
                slot.inflight_done.set()
            self._slots.clear()
            self._draining_slots.clear()
            self._inflight_events.clear()
            self._channel_to_keys.clear()
            self._binding_cooldown_until.clear()
            self._chat_cooldown_until.clear()
            self._tombstones.clear()
            self._binding_stopped_seq.clear()
            self._cancelled_turns.clear()
            self._http_client = None
            self._db_sem = None
            self._loop = None
            self._shutting_down = False
            self._seq = 0
            for k in self._stats:
                self._stats[k] = 0
        if loop is not None and not loop.is_closed():
            for task in tasks:
                try:
                    loop.call_soon_threadsafe(task.cancel)
                except RuntimeError:
                    pass

    def stats(self) -> Dict[str, int]:
        """Snapshot counters + live active/draining loop counts for diagnostics/tests."""
        with self._lock:
            out = dict(self._stats)
            out["active_loops"] = len(self._slots)
            out["draining_loops"] = len(self._draining_slots)
            return out

    # ------------------------------------------------------------------
    # Thread-safe sync API (callable from AnyIO / cloud threadpools)
    # ------------------------------------------------------------------

    def start(
        self,
        binding_id: str,
        bot_token: str,
        chat_id: str,
        *,
        workspace_id: Optional[str] = None,
        channel_name: Optional[str] = None,
        trigger_event_id: Optional[str] = None,
        trigger_ts_ms: Optional[int] = None,
        thread_id: Optional[int] = None,
        ignore_tombstone_seq: Optional[int] = None,
    ) -> Optional[str]:
        """Start or extend a Telegram typing indicator for ``(binding_id, chat_id)``.

        Returns the active ``turn_id`` if scheduled, or ``None`` if skipped
        (no bound event loop, cooldown active, cap reached, or stale trigger).
        Never raises and never blocks on network I/O.
        """
        if not binding_id or not bot_token or not chat_id:
            return None
        norm_tid = normalize_thread_id(thread_id)
        key: TypingKey = (str(binding_id), str(chat_id), norm_tid)
        now_mono = self._clock()
        now_wall = self._wall_ms()

        # Check cross-worker Redis binding cooldown before acquiring local lock.
        if self._redis_binding_is_cooled_down(key[0]):
            with self._lock:
                self._stats["dropped_cooldown"] += 1
            return None

        with self._lock:
            loop = self._loop
            if self._shutting_down or loop is None or loop.is_closed():
                return None

            # Reject stale start if a reply already landed at or after this trigger.
            tomb = self._tombstones.get(key)
            if tomb is not None:
                tomb_wall, tomb_mono, tomb_seq = tomb
                if (now_mono - tomb_mono) > TOMBSTONE_TTL_SECONDS:
                    self._tombstones.pop(key, None)
                else:
                    ignored_by_handoff = ignore_tombstone_seq is not None and tomb_seq == ignore_tombstone_seq
                    if not ignored_by_handoff and trigger_ts_ms is not None and trigger_ts_ms <= tomb_wall:
                        self._stats["dropped_tombstone"] += 1
                        return None

            # Cooldown checks with lazy eviction of expired entries.
            if self._is_cooled_down_locked(self._binding_cooldown_until, key[0], now_mono):
                self._stats["dropped_cooldown"] += 1
                return None
            if self._is_cooled_down_locked(self._chat_cooldown_until, key, now_mono):
                self._stats["dropped_cooldown"] += 1
                return None

            existing = self._slots.get(key)
            is_replacing = existing is not None
            if not is_replacing or existing.stop_requested:
                # Exclude `key` itself when replacing a stop_requested/done slot.
                other_total = len(self._slots) - (1 if is_replacing else 0)
                if other_total >= self._max_active_loops:
                    self._stats["dropped_cap"] += 1
                    logger.debug("telegram_typing: global cap (%d) reached", self._max_active_loops)
                    return None
                other_binding = sum(1 for k in self._slots if k[0] == key[0] and k != key)
                if other_binding >= self._max_active_per_binding:
                    self._stats["dropped_cap"] += 1
                    logger.debug(
                        "telegram_typing: binding cap (%d) reached for binding=%s",
                        self._max_active_per_binding,
                        key[0],
                    )
                    return None

            self._seq += 1
            start_seq = self._seq
            turn_id = secrets.token_hex(8)

        # Publish active turn_id to Redis BEFORE scheduling so another worker
        # handling an immediate reply can delete it cleanly.
        self._redis_set_active(key, turn_id)

        try:
            loop.call_soon_threadsafe(
                self._start_or_extend_on_loop,
                key,
                bot_token,
                turn_id,
                start_seq,
                now_mono,
                now_wall,
                workspace_id,
                channel_name,
                trigger_event_id,
                trigger_ts_ms,
                ignore_tombstone_seq,
            )
        except RuntimeError:
            self._redis_delete_if_matching(key, turn_id)
            return None
        return turn_id

    def stop(
        self,
        binding_id: str,
        chat_id: str,
        *,
        thread_id: Optional[int] = None,
        turn_id: Optional[str] = None,
        wait_inflight: bool = True,
    ) -> int:
        """Stop the typing indicator for ``(binding_id, chat_id)``.

        Must be called *before* ``_send_telegram`` calls ``sendMessage`` so
        Telegram never receives a trailing ``sendChatAction`` after the reply.
        When ``turn_id`` is supplied (e.g. cloud-agent cleanup), only cancels
        if that exact turn is still active.

        Returns the monotonic ``stop_seq`` recorded for this stop (pass as
        ``ignore_tombstone_seq`` when restarting typing for an agent handoff).
        """
        if not binding_id or not chat_id:
            return 0
        norm_tid = normalize_thread_id(thread_id)
        key: TypingKey = (str(binding_id), str(chat_id), norm_tid)

        # 1. Cross-worker Redis stop first so other workers halt immediately.
        if turn_id is None:
            self._redis_delete_active(key)
        else:
            self._redis_delete_if_matching(key, turn_id)

        # 2. Local cancel + monotonic sequence + tombstone / cancelled-turn guard.
        inflight_event: Optional[threading.Event] = None
        now_mono = self._clock()
        now_wall = self._wall_ms()

        with self._lock:
            self._seq += 1
            stop_seq = self._seq
            loop = self._loop

            if turn_id is None:
                self._record_tombstone_locked(key, now_wall, now_mono, stop_seq)
            else:
                self._cancelled_turns[turn_id] = now_mono
                self._cancelled_turns.move_to_end(turn_id)
                _evict_ordered_cap(self._cancelled_turns, MAX_CANCELLED_TURNS)

            slot = self._slots.get(key)
            if slot is not None and (turn_id is None or slot.turn_id == turn_id):
                slot.stop_requested = True
                inflight_event = slot.inflight_done

            # Also check any still-draining in-flight HTTP call for this key so
            # happens-before holds even after an earlier wait_inflight=False stop.
            if inflight_event is None or inflight_event.is_set():
                tracked = self._inflight_events.get(key)
                if tracked is not None and not tracked.is_set():
                    inflight_event = tracked

        # Always enqueue cancel on the loop (even if slot is None right now,
        # because a queued _start_or_extend_on_loop may still be pending).
        if loop is not None and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(self._cancel_slot_on_loop, key, turn_id, stop_seq)
            except RuntimeError:
                pass

        # 3. Happens-before wait if a same-worker sendChatAction HTTP call is
        # mid-flight (never block if already on the event-loop thread).
        if wait_inflight and inflight_event is not None and not inflight_event.is_set():
            if not self._on_bound_loop_thread(loop):
                inflight_event.wait(timeout=self._inflight_wait_seconds)
        return stop_seq

    def stop_channel(self, channel_name: str, *, wait_inflight: bool = True) -> None:
        """Stop all active typing loops associated with a workspace channel name."""
        if not channel_name:
            return
        with self._lock:
            keys = list(self._channel_to_keys.get(channel_name) or ())
        for b_id, c_id, t_id in keys:
            self.stop(b_id, c_id, thread_id=t_id, wait_inflight=wait_inflight)

    def stop_binding(self, binding_id: str) -> None:
        """Stop all typing loops and clear cooldowns for a disabled/deleted binding."""
        if not binding_id:
            return
        bid = str(binding_id)
        now_wall = self._wall_ms()
        if self._redis_enabled():
            try:
                cache.set_bytes(
                    _redis_binding_stop_key(bid),
                    str(now_wall).encode("ascii"),
                    ttl_seconds=self._hard_max_ttl_seconds + 15.0,
                )
            except Exception:
                pass

        with self._lock:
            self._seq += 1
            stop_seq = self._seq
            self._binding_stopped_seq[bid] = stop_seq
            self._binding_stopped_seq.move_to_end(bid)
            _evict_ordered_cap(self._binding_stopped_seq, MAX_BINDING_STOP_SEQS)

            keys = [k for k in self._slots if k[0] == bid]
            loop = self._loop
            for key in keys:
                self._slots[key].stop_requested = True

            # Purge cooldown entries for this binding to avoid leaks.
            self._binding_cooldown_until.pop(bid, None)
            for ck in [k for k in self._chat_cooldown_until if k[0] == bid]:
                self._chat_cooldown_until.pop(ck, None)

        for key in keys:
            self._redis_delete_active(key)
        if loop is not None and not loop.is_closed():
            for key in keys:
                try:
                    loop.call_soon_threadsafe(self._cancel_slot_on_loop, key, None, stop_seq)
                except RuntimeError:
                    pass

    def clear_binding_stop(self, binding_id: str) -> None:
        """Clear any cross-worker binding-stop marker when a binding is re-enabled."""
        if not binding_id:
            return
        bid = str(binding_id)
        if self._redis_enabled():
            try:
                cache.delete_key(_redis_binding_stop_key(bid))
            except Exception:
                pass

    def note_rate_limit(self, binding_id: str, retry_after: Optional[float] = None) -> None:
        """Called when ``sendMessage`` itself receives HTTP 429 so typing pauses
        immediately and frees the shared 30 req/s bot quota for real replies.
        """
        if not binding_id:
            return
        bid = str(binding_id)
        duration = max(
            MIN_RETRY_AFTER_SECONDS,
            min(
                MAX_RETRY_AFTER_SECONDS,
                float(retry_after)
                if retry_after is not None and math.isfinite(float(retry_after))
                else DEFAULT_RETRY_AFTER_SECONDS,
            ),
        )
        self._redis_set_binding_cooldown(bid, duration)
        with self._lock:
            loop = self._loop
        if loop is not None and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(self._apply_binding_cooldown, bid, duration, "rate_limited")
                return
            except RuntimeError:
                pass
        # Fallback when no loop is bound: still record local cooldown.
        with self._lock:
            self._set_cooldown_locked(
                self._binding_cooldown_until, bid, self._clock() + duration, MAX_BINDING_COOLDOWNS
            )
            self._stats["rate_limited"] += 1

    def touch_channel(self, channel_name: str) -> bool:
        """O(1) zero-DB idle deadline extension on intermediate status/thinking events."""
        if not channel_name:
            return False
        now_mono = self._clock()
        extended = False
        with self._lock:
            keys = self._channel_to_keys.get(channel_name)
            if not keys:
                return False
            for key in keys:
                slot = self._slots.get(key)
                if slot is not None and not slot.stop_requested:
                    new_idle = min(slot.hard_deadline, now_mono + self._idle_ttl_seconds)
                    if new_idle > slot.idle_deadline:
                        slot.idle_deadline = new_idle
                        extended = True
            if extended:
                self._stats["extended"] += 1
        return extended

    # ------------------------------------------------------------------
    # Event-loop internals (always executed on self._loop)
    # ------------------------------------------------------------------

    def _on_bound_loop_thread(self, loop: Optional[asyncio.AbstractEventLoop]) -> bool:
        if loop is None:
            return False
        try:
            return asyncio.get_running_loop() is loop
        except RuntimeError:
            return False

    def _is_cooled_down_locked(self, store: OrderedDict, key: Any, now_mono: float) -> bool:
        until = store.get(key)
        if until is None:
            return False
        if until <= now_mono:
            store.pop(key, None)
            return False
        return True

    def _set_cooldown_locked(self, store: OrderedDict, key: Any, until: float, max_size: int) -> None:
        existing = store.get(key, 0.0)
        store[key] = max(existing, until)
        store.move_to_end(key)
        if len(store) > max_size:
            now_mono = self._clock()
            expired = [k for k, v in store.items() if v <= now_mono]
            for k in expired:
                store.pop(k, None)
            _evict_ordered_cap(store, max_size)

    def _record_tombstone_locked(self, key: TypingKey, wall_ms: int, mono: float, stop_seq: int) -> None:
        self._tombstones[key] = (wall_ms, mono, stop_seq)
        self._tombstones.move_to_end(key)
        if len(self._tombstones) > MAX_TOMBSTONES:
            cutoff = mono - TOMBSTONE_TTL_SECONDS
            stale = [k for k, (_, m, _) in self._tombstones.items() if m < cutoff]
            for k in stale:
                self._tombstones.pop(k, None)
            _evict_ordered_cap(self._tombstones, MAX_TOMBSTONES)

    def _index_channel_locked(self, channel_name: Optional[str], key: TypingKey) -> None:
        if not channel_name:
            return
        self._channel_to_keys.setdefault(channel_name, set()).add(key)

    def _unindex_channel_locked(self, channel_name: Optional[str], key: TypingKey) -> None:
        if not channel_name:
            return
        bucket = self._channel_to_keys.get(channel_name)
        if bucket is not None:
            bucket.discard(key)
            if not bucket:
                self._channel_to_keys.pop(channel_name, None)

    def _schedule_redis_delete_if_matching(self, key: TypingKey, turn_id: str) -> None:
        if not self._redis_enabled():
            return
        loop = self._loop
        if loop is not None and not loop.is_closed():
            try:
                loop.run_in_executor(None, self._redis_delete_if_matching, key, turn_id)
            except RuntimeError:
                pass

    def _start_or_extend_on_loop(
        self,
        key: TypingKey,
        bot_token: str,
        turn_id: str,
        start_seq: int,
        now_mono: float,
        now_wall: int,
        workspace_id: Optional[str],
        channel_name: Optional[str],
        trigger_event_id: Optional[str],
        trigger_ts_ms: Optional[int],
        ignore_tombstone_seq: Optional[int] = None,
    ) -> None:
        dropped = False
        old_task_to_cancel: Optional[asyncio.Task] = None

        with self._lock:
            if self._shutting_down or self._loop is None or self._loop.is_closed():
                dropped = True
            elif turn_id in self._cancelled_turns:
                self._cancelled_turns.pop(turn_id, None)
                dropped = True
            elif start_seq < self._binding_stopped_seq.get(key[0], 0):
                dropped = True
            else:
                # Re-check tombstone under lock: ALWAYS reject if a newer stop()
                # (tomb_seq > start_seq) raced ahead of this callback.
                tomb = self._tombstones.get(key)
                if tomb is not None:
                    tomb_wall, tomb_mono, tomb_seq = tomb
                    if (now_mono - tomb_mono) <= TOMBSTONE_TTL_SECONDS:
                        if tomb_seq > start_seq:
                            self._stats["dropped_tombstone"] += 1
                            dropped = True
                        else:
                            ignored_by_handoff = ignore_tombstone_seq is not None and tomb_seq == ignore_tombstone_seq
                            if not ignored_by_handoff and trigger_ts_ms is not None and trigger_ts_ms <= tomb_wall:
                                self._stats["dropped_tombstone"] += 1
                                dropped = True

            if not dropped:
                existing = self._slots.get(key)
                if (
                    existing is not None
                    and not existing.stop_requested
                    and existing.task is not None
                    and not existing.task.done()
                ):
                    # Coalesce rapid follow-up messages into the existing loop.
                    existing.turn_id = turn_id
                    existing.start_seq = start_seq
                    existing.bot_token = bot_token
                    existing.idle_deadline = min(existing.hard_deadline, now_mono + self._idle_ttl_seconds)
                    if trigger_event_id is not None:
                        existing.trigger_event_id = trigger_event_id
                    if trigger_ts_ms is not None:
                        existing.trigger_ts_ms = trigger_ts_ms
                    if channel_name and channel_name != existing.channel_name:
                        self._unindex_channel_locked(existing.channel_name, key)
                        existing.channel_name = channel_name
                        self._index_channel_locked(channel_name, key)
                    self._stats["extended"] += 1
                    return

                # Re-check caps on loop thread under lock (excluding replaced slot).
                is_replacing = existing is not None
                other_total = len(self._slots) - (1 if is_replacing else 0)
                other_binding = sum(1 for k in self._slots if k[0] == key[0] and k != key)
                if other_total >= self._max_active_loops or other_binding >= self._max_active_per_binding:
                    self._stats["dropped_cap"] += 1
                    dropped = True
                else:
                    if existing is not None:
                        self._unindex_channel_locked(existing.channel_name, key)
                        if existing.task is not None and not existing.task.done():
                            self._draining_slots.add(existing)
                            if existing.inflight_done.is_set():
                                old_task_to_cancel = existing.task

                    slot = _TypingSlot(
                        key=key,
                        binding_id=key[0],
                        bot_token=bot_token,
                        chat_id=key[1],
                        thread_id=key[2],
                        turn_id=turn_id,
                        start_seq=start_seq,
                        started_wall_ms=now_wall,
                        idle_deadline=now_mono + self._idle_ttl_seconds,
                        hard_deadline=now_mono + self._hard_max_ttl_seconds,
                        workspace_id=workspace_id,
                        channel_name=channel_name,
                        trigger_event_id=trigger_event_id,
                        trigger_ts_ms=trigger_ts_ms,
                    )
                    self._slots[key] = slot
                    self._index_channel_locked(channel_name, key)
                    self._stats["started"] += 1
                    slot.task = asyncio.create_task(self._run_loop(slot), name=f"tg-typing:{key[0][:8]}:{key[1]}")

        if old_task_to_cancel is not None and not old_task_to_cancel.done():
            old_task_to_cancel.cancel()
        if dropped:
            self._schedule_redis_delete_if_matching(key, turn_id)

    def _cancel_slot_on_loop(self, key: TypingKey, turn_id: Optional[str], stop_seq: int) -> None:
        task_to_cancel: Optional[asyncio.Task] = None
        with self._lock:
            slot = self._slots.get(key)
            if slot is None:
                return
            if slot.start_seq > stop_seq:
                # A newer start() arrived after this stop() was initiated; never kill it.
                return
            if turn_id is not None and slot.turn_id != turn_id:
                return
            slot.stop_requested = True
            self._slots.pop(key, None)
            self._unindex_channel_locked(slot.channel_name, key)
            self._stats["stopped"] += 1
            if slot.task is not None and not slot.task.done():
                self._draining_slots.add(slot)
                # Only cancel immediately when no sendChatAction HTTP call is
                # mid-flight. If a call is in-flight, let it finish cleanly so
                # inflight_done wakes stop() strictly AFTER Telegram processes
                # sendChatAction (happens-before sendMessage).
                if slot.inflight_done.is_set():
                    task_to_cancel = slot.task
        if task_to_cancel is not None and not task_to_cancel.done():
            task_to_cancel.cancel()

    def _cleanup_slot(self, slot: _TypingSlot) -> None:
        with self._lock:
            current = self._slots.get(slot.key)
            if current is slot:
                self._slots.pop(slot.key, None)
                self._unindex_channel_locked(slot.channel_name, slot.key)
            self._draining_slots.discard(slot)
            if self._inflight_events.get(slot.key) is slot.inflight_done:
                self._inflight_events.pop(slot.key, None)

    def _apply_binding_cooldown(self, binding_id: str, duration: float, stat_key: str) -> None:
        until = self._clock() + duration
        tasks: list[asyncio.Task] = []
        with self._lock:
            self._set_cooldown_locked(self._binding_cooldown_until, binding_id, until, MAX_BINDING_COOLDOWNS)
            self._stats[stat_key] += 1
            keys = [k for k in self._slots if k[0] == binding_id]
            for key in keys:
                s = self._slots.pop(key)
                s.stop_requested = True
                self._unindex_channel_locked(s.channel_name, key)
                if s.task is not None and not s.task.done():
                    self._draining_slots.add(s)
                    if s.inflight_done.is_set():
                        tasks.append(s.task)
        current_task = asyncio.current_task()
        for task in tasks:
            if task is not current_task:
                task.cancel()

    def _apply_chat_cooldown(self, key: TypingKey, duration: float) -> None:
        until = self._clock() + duration
        with self._lock:
            self._set_cooldown_locked(self._chat_cooldown_until, key, until, MAX_CHAT_COOLDOWNS)
            self._stats["chat_errors"] += 1

    def _refresh_interval_for(self, chat_id: str) -> float:
        # Telegram group/supergroup chat IDs are negative integers (e.g. -100...).
        if str(chat_id).startswith("-"):
            return self._group_refresh_seconds
        return self._refresh_seconds

    async def _run_loop(self, slot: _TypingSlot) -> None:
        consecutive_errors = 0
        tick = 0
        refresh_interval = self._refresh_interval_for(slot.chat_id)
        try:
            if self._initial_delay_seconds > 0:
                await asyncio.sleep(self._initial_delay_seconds)

            while True:
                now = self._clock()
                with self._lock:
                    if slot.stop_requested or self._shutting_down:
                        return
                    if now >= slot.idle_deadline or now >= slot.hard_deadline:
                        self._stats["ttl_expired"] += 1
                        logger.debug(
                            "telegram_typing: ttl expired binding=%s chat=%s",
                            slot.binding_id,
                            slot.chat_id,
                        )
                        return

                # Cross-worker stop/supersede/cooldown check.
                if await self._stopped_by_other_worker(slot, tick):
                    with self._lock:
                        self._stats["stopped_cross_worker"] += 1
                    return

                # Atomically verify stop flag AND arm inflight_done under self._lock
                # so stop() cannot observe inflight_done as set while we proceed.
                with self._lock:
                    if slot.stop_requested or self._shutting_down:
                        return
                    bot_token = slot.bot_token
                    slot.inflight_done.clear()
                    self._inflight_events[slot.key] = slot.inflight_done

                try:
                    outcome = await self._send_chat_action(bot_token, slot.chat_id, slot.thread_id)
                finally:
                    with self._lock:
                        slot.inflight_done.set()
                        if self._inflight_events.get(slot.key) is slot.inflight_done:
                            self._inflight_events.pop(slot.key, None)

                tick += 1
                with self._lock:
                    if slot.stop_requested or self._shutting_down:
                        return

                if outcome.kind == "ok":
                    consecutive_errors = 0
                    with self._lock:
                        self._stats["sent"] += 1
                    sleep_for = refresh_interval
                elif outcome.kind == "rate_limit":
                    retry_after = outcome.retry_after or DEFAULT_RETRY_AFTER_SECONDS
                    logger.warning(
                        "telegram_typing: 429 rate limited binding=%s chat=%s retry_after=%.1fs",
                        slot.binding_id,
                        slot.chat_id,
                        retry_after,
                    )
                    self._apply_binding_cooldown(slot.binding_id, retry_after, "rate_limited")
                    await asyncio.to_thread(self._redis_set_binding_cooldown, slot.binding_id, retry_after)
                    return
                elif outcome.kind == "auth_error":
                    logger.warning(
                        "telegram_typing: terminal auth/url error status=%s binding=%s desc=%s",
                        outcome.status_code,
                        slot.binding_id,
                        outcome.description or "",
                    )
                    self._apply_binding_cooldown(slot.binding_id, AUTH_COOLDOWN_SECONDS, "auth_errors")
                    await asyncio.to_thread(self._redis_set_binding_cooldown, slot.binding_id, AUTH_COOLDOWN_SECONDS)
                    return
                elif outcome.kind == "chat_error":
                    logger.warning(
                        "telegram_typing: terminal chat error status=%s binding=%s chat=%s desc=%s",
                        outcome.status_code,
                        slot.binding_id,
                        slot.chat_id,
                        outcome.description or "",
                    )
                    self._apply_chat_cooldown(slot.key, CHAT_COOLDOWN_SECONDS)
                    return
                else:
                    consecutive_errors += 1
                    with self._lock:
                        self._stats["transient_errors"] += 1
                    logger.debug(
                        "telegram_typing: transient error (%d/%d) binding=%s chat=%s status=%s desc=%s",
                        consecutive_errors,
                        MAX_CONSECUTIVE_TRANSIENT_ERRORS,
                        slot.binding_id,
                        slot.chat_id,
                        outcome.status_code,
                        outcome.description or "",
                    )
                    if consecutive_errors >= MAX_CONSECUTIVE_TRANSIENT_ERRORS:
                        return
                    sleep_for = refresh_interval

                with self._lock:
                    remaining = min(slot.idle_deadline, slot.hard_deadline) - self._clock()
                    if remaining <= 0:
                        self._stats["ttl_expired"] += 1
                        return
                await asyncio.sleep(min(sleep_for, remaining))
        except asyncio.CancelledError:
            return
        except Exception:
            logger.debug(
                "telegram_typing: unexpected loop error binding=%s chat=%s",
                slot.binding_id,
                slot.chat_id,
                exc_info=True,
            )
        finally:
            slot.inflight_done.set()
            self._cleanup_slot(slot)

    # ------------------------------------------------------------------
    # Cross-worker coordination helpers
    # ------------------------------------------------------------------

    def _redis_enabled(self) -> bool:
        return not getattr(cache, "_disabled", True)

    def _redis_set_active(self, key: TypingKey, turn_id: str) -> None:
        if not self._redis_enabled():
            return
        try:
            cache.set_bytes(
                _redis_active_key(*key),
                turn_id.encode("ascii"),
                ttl_seconds=self._hard_max_ttl_seconds + 15.0,
            )
        except Exception:
            pass

    def _redis_delete_active(self, key: TypingKey) -> None:
        if not self._redis_enabled():
            return
        try:
            cache.delete_key(_redis_active_key(*key))
        except Exception:
            pass

    def _redis_delete_if_matching(self, key: TypingKey, turn_id: str) -> None:
        if not self._redis_enabled():
            return
        try:
            raw = cache.get_bytes(_redis_active_key(*key))
            if raw == turn_id.encode("ascii"):
                cache.delete_key(_redis_active_key(*key))
        except Exception:
            pass

    def _redis_set_binding_cooldown(self, binding_id: str, duration: float) -> None:
        if not self._redis_enabled():
            return
        try:
            cache.set_bytes(
                _redis_binding_cool_key(binding_id),
                b"1",
                ttl_seconds=max(MIN_RETRY_AFTER_SECONDS, duration),
            )
        except Exception:
            pass

    def _redis_binding_is_cooled_down(self, binding_id: str) -> bool:
        if not self._redis_enabled():
            return False
        try:
            return cache.get_bytes(_redis_binding_cool_key(binding_id)) is not None
        except Exception:
            return False

    def _get_db_semaphore(self) -> asyncio.Semaphore:
        if self._db_sem is None:
            self._db_sem = asyncio.Semaphore(MAX_DB_CHECK_CONCURRENCY)
        return self._db_sem

    async def _stopped_by_other_worker(self, slot: _TypingSlot, tick: int) -> bool:
        if self._redis_enabled():
            with self._lock:
                expected_turn_id = slot.turn_id
                started_wall_ms = slot.started_wall_ms
                key = slot.key
                binding_id = slot.binding_id

            def _read_redis() -> Tuple[bool, bool, Optional[bytes]]:
                if cache.get_bytes(_redis_binding_cool_key(binding_id)) is not None:
                    return False, True, None
                stop_raw = cache.get_bytes(_redis_binding_stop_key(binding_id))
                binding_stopped = False
                if stop_raw is not None:
                    try:
                        if int(stop_raw.decode("ascii")) >= started_wall_ms:
                            binding_stopped = True
                    except (ValueError, UnicodeDecodeError):
                        binding_stopped = True
                active_raw = cache.get_bytes(_redis_active_key(*key))
                return binding_stopped, False, active_raw

            try:
                binding_stopped, binding_cooled, active_raw = await asyncio.to_thread(_read_redis)
            except Exception:
                return False

            if binding_stopped or binding_cooled:
                return True

            with self._lock:
                current_turn_id = slot.turn_id

            if active_raw == current_turn_id.encode("ascii"):
                return False
            if current_turn_id != expected_turn_id:
                # Locally coalesced during the Redis read — re-verify once
                # against the updated turn_id so we never kill our own turn.
                try:
                    refreshed = await asyncio.to_thread(cache.get_bytes, _redis_active_key(*key))
                except Exception:
                    return False
                with self._lock:
                    latest_turn_id = slot.turn_id
                return refreshed is None or refreshed != latest_turn_id.encode("ascii")
            return True

        # Redis is disabled: on multi-worker / Postgres deployments, check DB
        # on refresh ticks only, bounded by a semaphore to protect the DB pool.
        if tick > 0 and _db_fallback_enabled():
            with self._lock:
                binding_id = slot.binding_id
                workspace_id = slot.workspace_id
                channel_name = slot.channel_name
                trigger_event_id = slot.trigger_event_id
                trigger_ts_ms = slot.trigger_ts_ms
            if not workspace_id or not channel_name:
                return False
            try:
                async with self._get_db_semaphore():
                    return await asyncio.to_thread(
                        self._db_stop_check,
                        binding_id,
                        workspace_id,
                        channel_name,
                        trigger_event_id,
                        trigger_ts_ms,
                    )
            except Exception:
                return False
        return False

    # ------------------------------------------------------------------
    # Telegram Bot API HTTP transport
    # ------------------------------------------------------------------

    def _get_http_client(self) -> httpx.AsyncClient:
        if self._http_client is None or self._http_client.is_closed:
            self._http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(REQUEST_TIMEOUT_READ, connect=REQUEST_TIMEOUT_CONNECT),
                limits=httpx.Limits(max_connections=50, max_keepalive_connections=20),
            )
        return self._http_client

    async def _send_chat_action(self, bot_token: str, chat_id: str, thread_id: Optional[int]) -> SendOutcome:
        if self._custom_send_fn is not None:
            return await self._custom_send_fn(bot_token, chat_id, thread_id)

        payload: Dict[str, Any] = {"chat_id": chat_id, "action": "typing"}
        if thread_id is not None and thread_id > 1:
            payload["message_thread_id"] = thread_id

        client = self._get_http_client()
        try:
            resp = await client.post(
                f"https://api.telegram.org/bot{bot_token}/sendChatAction",
                json=payload,
            )
        except httpx.HTTPError as exc:
            # Never log str(exc): it embeds the full URL including bot_token.
            return SendOutcome(kind="transient_error", description=type(exc).__name__)
        except Exception as exc:
            return SendOutcome(kind="transient_error", description=type(exc).__name__)

        data: Optional[dict] = None
        try:
            parsed = resp.json()
            if isinstance(parsed, dict):
                data = parsed
        except ValueError:
            data = None

        status = resp.status_code
        error_code = data.get("error_code") if isinstance(data, dict) else None
        effective_code = error_code if isinstance(error_code, int) else status
        desc = str(data.get("description") or "") if isinstance(data, dict) else ""

        if status == 200 and isinstance(data, dict) and data.get("ok") is True:
            return SendOutcome(kind="ok", status_code=status)
        if effective_code == 429:
            return SendOutcome(
                kind="rate_limit",
                retry_after=_parse_retry_after(data, resp.headers),
                status_code=effective_code,
                description=desc,
            )
        if effective_code in (401, 404):
            return SendOutcome(kind="auth_error", status_code=effective_code, description=desc)
        if effective_code in (400, 403):
            return SendOutcome(kind="chat_error", status_code=effective_code, description=desc)
        return SendOutcome(kind="transient_error", status_code=effective_code, description=desc)


# Module-level singleton bound/torn down by app.main.lifespan.
telegram_typing = TelegramTypingManager()
