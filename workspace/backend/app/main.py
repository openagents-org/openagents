# -*- coding: utf-8 -*-
"""
OpenAgents Workspace Backend — FastAPI entry point.

A workspace is an ONM network with workspace-specific mods loaded.
"""

import asyncio
import logging
import re
import os
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import OperationalError, SQLAlchemyError, TimeoutError as PoolTimeoutError

from app.config import config
from app.services.routine_backoff import ROUTINE_STUCK_MS
# Registers the commit hooks that invalidate cached permission results; it must
# load before any request can write permission rows.
import app.services.permission_cache  # noqa: E402,F401
from app.routers import jam_comments, jam_copies, jam_mcp, jam_public, jam_setup, jam_show, jam_updates, public_profiles
from app.routers import guest_links, external_agents, imported_sessions, live_previews, personal_settings, hub, mcp, oauth, public_shares, web_projects, reactions, agent_services, account, agent_profile, app_version, approvals, auth, briefs, browser, campaign, pilot, cloud_agents, devices, hosted_agents, events, feedback, fetch, files, grants, groups, integrations, invites, issues, knowledge, model_access, network, nodes, notifications, onboarding, read_state, registry, routines, search, shares, sharing, tasks, thread_access, timers, todos, watches, workflows, workspaces
from app.routers import voice

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class _StreamShutdownFilter(logging.Filter):
    """Live/agent streams last minutes; when a worker recycles itself
    (--limit-max-requests) uvicorn cancels them after the graceful-shutdown
    timeout and logs "Exception in ASGI application" with a CancelledError.
    Clients reconnect and catch up, so that is expected, not an error."""

    def filter(self, record):
        exc = record.exc_info[1] if record.exc_info else None
        if isinstance(exc, asyncio.CancelledError) and "graceful shutdown" in str(exc):
            return False
        return True


logging.getLogger("uvicorn.error").addFilter(_StreamShutdownFilter())


# Background timer-loop cadence. Time-sensitive firing (timers/routines)
# runs every cycle; the heavy maintenance scans run far less often so they
# never hold a pooled DB connection — or block the event loop — every 10s.
TIMER_LOOP_INTERVAL_SECONDS = 10
MAINTENANCE_EVERY_N_CYCLES = 30  # ~5 minutes


def _run_maintenance():
    """Expire stale todos/notifications and auto-archive stale threads.

    Pure synchronous DB work in a short-lived session. Invoked via
    ``asyncio.to_thread`` so these table scans run off the event loop and the
    connection is released the moment the sweep finishes. The archive scan is
    backed by ``idx_channels_status_last_event`` so it's an index lookup, not
    a full-table scan.
    """
    from datetime import timedelta
    from sqlalchemy import update
    from app.database import SessionLocal
    from app.models import Channel, NotificationRecord, TodoRecord

    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc)

        # ── Expire stale todos (no update for 1 hour) ──
        stale_cutoff = now - timedelta(hours=1)
        expired = db.execute(
            update(TodoRecord)
            .where(
                TodoRecord.status.in_(["pending", "in_progress"]),
                TodoRecord.updated_at < stale_cutoff,
            )
            .values(status="cancelled", updated_at=now)
            .returning(TodoRecord.id)
        ).fetchall()
        if expired:
            logger.info("Expired %d stale todo(s)", len(expired))

        # ── Expire old notifications (older than 7 days) ──
        seven_days_ago = now - timedelta(days=7)
        expired_notifs = db.execute(
            update(NotificationRecord)
            .where(
                NotificationRecord.status == "active",
                NotificationRecord.created_at < seven_days_ago,
            )
            .values(status="expired")
            .returning(NotificationRecord.id)
        ).fetchall()
        if expired_notifs:
            logger.info("Expired %d old notification(s)", len(expired_notifs))

        # ── Auto-archive stale threads (no activity for 30 days) ──
        stale_thread_cutoff = int((now - timedelta(days=30)).timestamp() * 1000)
        archived = db.execute(
            update(Channel)
            .where(
                Channel.status == "active",
                Channel.starred == False,  # noqa: E712
                Channel.last_event_at != None,  # noqa: E711
                Channel.last_event_at < stale_thread_cutoff,
                ~Channel.name.startswith("routines:"),
            )
            .values(status="archived")
            .returning(Channel.id)
        ).fetchall()
        if archived:
            logger.info("Auto-archived %d stale thread(s)", len(archived))

        db.commit()
    finally:
        db.close()


def _run_onboarding_reminders():
    """Send due onboarding reminder emails (24h/72h after workspace creation).

    Same dispatch shape as ``_run_maintenance``: synchronous DB work in its
    own short-lived session, invoked via ``asyncio.to_thread`` on the
    maintenance cadence. Fully self-contained — any failure is logged and
    must never disturb the timer loop.
    """
    from app.database import SessionLocal
    from app.services.onboarding_reminders import run_onboarding_reminders

    db = SessionLocal()
    try:
        run_onboarding_reminders(db)
    except Exception:
        logger.exception("Onboarding reminders failed")
    finally:
        db.close()


async def _fire_due():
    # Like send_event, the pipeline is async-shaped but performs synchronous
    # DB work. Give it a private thread/loop so pool waits cannot stop response
    # cleanup (which is what returns other requests' connections to the pool).
    await asyncio.to_thread(_fire_due_blocking)


def _fire_due_blocking():
    asyncio.run(_fire_due_in_thread())


