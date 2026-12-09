"""Live jams (hosted): a published jam whose agent posts on a schedule.

The owner of a published jam says what to post and when ("every day at 9: today's top
AI news"). At each time the jam's cloud copy runs that instruction on the owner's
credits and its reply is posted in the jam, where every visitor reads it. A fork takes
the agent and the files, never the conversation, so it gets none of these posts.

No table of its own. The schedule is a row of `routines` whose `channel_name` is
`jam-live:<the jam's channel>`: the scheduler claims it like any routine (one server
fires each time) and hands it to `fire` here instead of posting a routine message. Each
time is a `JamCopyRun` whose `trigger_event_id` is `live:<routine id>:<time>`, so a run
says by itself that it was a live post, and of which schedule.
"""
import logging
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.models import Channel, RoutineRecord, Workspace
from app.services import guest_links as svc

logger = logging.getLogger(__name__)

MARK = "jam-live:"
RUN_MARK = "live:"
NAME = "Live updates"
MIN_INTERVAL_MINUTES = 60          # each post is paid by the owner: hourly at most
MAX_INSTRUCTION = 2000
STOP_AFTER_FAILURES = 3            # that many failed posts in a row stop the schedule
FRESH_DAYS = 7                     # how long a live post keeps a jam up in the feed
_FAILED = ("failed", "timeout", "out_of_credits", "refused")


def min_interval_minutes(workspace, default: int = 1) -> int:
    """How often a routine may run in this workspace, at the most: once an hour in a jam
    (whoever sets it: the owner, a guest's agent, the jam's own agent), `default` elsewhere,
    including a jam its owner made a full workspace."""
    return MIN_INTERVAL_MINUTES if workspace is not None and svc.is_room(workspace) else default


def ran_too_recently(workspace, routine) -> bool:
    """"Run now" in a jam is held to the same pace: not within an hour of the last run."""
    if min_interval_minutes(workspace, 0) == 0 or routine.last_fired_at is None:
        return False
    return datetime.now(timezone.utc) - svc._aware(routine.last_fired_at) < timedelta(minutes=MIN_INTERVAL_MINUTES)


def is_live_routine(channel_name: Optional[str]) -> bool:
    return (channel_name or "").startswith(MARK)


def is_live_run(run) -> bool:
    return (getattr(run, "trigger_event_id", None) or "").startswith(RUN_MARK)


def _iso(dt) -> Optional[str]:
    return svc._aware(dt).isoformat() if dt else None


def _routine(db, workspace, channel) -> Optional[RoutineRecord]:
    return db.execute(select(RoutineRecord).where(
        RoutineRecord.workspace_id == str(workspace.id), RoutineRecord.channel_name == MARK + channel.name,
        RoutineRecord.status != "cancelled").order_by(RoutineRecord.created_at.desc())).scalars().first()


def _runs(db, routine: RoutineRecord, limit: int) -> list:
    from app.services.jam_cloud import copies
    from app.services.jam_cloud.models import JamCopyRun
    if not copies.ensure_tables(db):
        return []
    return db.execute(select(JamCopyRun).where(
        JamCopyRun.workspace_id == str(routine.workspace_id), JamCopyRun.trigger_event_id.like(f"{RUN_MARK}{routine.id}:%"))
        .order_by(JamCopyRun.created_at.desc(), JamCopyRun.id.desc()).limit(limit)).scalars().all()


def _schedule(routine: RoutineRecord) -> dict:
    if routine.schedule_interval_minutes:
        return {"type": "interval", "intervalMinutes": routine.schedule_interval_minutes}
    return {"type": "daily", "hour": routine.schedule_hour, "minute": routine.schedule_minute, "days": routine.schedule_days}


def last_posts(db, workspace_ids: list) -> dict:
    """{workspace id: when its newest live post was made} for these jams."""
    from app.services.jam_cloud import copies
    from app.services.jam_cloud.models import JamCopyRun
    ids = [str(i) for i in workspace_ids]
    if not ids or not copies.ensure_tables(db):
        return {}
    return dict(db.execute(select(JamCopyRun.workspace_id, func.max(JamCopyRun.finished_at)).where(
        JamCopyRun.workspace_id.in_(ids), JamCopyRun.trigger_event_id.like(f"{RUN_MARK}%"), JamCopyRun.state == "done")
        .group_by(JamCopyRun.workspace_id)).all())