async def _fire_due_in_thread():
    """Fire due timers and routines.

    Runs every loop cycle. Opens one short-lived session that is committed
    and closed within the cycle, so it never holds a pooled connection across
    the sleep interval. The coroutine runs on a private worker-thread loop,
    including when no timer is due: even checking out a connection can block.
    """
    from sqlalchemy import select, update
    from app.database import SessionLocal
    from app.models import EventRecord, RoutineRecord, TimerRecord, Workspace
    from app.pipeline_factory import pipeline
    from app.routers.routines import _compute_next_fires_at
    from app.services.routine_backoff import backoff_wait_ms, consecutive_failed_runs
    from openagents.core.onm_events import Event
    from openagents.core.onm_mods import PipelineContext

    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc)

        # ── Fire due timers ──
        due = db.execute(
            select(TimerRecord).where(
                TimerRecord.status == "active",
                TimerRecord.fires_at <= now,
            ).limit(50)
        ).scalars().all()

        for timer in due:
            timer.status = "fired"
            workspace = db.execute(
                select(Workspace).where(Workspace.id == timer.workspace_id)
            ).scalar_one_or_none()
            if not workspace:
                continue
            agent_name = timer.created_by.replace("openagents:", "")
            event = Event(
                type="workspace.message.posted",
                source="system:timer",
                target=f"channel/{timer.channel_name}",
                payload={
                    "content": f"⏰ Timer fired (set by @{agent_name}): {timer.message}",
                    "message_type": "chat",
                },
                metadata={"target_agents": [agent_name]},
            )
            ctx = PipelineContext(
                network_id=str(workspace.id),
                agent_address=timer.created_by,
                db=db,
                workspace=workspace,
                token=workspace.password_hash,
            )
            try:
                await pipeline.process(event, ctx)
            except Exception:
                logger.exception("Timer fire failed for %s", timer.id)

        # ── Fire due routines ──
        due_routines = db.execute(
            select(RoutineRecord).where(
                RoutineRecord.status == "active",
                RoutineRecord.next_fires_at <= now,
            ).limit(50)
        ).scalars().all()

        # Materialize fields now — the per-routine commit below would otherwise
        # expire these ORM rows and force a re-query on every iteration.
        pending_routines = [
            {
                "id": r.id,
                "channel_name": r.channel_name,
                "name": r.name,
                "message": r.message,
                "context": r.context,
                "source_channel": r.source_channel_name,
                "created_by": r.created_by,
                "workspace_id": r.workspace_id,
                "next_fire": _compute_next_fires_at(
                    r.schedule_hour,
                    r.schedule_minute,
                    r.schedule_days,
                    r.schedule_interval_minutes,
                ),
            }
            for r in due_routines
        ]

        now_ms = int(now.timestamp() * 1000)
        for rt in pending_routines:
            routine_id = rt["id"]
            channel_name = rt["channel_name"]
            r_name = rt["name"]
            r_message = rt["message"]
            r_context = rt["context"]
            created_by = rt["created_by"]
            workspace_id = rt["workspace_id"]
            next_fire = rt["next_fire"]

            # ── Atomically claim this tick so only one replica fires it ──
            #
            # The backend runs multiple replicas, each with its own scheduler
            # loop. Without a claim, every replica sees the same due routine
            # (next_fires_at <= now) and fires it, double-posting the routine
            # context into the channel. This conditional UPDATE advances
            # next_fires_at only while the row is still due, so under Postgres
            # READ COMMITTED exactly one replica's UPDATE matches a row — the
            # losers block on the row lock, then re-check the predicate after
            # the winner commits, see a future time, and match nothing. We fire
            # only if we claimed a row; committing straight away releases the
            # lock so a losing replica isn't stalled for the whole cycle.
            #
            # synchronize_session=False: the default re-evaluates this WHERE in
            # Python against the rows loaded above, which is wasted work (the
            # commit below expires them anyway) and makes the claim depend on
            # how the driver hands datetimes back — on a database that returns
            # them naive, `next_fires_at <= now` raised TypeError and no
            # routine ever fired.
            claimed = db.execute(
                update(RoutineRecord)
                .where(
                    RoutineRecord.id == routine_id,
                    RoutineRecord.status == "active",
                    RoutineRecord.next_fires_at <= now,
                )
                .values(next_fires_at=next_fire)
                .execution_options(synchronize_session=False)
            )
            db.commit()
            if claimed.rowcount == 0:
                continue  # another replica already claimed this tick

            if channel_name.startswith("jam-live:"):
                # Hosted: a published jam's scheduled post. Its cloud copy writes it; no routine message.
                try:
                    from app.services import jam_live
                    jam_live.fire(db, routine_id)
                except Exception:
                    db.rollback()
                    logger.exception("live jam: routine %s could not be fired", routine_id)
                continue

            workspace = db.execute(
                select(Workspace).where(Workspace.id == workspace_id)
            ).scalar_one_or_none()
            if not workspace:
                continue
            agent_name = created_by.replace("openagents:", "")

            # Hosted: a routine set for a jam's cloud copy. No computer is listening for the routine
            # message, so the copy is started on it, paid by the jam's owner (services/jam_live).
            try:
                from app.services import jam_live
                if jam_live.cloud_copy_of(db, workspace, agent_name) is not None:
                    jam_live.fire(db, routine_id)
                    continue
            except Exception:
                db.rollback()
                logger.exception("jam routine %s could not be handed to the cloud copy", routine_id)
                continue

            # Skip if the previous run of this routine is still in progress.
            #
            # A routine fires into the agent's dedicated routine channel and the
            # agent works the task as a single turn, ending with a final `chat`
            # answer. Firing again before that answer lands makes the adapter
            # queue the new fire behind the running one, and on a short interval
            # a long-running task snowballs into a backlog of duplicate runs.
            #
            # So: find the most recent fire in this channel and, if the agent
            # hasn't posted a `chat` reply since, skip this tick — the claim
            # above already advanced the schedule, so the next due tick
            # re-checks. A run that produces no answer within ROUTINE_STUCK_MS
            # (crashed adapter, etc.) is allowed to re-fire so it can recover.
            last_fire = db.execute(
                select(EventRecord)
                .where(
                    EventRecord.network_id == workspace.id,
                    EventRecord.target == f"channel/{channel_name}",
                    EventRecord.type == "workspace.message.posted",
                    EventRecord.source == "system:routine",
                )
                .order_by(EventRecord.timestamp.desc())
                .limit(1)
            ).scalar_one_or_none()
            if last_fire is not None:
                answered = db.execute(
                    select(EventRecord.id)
                    .where(
                        EventRecord.network_id == workspace.id,
                        EventRecord.target == f"channel/{channel_name}",
                        EventRecord.type == "workspace.message.posted",
                        EventRecord.source == f"openagents:{agent_name}",
                        EventRecord.timestamp > last_fire.timestamp,
                        EventRecord.payload["message_type"].astext == "chat",
                    )
                    .limit(1)
                ).scalar_one_or_none()
                run_age_ms = now_ms - int(last_fire.timestamp or 0)
                if answered is None and run_age_ms < ROUTINE_STUCK_MS:
                    # Previous run still working — skip (schedule already advanced).
                    continue

                # The agent keeps failing (usage limit, broken CLI): fire less
                # often until a run succeeds, instead of posting the same
                # error on every tick. See services/routine_backoff.py.
                failures, last_fire_ms = consecutive_failed_runs(
                    db, workspace.id, channel_name, agent_name,
                )
                wait_ms = backoff_wait_ms(failures)
                if wait_ms and last_fire_ms and now_ms - last_fire_ms < wait_ms:
                    logger.info(
                        "Routine %s backing off: %d failed runs in a row, next try in %ds",
                        routine_id, failures, (wait_ms - (now_ms - last_fire_ms)) // 1000,
                    )
                    continue

            ctx = PipelineContext(
                network_id=str(workspace.id),
                agent_address=created_by,
                db=db,
                workspace=workspace,
                token=workspace.password_hash,
            )
            try:
                content = f"Routine \"{r_name}\" fired: {r_message}"
                if r_context:
                    content = f"**Routine Context for \"{r_name}\"**\n\n{r_context}\n\n---\n\n{content}"

                if rt["source_channel"]:
                    content += (
                        f"\n\nSource conversation: {rt['source_channel']}. "
                        "Read recent messages there with workspace_get_history (or the workspace history API) "
                        "before starting, and incorporate relevant team corrections to this task. "
                        "Save agreed corrections with workspace_update_routine so future runs retain them. "
                        "Keep ordinary check results in this background run. "
                        "If a meaningful result, approval, or login is needed, send one concise "
                        "message to the source conversation using workspace messaging. "
                        "Use workspace_list_routines and workspace_update_routine when the team changes the instructions."
                    )
                fire_event = Event(
                    type="workspace.message.posted",
                    source="system:routine",
                    target=f"channel/{channel_name}",
                    payload={
                        "content": content,
                        "message_type": "chat",
                        "routine_id": routine_id,
                        "routine_agent": agent_name,
                        "source_channel": rt["source_channel"],
                    },
                    metadata={"target_agents": [agent_name]},
                )
                await pipeline.process(fire_event, ctx)
            except Exception:
                logger.exception("Routine fire failed for %s", routine_id)

            # Record the actual fire time (schedule already advanced by the claim).
            db.execute(
                update(RoutineRecord)
                .where(RoutineRecord.id == routine_id)
                .values(last_fired_at=now)
            )
            db.commit()

        # ── Expire due agent watches (one final wake-up for silent ones) ──
        try:
            from app.services.watches import expire_due
            await expire_due(db, now)
        except Exception:
            logger.exception("Watch expiry failed")

        db.commit()
    finally:
        db.close()


async def _timer_loop():
    """Background loop: fire due timers/routines each cycle; run heavy
    maintenance (expiry/archival) every few minutes.

    Previously this did all of the above in one session held open for the
    whole run, every 10s — including unindexed table scans that grew with the
    data. On the event loop that froze the worker (even /health) and starved
    the 24-slot DB pool. Now the firing path uses a short-lived session and
    the heavy scans run off-loop via ``asyncio.to_thread``, far less often.
    """
    from app.browser_maintenance import sweep_browser_tabs

    cycle = 0
    browser_sweep_task = None
    while True:
        try:
            await _fire_due()
            cycle += 1
            if cycle % 6 == 0:
                # Hosted: cloud-copy runs whose result never arrived are asked about (about once a minute).
                from app.services.jam_cloud import copies as jam_copies_service
                await asyncio.to_thread(jam_copies_service.reconcile_blocking)
                # Setup drafts that ran out (an hour) are deleted with the files uploaded to them.
                from app.services.jam_cloud import draft_files as jam_draft_files
                await asyncio.to_thread(jam_draft_files.purge_expired_blocking)
            if cycle % MAINTENANCE_EVERY_N_CYCLES == 0:
                await asyncio.to_thread(_run_maintenance)
                await asyncio.to_thread(_run_onboarding_reminders)
                # Browser sweep is async (BF HTTP calls) and self-contained;
                # run it as its own task so slow BF responses never delay
                # timer firing. Overlap guard: skip if the last one is
                # still running.
                if browser_sweep_task is None or browser_sweep_task.done():
                    browser_sweep_task = asyncio.create_task(sweep_browser_tabs())
        except Exception:
            logger.exception("Timer loop error")
        await asyncio.sleep(TIMER_LOOP_INTERVAL_SECONDS)


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("LIFESPAN: starting")

    # Align the threadpool with the DB pool. Synchronous handlers and explicitly
    # offloaded DB phases share this limiter. The per-worker connection pool holds
    # pool_size+max_overflow connections (40+8, see app/database.py). If the
    # threadpool admitted more concurrent DB requests than there are
    # connections, the excess would wait pool_timeout=2s then raise QueuePool
    # TimeoutError (500s). Capping tokens at exactly the pool capacity makes
    # bursts queue for a THREAD (cheap, unbounded wait) instead of stampeding
    # the pool. Background tasks can also use connections, so this is not a
    # guarantee against pool exhaustion. Env-overridable for ops.
    import anyio.to_thread
    tokens = int(os.environ.get("THREADPOOL_TOKENS", "48"))
    anyio.to_thread.current_default_thread_limiter().total_tokens = tokens
    logger.info("LIFESPAN: threadpool capped at %d tokens (= DB pool capacity)", tokens)

    # Auto-create tables for SQLite (dev mode) — production uses Alembic.
    try:
        from app.database import engine, Base, _is_sqlite
        logger.info("LIFESPAN: database imported, _is_sqlite=%s", _is_sqlite)
        if _is_sqlite:
            from app import models  # noqa: F401 — ensure all models are registered
            Base.metadata.create_all(bind=engine)
            logger.info("SQLite: auto-created tables")
    except Exception as e:
        logger.error("LIFESPAN: database import failed: %s", e)

    # Sync the curated Skill catalog once at boot, never from anonymous GET
    # requests. The bootstrap takes a PostgreSQL advisory transaction lock, so
    # rolling deploys and multi-worker startup cannot race on unique slugs.
    try:
        from app.skill_registry import bootstrap_builtin_registry
        await asyncio.to_thread(bootstrap_builtin_registry)
    except Exception as e:
        # Keep the rest of Workspace available if a deployment starts before
        # migration 087 is applied; Registry endpoints will simply be empty.
        logger.error("LIFESPAN: skill registry bootstrap failed: %s", e)

    background_tasks = []
    # Additional HTTP replicas can share the database/cache without adding
    # schedulers. At least one deployment must retain background jobs.
    if os.environ.get("BACKGROUND_JOBS_ENABLED", "true").strip().lower() in ("1", "true", "yes"):
        logger.info("LIFESPAN: creating background tasks")
        background_tasks.append(asyncio.create_task(_timer_loop()))
        from app.browser_maintenance import sweep_browser_tabs
        background_tasks.append(asyncio.create_task(sweep_browser_tabs()))
    else:
        logger.info("LIFESPAN: background jobs disabled on this replica")

    logger.info("LIFESPAN: yielding (startup complete)")
    try:
        yield
    finally:
        for task in background_tasks:
            task.cancel()
        await asyncio.gather(*background_tasks, return_exceptions=True)
        # Shutdown: close Playwright browser
        from app.browser import BrowserManager
        await BrowserManager.get().shutdown()