def live_ids(db, workspace_ids: list) -> set:
    """Which of these jams have a schedule that is on."""
    ids = [str(i) for i in workspace_ids]
    if not ids:
        return set()
    return {str(i) for i in db.execute(select(RoutineRecord.workspace_id).where(
        RoutineRecord.workspace_id.in_(ids), RoutineRecord.channel_name.like(f"{MARK}%"), RoutineRecord.status == "active")).scalars()}


def owner_view(db, workspace, channel) -> Optional[dict]:
    """The schedule as its owner set it, and how the last post went. None: never set."""
    routine = _routine(db, workspace, channel)
    if routine is None:
        return None
    runs = _runs(db, routine, STOP_AFTER_FAILURES)
    last = runs[0] if runs else None
    return {"on": routine.status == "active", "instruction": routine.message, "schedule": _schedule(routine),
            "nextAt": _iso(routine.next_fires_at) if routine.status == "active" else None,
            "lastAt": _iso(last.finished_at or last.created_at) if last is not None else None,
            "lastStatus": last.state if last is not None else None,
            # Why it stopped by itself, in the provider's words (out of credits, …).
            "stopped": bool(routine.status != "active" and last is not None and last.state in _FAILED),
            "lastError": (last.error or None) if last is not None and last.state in _FAILED else None}


def public_view(db, workspace, channel) -> Optional[dict]:
    """What a visitor may know: that the jam posts by itself, how often, and when it last did.
    Never the instruction."""
    routine = _routine(db, workspace, channel)
    if routine is None or routine.status != "active":
        return None
    return {"schedule": _schedule(routine), "nextAt": _iso(routine.next_fires_at),
            "lastAt": _iso(last_posts(db, [workspace.id]).get(str(workspace.id)))}


def set_live(db, workspace, channel, on: bool, instruction: Optional[str] = None, schedule: Optional[dict] = None) -> None:
    """The owner turns scheduled posts on (with what to post and when) or off."""
    from app.routers.routines import _compute_next_fires_at
    from app.services import jam_fork
    current = _routine(db, workspace, channel)
    if not on:
        if current is not None and current.status == "active":
            current.status = "paused"
            db.commit()
        return
    if not jam_fork.is_published(workspace):
        raise svc.LinkError(409, "Publish the jam first: scheduled posts are for a public jam.")
    copy = jam_fork._copy(db, workspace, channel)
    if copy is None:
        raise svc.LinkError(409, "Scheduled posts need the jam's agent to run in the cloud.")
    from app.services import jam_public
    if jam_public._owner_user(db, workspace) is None:
        raise svc.LinkError(409, "Sign in to turn on scheduled posts: each post runs on your credits.")
    text = (instruction if instruction is not None else (current.message if current is not None else "")).strip()
    if not text:
        raise svc.LinkError(400, "Say what the agent should post.")
    if len(text) > MAX_INSTRUCTION:
        raise svc.LinkError(400, f"Keep the instruction under {MAX_INSTRUCTION} characters.")
    plan = schedule or (_schedule(current) if current is not None else {"type": "daily", "hour": 9, "minute": 0, "days": None})
    hour = minute = days = interval = None
    if plan.get("type") == "interval":
        try:
            interval = int(plan.get("intervalMinutes"))
        except (TypeError, ValueError):
            raise svc.LinkError(400, "Choose how often to post.")
        if not MIN_INTERVAL_MINUTES <= interval <= 1440:
            raise svc.LinkError(400, "Scheduled posts run once an hour at most, and once a day at least.")
    else:
        try:
            hour, minute = int(plan.get("hour")), int(plan.get("minute") or 0)
        except (TypeError, ValueError):
            raise svc.LinkError(400, "Choose a time of day.")
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            raise svc.LinkError(400, "Choose a time of day.")
        picked = plan.get("days")
        if picked is not None:
            days = sorted({int(d) for d in picked if isinstance(d, int) and 0 <= d <= 6})
            if not days:
                raise svc.LinkError(400, "Choose at least one day.")
            if len(days) == 7:
                days = None
    # A new row each time it is set: earlier failures belong to the earlier schedule.
    if current is not None:
        current.status = "cancelled"
    db.add(RoutineRecord(
        workspace_id=str(workspace.id), channel_name=MARK + channel.name, source_channel_name=channel.name,
        created_by=f"openagents:{copy.agent_name}", name=NAME, message=text,
        schedule_hour=hour, schedule_minute=minute, schedule_days=days, schedule_interval_minutes=interval,
        next_fires_at=_compute_next_fires_at(hour, minute, days, interval), status="active"))
    db.commit()