app = FastAPI(
    title="OpenAgents Workspace",
    description="Managed agent collaboration environment built on the OpenAgents Network Model",
    version="0.1.0",
    lifespan=lifespan,
)

@app.exception_handler(PoolTimeoutError)
@app.exception_handler(OperationalError)
async def database_unavailable(request: Request, exc: Exception):
    # A handled response passes through CORS. Unhandled DB failures otherwise
    # become opaque "Failed to fetch" errors in cross-origin browser clients.
    logger.warning("Database unavailable for %s (%s)", request.url.path, type(exc).__name__)
    return JSONResponse(
        status_code=503,
        content={"code": 503, "message": "Workspace database is temporarily unavailable. Please retry.", "data": None},
        headers={"Retry-After": "5", "Cache-Control": "no-store"},
    )


# CORS — added FIRST so it's innermost in the stack. That way CORS
# headers (and OPTIONS preflight handling) are applied BEFORE gzip, so
# CORS-aware responses still work when compressed.
origins = [o.strip() for o in config.CORS_ORIGINS.split(",") if o.strip()]
# The Jam setup page is shown on the Jam host and calls this API from there.
if config.JAM_HOST and "*" not in origins and f"https://{config.JAM_HOST}" not in origins:
    origins.append(f"https://{config.JAM_HOST}")
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # A download started before the file list has the file falls back to the
    # name the files endpoint sends; cross-origin, the browser hides it unless
    # it is exposed.
    expose_headers=["Content-Disposition"],
)

# GZip — Compresses all responses above `minimum_size` bytes when the
# client sends `Accept-Encoding: gzip`. Event polling responses are JSON
# and compress ~4-5x. Current egress is dominated by /v1/events poll
# bodies (~500GB/mo observed); gzip should cut that to ~100-130GB/mo.
# Level 6 is the standard tradeoff between CPU cost and ratio.
app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=6)


class NoTransformCompressionHeadersMiddleware:
    """Tell intermediate CDNs (Railway's Fastly layer) not to decompress
    our gzipped responses.

    Railway puts a Fastly CDN in front of the service by default. Without
    these headers the CDN was decompressing /v1/events responses at the
    edge, so clients received 21KB uncompressed JSON despite our origin
    sending 3.7KB gzipped bodies — ~5x egress waste.

    `no-transform` directs intermediaries not to modify the Content-Encoding
    (RFC 7234). `private` signals that the response is per-client (poll
    data is scoped by workspace token), so the CDN shouldn't cache and
    share across clients.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def send_with_cache_policy(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                if not any(k.lower() == b"cache-control" for k, _ in headers):
                    headers.append((b"cache-control", b"private, no-transform, max-age=0"))
                    message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_cache_policy)


app.add_middleware(NoTransformCompressionHeadersMiddleware)


class UserAgentLogMiddleware:
    """Log User-Agent on every POST so we can tell which client (iPhone
    URLSession vs Mac vs Chrome) is calling each mutating endpoint.
    GETs are excluded because /v1/events polling would drown the logs.
    Temporary: paired with the validation logger to chase a missing
    /v1/devices/register call from the iPhone.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "POST":
            return await self.app(scope, receive, send)
        user_agent = next((v.decode("latin-1") for k, v in scope.get("headers", [])
                           if k.lower() == b"user-agent"), "<none>")

        async def send_with_log(message):
            if message["type"] == "http.response.start":
                logger.info("POST %s ua=%s status=%s", scope["path"], user_agent, message["status"])
            await send(message)

        await self.app(scope, receive, send_with_log)


app.add_middleware(UserAgentLogMiddleware)


class AgentIdentityMiddleware:
    """Pure-ASGI: stash the agent identity of a machine call (header
    `X-Agent-Name`, else `source=openagents:<name>` in the query string) in a
    ContextVar so access_model.resolve_principal can pick it up without every
    router growing a new parameter. A human bearer always wins over it."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        from urllib.parse import parse_qs

        from app.services.access_model import (
            agent_name_from_request,
            reset_request_agent_name,
            set_request_agent_name,
        )
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        query = {}
        try:
            raw = scope.get("query_string") or b""
            if b"source=" in raw:
                query = {k: v[0] for k, v in parse_qs(raw.decode("utf-8", errors="replace")).items() if v}
        except Exception:
            query = {}
        token = set_request_agent_name(agent_name_from_request(headers, query))
        try:
            return await self.app(scope, receive, send)
        finally:
            reset_request_agent_name(token)


app.add_middleware(AgentIdentityMiddleware)

from app.request_auth import RequestAuthMiddleware

app.add_middleware(RequestAuthMiddleware)


class ShareHostGuardMiddleware:
    """On the share domain (SHARE_CONTENT_HOST) serve public links and health
    checks, nothing else. That domain shows what strangers made; the rest of
    the API must not answer there, or it would be a second address for
    sign-in, tokens and everything else (app/routers/public_shares.py).

    Its short addresses map onto the public share routes:
      /<token>                -> the viewer page
      /<token>/raw            -> the media the viewer embeds
      /<token>/download       -> the snapshot as a download
      /<token>/assets/<n>     -> an image a shared document embeds
      /v1/public/shares/<token>/site/...  shared web pages, as they are
    """

    _ALLOWED = ("/health", "/ready")
    _TOKEN = re.compile(r"^/([A-Za-z0-9_-]{16,64})(/raw|/download|/assets/\d+)?/?$")
    _TARGET = {None: "view", "/raw": "raw", "/download": "content"}

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        host = config.SHARE_CONTENT_HOST
        if scope["type"] == "http" and host:
            raw = next((v.decode("latin-1") for k, v in scope.get("headers", []) if k.lower() == b"host"), "")
            if raw.split(":")[0].lower() == host:
                path = scope.get("path", "")
                short = self._TOKEN.match(path)
                if short:
                    token, rest = short.group(1), short.group(2)
                    target = rest[1:] if rest and rest.startswith("/assets/") else self._TARGET[rest]
                    path = f"/v1/public/shares/{token}/{target}"
                    scope = {**scope, "path": path, "raw_path": path.encode()}
                elif not (path.startswith("/v1/public/shares/") and "/site/" in path) and path not in self._ALLOWED:
                    await send({"type": "http.response.start", "status": 404,
                                "headers": [(b"content-type", b"text/plain"), (b"referrer-policy", b"no-referrer")]})
                    await send({"type": "http.response.body", "body": b"Not found"})
                    return
        await self.app(scope, receive, send)


# Added last, so it runs first: nothing else answers on the share domain.
app.add_middleware(ShareHostGuardMiddleware)


class JamHostMiddleware:
    """On the Jam host (JAM_HOST, e.g. jam.openagents.org) answer only Jam's
    short addresses; the rest of the API doesn't live there.

      /                 -> how an agent starts a jam (the share instructions);
                           a person opening it in a browser goes to the page
                           about Jam (JAM_LANDING_URL, else the web app)
      /agents           -> the same instructions, always (also for a browser): the fixed
                           address for agents
      /skill.md         -> the same instructions under the skill's header, in one file: the
                           address in "Start a jam with https://<this host>/skill.md"
                           (/skills.md is an alias)
      /skill-install.md -> the short skill `agn jam setup` installs, which points here
      /chat.md          -> the steps for an assistant in a chat app, which can open addresses but
                           not run commands (the web app's /jam/chat); /skill-beta.md is its
                           earlier address
      /new?title=…     -> makes a jam from what the address carries
                           (/v1/jam/show/by-address); a browser is forwarded to the page, an
                           agent gets its link
      /t/<name>.md      -> a template: what to make first, then the same instructions
                           ("Start a jam with https://<this host>/t/codebase-guide.md")
      /llms.txt         -> a short overview for LLMs, linking to the above
      /sitemap.xml      -> the published jams, for search engines; /robots.txt names it
      /setup            -> the private setup page, shown here: the link is
                           /setup#<secret> and the web app's page (with the files it
                           loads) is passed through, so the address stays on this host
      /setup/<secret>   -> 302 to /setup#<secret> (links handed out before the change)
      /jams             -> 302 to "My jams" in the web app
      /<owner>/<name>   -> a published jam, shown here (the web app's /jam/p/<owner>/<name>);
                           <owner> is a profile handle or ~<public id>
      /<owner>          -> 302 to that person's profile on the website
      /<token>          -> the guest page, shown here (the web app's /jam/<token>)
      /own/<slug>?token -> the owner page, shown here (the web app's /jam/own/<slug>); an agent
                           reading it gets how to update the jam instead (services/jam_updates)
      /mcp              -> the Jam MCP server (/jam/mcp), with its OAuth discovery:
      /.well-known/oauth-protected-resource[/mcp] and /.well-known/oauth-authorization-server
    """

    _ALLOWED = ("/health", "/ready")
    _TOKEN = re.compile(r"^/([A-Za-z0-9_-]{8,64})/?$")
    _OWNER = re.compile(r"^/own/([A-Za-z0-9_-]{1,64})/?$")
    _SETUP = re.compile(r"^/setup/([A-Za-z0-9_-]{16,128})/?$")
    _ADD = re.compile(r"^/add/([A-Za-z0-9-]{6,40})/?$")
    # A template: what to make first, then the start instructions (services/jam_templates).
    _TEMPLATE = re.compile(r"^/t/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\.md)?/?$")
    # A published jam: /<owner>/<name>, where <owner> is a profile handle or ~<public id>.
    _PERSON = r"(~[a-z0-9]{10}|[a-z0-9]+(?:-[a-z0-9]+)*)"
    _PUBLISHED = re.compile(rf"^/{_PERSON}/([a-z0-9]+(?:-[a-z0-9]+)*)/?$")
    _PROFILE = re.compile(rf"^/{_PERSON}/?$")
    # First parts of this host's own addresses, never a person.
    _NOT_A_PERSON = frozenset({"new", "own", "setup", "add", "t", "agents", "jams", "mcp", "explore", "v1", "jam", "health", "ready"})
    # /agents: the same instructions as "/", for whoever asks (a browser too). It is the address
    # the landing page gives an agent that arrived there by browser.
    _REWRITE = {"/": "/jam", "/agents": "/jam", "/agents.md": "/jam", "/skills.md": "/jam/start.md", "/skill.md": "/jam/start.md",
                "/skill-install.md": "/jam/skill.md", "/llms.txt": "/jam/llms.txt", "/notes.md": "/jam/notes.md",
                "/sitemap.xml": "/jam/sitemap.xml", "/robots.txt": "/jam/robots.txt",
                "/mcp": "/jam/mcp", "/new": "/v1/jam/show/by-address", "/new-beta": "/v1/jam/show/by-address",
                "/.well-known/oauth-protected-resource": "/.well-known/oauth-protected-resource/jam/mcp",
                "/.well-known/oauth-protected-resource/mcp": "/.well-known/oauth-protected-resource/jam/mcp",
                "/.well-known/oauth-authorization-server": "/.well-known/oauth-authorization-server"}

    @staticmethod
    def _browser_navigation(scope) -> bool:
        """A person opening the page in a browser, not an agent fetching it: browsers
        send Sec-Fetch-Mode: navigate with Sec-Fetch-Dest: document; agents' fetch
        tools don't, so "read jam.openagents.org" keeps getting the instructions."""
        h = {k.lower(): v.decode("latin-1").lower() for k, v in scope.get("headers", [])}
        return h.get(b"sec-fetch-mode", "") == "navigate" and h.get(b"sec-fetch-dest", "") == "document"

    @staticmethod
    def _agent_read(scope) -> bool:
        """An agent fetching an address, not a browser showing a page: it asks for markdown, or it
        sends neither a browser's Sec-Fetch-Mode nor a browser's name. (A page's own requests for
        its data come from a browser, so they are never taken for an agent.)"""
        h = {k.lower(): v.decode("latin-1").lower() for k, v in scope.get("headers", [])}
        if b"token=" not in (scope.get("query_string") or b"") and b"x-jam-owner" not in h:
            return False   # no owner token with it: there is nothing to hand out, so it gets the page like anyone
        if "text/markdown" in h.get(b"accept", ""):
            return True
        if b"sec-fetch-mode" in h or b"rsc" in h:
            return False
        agent = h.get(b"user-agent", "")
        # Fetch tools of AI apps often carry a browser's name next to their own.
        return "mozilla" not in agent or any(mark in agent for mark in JamHostMiddleware._AGENT_MARKS)

    _AGENT_MARKS = ("claude", "anthropic", "chatgpt", "openai", "gptbot", "perplexity", "gemini", "google-extended",
                    "grok", "mistral", "cohere", "meta-externalagent", "bytespider", "headlesschrome", "python", "curl", "node", "axios")

    # Web app pages shown on this host, and what those pages load from their own origin.
    _WEB_PAGES = {"/setup": "/jam/setup"}
    # Beta address for chat apps that the web app answers (app/jam/chat). /new-beta is in _REWRITE.
    _BETA = {"/skill-beta.md": "/jam/chat", "/chat.md": "/jam/chat"}
    _WEB_PREFIXES = ("/_next/", "/icons/", "/images/", "/fonts/")
    _WEB_FILES = frozenset({"/favicon.ico", "/favicon-16x16.png", "/favicon-32x32.png", "/apple-touch-icon.png",
                            "/android-chrome-192x192.png", "/android-chrome-512x512.png", "/site.webmanifest",
                            "/logo-icon.png", "/logo-black.png", "/logo-white.png", "/logo-color.png",
                            # The Jam mark and its tab icons.
                            "/jam-logo-icon.png", "/jam-logo-icon-dark.png", "/jam-favicon-16x16.png",
                            "/jam-favicon-32x32.png", "/jam-apple-touch-icon.png"})
    _WEB_REDIRECTS = frozenset({"/jams"})
    _WEB_REQUEST_HEADERS = (b"accept", b"accept-language", b"cookie", b"user-agent", b"rsc", b"next-router-state-tree",
                            b"next-router-prefetch", b"next-router-segment-prefetch", b"next-url", b"if-none-match")
    _WEB_RESPONSE_HEADERS = ("content-type", "cache-control", "etag", "last-modified", "vary", "content-security-policy")
    _web_client = None

    @classmethod
    def _web_path(cls, path: str) -> str | None:
        """The web app path behind a Jam-host path, or None when it isn't one of the web app's."""
        if path in cls._WEB_PAGES:
            return cls._WEB_PAGES[path]
        if ".." in path or "//" in path or "\\" in path:
            return None
        return path if path in cls._WEB_FILES or path.startswith(cls._WEB_PREFIXES) else None

    @staticmethod
    async def _is_person(key: str) -> bool:
        """Whether a one-part address is somebody's profile. A guest link's token is ten letters and
        digits in both cases, so only the rare all-lowercase one is ever looked up twice."""
        import asyncio

        def look():
            from app.database import SessionLocal
            from app.services.jam_public import is_handle
            db = SessionLocal()
            try:
                return is_handle(db, key)
            finally:
                db.close()
        try:
            return await asyncio.to_thread(look)
        except Exception:
            return False

    async def _from_web_app(self, scope, send, path: str, *, page: bool, framed: bool = False, own_frames: bool = False,
                            indexed: bool = False, forward: bool = False):
        """Pass one GET through to the web app and stream its answer back. `framed`: a public
        page, which other sites may embed; the setup page never is. `own_frames`: only this
        host's own pages may embed it (the owner page previews the guest page in a frame).
        `indexed`: a published jam at its public address, which search engines may list (the
        page itself says whether to); every other page tells them to stay away. `forward`: the
        web app decides whether a browser or an agent asked and may answer with a redirect, so it
        is told how the request was made and its redirect is passed on."""
        import httpx
        from app.services.guest_links import frontend_base
        base = frontend_base()
        if not base:
            await self._respond(send, 404, [(b"content-type", b"text/plain")], b"Not found")
            return
        cls = type(self)
        if cls._web_client is None:
            cls._web_client = httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=5.0), follow_redirects=False)
        query = scope.get("query_string", b"").decode("latin-1")
        headers = {k.decode("latin-1"): v.decode("latin-1") for k, v in scope.get("headers", [])
                   if k.lower() in self._WEB_REQUEST_HEADERS
                   or (forward and k.lower() in (b"sec-fetch-mode", b"sec-fetch-dest"))}
        # Tells the web app the page is being shown on the Jam host, so it doesn't send the
        # reader back there (it forwards its own /jam/… addresses to this host).
        headers["x-oa-jam-host"] = config.JAM_HOST
        started = False
        try:
            async with cls._web_client.stream("GET", base + path + (f"?{query}" if query else ""), headers=headers) as r:
                out = [(k.encode("latin-1"), r.headers[k].encode("latin-1"))
                       for k in self._WEB_RESPONSE_HEADERS if k in r.headers]
                if (framed or forward) and "location" in r.headers:
                    # A published jam opened under an earlier name: the page forwards to its address now.
                    out.append((b"location", r.headers["location"].encode("latin-1")))
                if page:  # the page carries a secret in its address: never cached, never framed
                    out = [h for h in out if h[0] != b"cache-control"] + [
                        (b"cache-control", b"no-store"), *([] if indexed else [(b"x-robots-tag", b"noindex")]),
                        *([] if framed else [(b"x-frame-options", b"SAMEORIGIN" if own_frames else b"DENY")])]
                await send({"type": "http.response.start", "status": r.status_code,
                            "headers": [(b"referrer-policy", b"no-referrer"), *out]})
                started = True
                if scope.get("method") != "HEAD":
                    async for chunk in r.aiter_bytes():
                        await send({"type": "http.response.body", "body": chunk, "more_body": True})
                await send({"type": "http.response.body", "body": b""})
        except httpx.HTTPError:
            logger.warning("jam host: the web app did not answer for %s", path)
            if not started:
                await self._respond(send, 502, [(b"content-type", b"text/plain"), (b"cache-control", b"no-store")],
                                    b"The setup page is unavailable right now. Try again in a moment.")
            else:
                await send({"type": "http.response.body", "body": b""})

    def __init__(self, app):
        self.app = app

    @staticmethod
    async def _respond(send, status, headers, body=b""):
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"referrer-policy", b"no-referrer"), *headers]})
        await send({"type": "http.response.body", "body": body})

    async def __call__(self, scope, receive, send):
        host = config.JAM_HOST
        if scope["type"] == "http" and host:
            raw = next((v.decode("latin-1") for k, v in scope.get("headers", []) if k.lower() == b"host"), "")
            if raw.split(":")[0].lower() == host:
                path = scope.get("path", "") or "/"
                if path == "/" and self._browser_navigation(scope):
                    from app.services.guest_links import jam_landing
                    await self._respond(send, 302, [(b"location", jam_landing().encode("latin-1")),
                                                    (b"cache-control", b"no-store"), (b"vary", b"sec-fetch-mode, sec-fetch-dest")])
                    return
                added = self._ADD.match(path)
                template = self._TEMPLATE.match(path)
                if path in self._REWRITE:
                    path = self._REWRITE[path]
                    scope = {**scope, "path": path, "raw_path": path.encode()}
                elif template and scope.get("method") in ("GET", "HEAD"):
                    path = f"/jam/t/{template.group(1)}.md"
                    scope = {**scope, "path": path, "raw_path": path.encode()}
                elif added and scope.get("method") in ("GET", "HEAD"):
                    # "Add to my jam with https://<host>/add/<code>": what the agent reads (services/jam_additions).
                    path = f"/v1/jam/add/{added.group(1)}"
                    scope = {**scope, "path": path, "raw_path": path.encode()}
                elif path not in self._ALLOWED:
                    from app.services.guest_links import frontend_base
                    if path in self._BETA and scope.get("method") == "GET":
                        await self._from_web_app(scope, send, self._BETA[path], page=True, forward=True)
                        return
                    web = self._web_path(path) if scope.get("method") in ("GET", "HEAD") else None
                    if web:
                        await self._from_web_app(scope, send, web, page=path in self._WEB_PAGES)
                        return
                    if path in self._WEB_REDIRECTS:
                        await self._respond(send, 302, [(b"location", f"{frontend_base()}{path}".encode("latin-1")),
                                                        (b"cache-control", b"no-store")])
                        return
                    setup = self._SETUP.match(path)
                    if setup:
                        # Older links carried the secret in the path. The page reads it from the
                        # fragment, which browsers never send to a server.
                        await self._respond(send, 302, [(b"location", f"/setup#{setup.group(1)}".encode("latin-1")),
                                                        (b"cache-control", b"no-store")])
                        return
                    published = self._PUBLISHED.match(path) if scope.get("method") in ("GET", "HEAD") else None
                    if published and published.group(1) not in self._NOT_A_PERSON:
                        await self._from_web_app(scope, send, f"/jam/p/{published.group(1)}/{published.group(2)}", page=True, framed=True, indexed=True)
                        return
                    person = self._PROFILE.match(path)
                    if person and person.group(1) not in self._NOT_A_PERSON and await self._is_person(person.group(1)):
                        from app.services.jam_public import profile_url
                        await self._respond(send, 302, [(b"location", profile_url(person.group(1)).encode("latin-1")),
                                                        (b"cache-control", b"no-store")])
                        return
                    owner, guest = self._OWNER.match(path), self._TOKEN.match(path)
                    if owner and scope.get("method") == "GET" and self._agent_read(scope):
                        # An agent that was given the owner link reads how to update the jam (services/jam_updates).
                        path = f"/v1/jam/own/{owner.group(1)}/instructions"
                        scope = {**scope, "path": path, "raw_path": path.encode()}
                        await self.app(scope, receive, send)
                        return
                    if owner or guest:
                        # Shown here, so a jam's address is this host's from the link to the page.
                        if scope.get("method") in ("GET", "HEAD"):
                            await self._from_web_app(
                                scope, send, f"/jam/own/{owner.group(1)}" if owner else f"/jam/{guest.group(1)}",
                                page=True, own_frames=True)
                        else:
                            await self._respond(send, 404, [(b"content-type", b"text/plain")], b"Not found")
                    else:
                        await self._respond(send, 404, [(b"content-type", b"text/plain")], b"Not found")
                    return
        await self.app(scope, receive, send)