def stop(db, workspace, channel) -> None:
    """The jam is no longer public: it stops posting (not committed here)."""
    routine = _routine(db, workspace, channel)
    if routine is not None and routine.status == "active":
        routine.status = "paused"


def cloud_copy_of(db, workspace, agent_name: str):
    """The jam's cloud copy when `agent_name` is it: a routine set for that agent (through the
    routines API, or before the agent moved to the cloud) has nobody listening on a computer,
    so the scheduler hands it here like a scheduled post. None for any other agent or workspace."""
    if workspace is None or not svc.is_room(workspace):
        return None
    from app.services.jam_cloud import copies
    copy = copies.for_agent(db, workspace.id, agent_name)
    if copy is None:
        return None
    found = copies.cloud_copy_for(db, workspace.id, copy.channel_name)
    return found if found is not None and found.id == copy.id else None


def _routine_prompt(routine: RoutineRecord) -> str:
    task = "\n\n".join(part.strip() for part in (routine.context or "", routine.message or "") if part and part.strip())
    return (f"This is the routine \"{routine.name}\", which the jam's owner set to run on a schedule. Nobody is asking right now: "
            "your reply is posted in the jam for the people in it.\n\n"
            f"The task, in the owner's words:\n{task}\n\n"
            "Write the result itself, with no preamble about being scheduled. Your earlier runs are in the conversation: "
            "don't repeat them. If there is nothing new to report, say so in one line.")


def _prompt(instruction: str) -> str:
    return ("This is a scheduled post for a published jam. Nobody is asking right now: your reply is posted in the jam "
            "and read by its visitors.\n\n"
            f"What to post, in the owner's words:\n{instruction}\n\n"
            "Write the post itself, ready to read, with no preamble about being scheduled. Your earlier posts are in the "
            "conversation: don't repeat them. If there is nothing new to say, say so in one line.")


def fire(db, routine_id: str) -> str:
    """One scheduled time of a live jam (the scheduler already claimed it). Returns what happened."""
    from app.services import jam_fork, jam_public
    from app.services.jam_cloud import copies
    from app.services.jam_cloud.models import JamCopyRun
    routine = db.get(RoutineRecord, routine_id)
    if routine is None or routine.status != "active":
        return "gone"
    scheduled_post = is_live_routine(routine.channel_name)

    def halt(why: str) -> str:
        routine.status = "paused"
        db.commit()
        logger.info("live jam %s: stopped (%s)", routine.workspace_id, why)
        return "stopped"

    workspace = db.get(Workspace, routine.workspace_id)
    if workspace is None or workspace.status != "active":
        return halt("no jam")
    if scheduled_post:
        channel = db.execute(select(Channel).where(
            Channel.workspace_id == routine.workspace_id, Channel.name == routine.channel_name[len(MARK):])).scalar_one_or_none()
        if channel is None or not jam_fork.is_published(workspace):
            return halt("not published")
        copy = jam_fork._copy(db, workspace, channel)
    else:
        # An ordinary routine set for the jam's cloud copy: it runs in the jam's thread, public or not.
        copy = cloud_copy_of(db, workspace, (routine.created_by or "").replace("openagents:", ""))
    owner = jam_public._owner_user(db, workspace)
    if copy is None or owner is None:
        return halt("no cloud copy or no owner account")
    if not copies.enabled() or copy.status != "ready":
        return "skipped"   # switched off or being set up: the next time may find it ready
    recent = _runs(db, routine, STOP_AFTER_FAILURES)
    if any(r.state in copies.ACTIVE for r in recent):
        return "busy"      # the last post is still being written
    if len(recent) >= STOP_AFTER_FAILURES and all(r.state in _FAILED for r in recent):
        return halt("the last posts all failed")
    payer = copies.payer_for(owner)
    now = datetime.now(timezone.utc)
    run = JamCopyRun(copy_id=copy.id, workspace_id=copy.workspace_id, channel_name=copy.channel_name, kind="request",
                     trigger_event_id=f"{RUN_MARK}{routine.id}:{int(now.timestamp())}", payer_user_id=payer["user_id"],
                     payer_email=payer["email"], payer_name=payer["name"], state="waiting",
                     job={"text": _prompt(routine.message) if scheduled_post else _routine_prompt(routine),
                          "sender": payer["name"], "payer": payer})
    db.add(run)
    routine.last_fired_at = now
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        return "busy"
    copies._advance(db, copy)
    return "started"


def fresh_since() -> datetime:
    return datetime.now(timezone.utc) - timedelta(days=FRESH_DAYS)