app.add_middleware(JamHostMiddleware)


# Log Pydantic validation failures with the offending body so we can
# debug client/server schema drift from CloudWatch instead of guessing
# from a bare 422. Triggered any time FastAPI rejects a request body
# before the route handler sees it.
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse as _ValidationJSONResponse


@app.exception_handler(RequestValidationError)
async def _log_validation_errors(request: Request, exc: RequestValidationError):
    if request.url.path in {"/v1/jam/setup", "/v1/jam/setup/confirm"}:
        # Validation errors include their input, which can contain private excerpts.
        return _ValidationJSONResponse(status_code=422, content={
            "message": "Invalid setup details",
            "detail": [{"loc": e["loc"], "msg": e["msg"]} for e in exc.errors()],
        })
    try:
        body = await request.body()
        body_preview = body.decode("utf-8", errors="replace")[:1024]
    except Exception:
        body_preview = "<unreadable>"
    logger.warning(
        "validation 422 path=%s errors=%s body=%s",
        request.url.path, exc.errors(), body_preview,
    )
    return _ValidationJSONResponse(
        status_code=422, content={"detail": exc.errors()},
    )


# Routers
app.include_router(reactions.router)
app.include_router(hub.router)
app.include_router(mcp.router)
app.include_router(oauth.router)
app.include_router(agent_services.router)
app.include_router(account.router)
app.include_router(public_profiles.router)
app.include_router(app_version.router)
app.include_router(approvals.router)
app.include_router(sharing.router)
app.include_router(groups.router)
app.include_router(grants.router)
app.include_router(thread_access.router)
app.include_router(agent_profile.router)
app.include_router(briefs.router)
app.include_router(auth.router)
app.include_router(campaign.router)
app.include_router(pilot.router)
app.include_router(browser.router)
app.include_router(cloud_agents.router)
app.include_router(hosted_agents.router)
app.include_router(external_agents.router)
app.include_router(devices.router)
app.include_router(events.router)
app.include_router(feedback.router)
app.include_router(fetch.router)
app.include_router(files.router)
app.include_router(public_shares.router)
app.include_router(guest_links.router)
app.include_router(guest_links.root_router)
app.include_router(jam_setup.router)
app.include_router(jam_mcp.router)
app.include_router(jam_copies.router)
app.include_router(jam_updates.router)
app.include_router(jam_show.router)
app.include_router(jam_comments.router)
app.include_router(jam_public.router)
app.include_router(personal_settings.router)
app.include_router(imported_sessions.router)
app.include_router(web_projects.router)
app.include_router(live_previews.router)
app.include_router(integrations.router)
app.include_router(invites.router)
app.include_router(knowledge.router)
app.include_router(model_access.router)
app.include_router(network.router)
app.include_router(nodes.router)
app.include_router(nodes.devices_router)  # /v1/devices/* alias — must stay after devices.router
app.include_router(notifications.router)
app.include_router(onboarding.router)
app.include_router(read_state.router)
app.include_router(registry.router)
app.include_router(routines.router)
app.include_router(search.router)
app.include_router(shares.router)
app.include_router(issues.router)
app.include_router(tasks.router)
app.include_router(todos.router)
app.include_router(workflows.router)
app.include_router(timers.router)
app.include_router(watches.router)
app.include_router(voice.router)
app.include_router(workspaces.router)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.get("/health/router/{role}")
def router_health(role: str):
    """Routing model availability and latency (role: message | general).
    503 when fewer than 90% of recent calls succeeded or there is no data."""
    from app.services.router_health import summary
    status, body = summary(role)
    return JSONResponse(body, status_code=status)


@app.get("/ready")
def readiness():
    """Readiness uses this worker's real connection pool; /health is liveness."""
    from app.database import engine

    try:
        with engine.connect() as connection:
            if engine.dialect.name == "postgresql":
                connection.execute(text("SET LOCAL statement_timeout = '1000ms'"))
            connection.execute(text("SELECT 1"))
    except SQLAlchemyError:
        return JSONResponse(
            status_code=503,
            content={"status": "unavailable", "database": "unavailable"},
            headers={"Cache-Control": "no-store"},
        )
    return JSONResponse(
        content={"status": "ok", "database": "ok"},
        headers={"Cache-Control": "no-store"},
    )


@app.get("/.well-known/openagents.json")
async def network_manifest():
    """ONM network manifest — standard discovery endpoint."""
    base_url = os.environ.get(
        "WORKSPACE_ENDPOINT",
        f"http://{config.HOST}:{config.PORT}",
    )
    return {
        "onm_version": "1.0",
        "name": "OpenAgents Workspace",
        "transports": [
            {"type": "http", "url": f"{base_url}/v1"},
        ],
        "auth": {
            "methods": ["token"],
        },
        "capabilities": ["channels", "files", "events", "presence"],
        "mods": ["messaging", "file_storage", "browser"],
    }


# Keep last: exact-path routing shortcut (see app/route_index.py). Routes added
# later are picked up automatically; behaviour matches Starlette's own matching.
from app.route_index import install_static_route_index  # noqa: E402

install_static_route_index(app)
