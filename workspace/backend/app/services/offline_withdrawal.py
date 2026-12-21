"""Take back requests that are still waiting on an offline agent.

A message routed to an agent whose connector is offline (a closed laptop, a
dead daemon) waits in the event stream. The connector picks it up when it is
back and runs it as if it had just been sent; only messages older than the
connector's replay limit (STALE_MESSAGE_MAX_AGE_MS, one hour) are skipped. By
then the person may have handed the work to another agent or pressed Stop, and
two agents end up doing the same job, interleaved in one thread.

Two explicit moves now take such a request back from the offline agent:

* **Stop** on that agent in the thread. The agent cannot acknowledge a stop
  while it is offline, so the server withdraws what is waiting for it there.
* **Addressing other agents.** When a person @mentions other agents, the
  requests they sent earlier in the thread that only an offline agent was
  going to pick up are withdrawn from it, unless the new message names it too.
  Agents that are online keep their work: two agents asked for two things run
  side by side as before.

Withdrawing removes the agent from the message's ``target_agents``, so its next
poll never returns it, whatever connector version it runs. The message itself
stays in the thread; ``metadata.withdrawn_from`` records who it was taken from,
when and why. A system notice in the thread says what was withdrawn.

A request is withdrawn only while it is provably not started: the agent is
offline, has posted nothing in the thread since the request, and its last
heartbeat did not report the thread busy.
"""
from __future__ import annotations

import logging
import time
from typing import Iterable, List, Optional

from sqlalchemy import func, select

from app.models import EventRecord, WorkspaceMember

logger = logging.getLogger(__name__)

MESSAGE_POSTED = "workspace.message.posted"
NO_RESPONSE = "__no_response__"

# Same horizon as the connector's replay limit: anything older is skipped by
# the agent on its own, so there is nothing to take back.
PENDING_WINDOW_MS = 60 * 60 * 1000
# Bounds the scan; a thread rarely has more than a handful waiting.
_SCAN_LIMIT = 50


def _member(db, workspace_id, agent_name: str) -> Optional[WorkspaceMember]:
    return db.execute(select(WorkspaceMember).where(
        WorkspaceMember.workspace_id == workspace_id,
        WorkspaceMember.agent_name == agent_name,
    )).scalar_one_or_none()


def _offline(member: Optional[WorkspaceMember]) -> bool:
    from app.mods.workspace_mod import _member_is_online
    return member is not None and (member.status or "") != "removed" and not _member_is_online(member)


def _last_post_at(db, workspace_id, channel_name: str, agent_name: str) -> int:
    """When the agent last posted anything (a step, a status, a reply) in the thread."""
    return db.execute(select(func.max(EventRecord.timestamp)).where(
        EventRecord.network_id == workspace_id,
        EventRecord.target == f"channel/{channel_name}",
        EventRecord.source == f"openagents:{agent_name}",
    )).scalar() or 0


def _waiting_for(db, workspace, channel, agent_name: str, *, before_ts: int,
                 source: Optional[str] = None) -> List[EventRecord]:
    """Chat messages in the thread routed to the agent that it has not started."""
    member = _member(db, workspace.id, agent_name)
    if not _offline(member):
        return []
    if channel.name in (member.busy_channels or []):
        return []
    started = _last_post_at(db, workspace.id, channel.name, agent_name)
    query = select(EventRecord).where(
        EventRecord.network_id == workspace.id,
        EventRecord.type == MESSAGE_POSTED,
        EventRecord.target == f"channel/{channel.name}",
        EventRecord.timestamp < before_ts,
        EventRecord.timestamp > max(started, before_ts - PENDING_WINDOW_MS),
    )
    query = query.where(EventRecord.source == source) if source else query.where(
        EventRecord.source.like("human:%") | EventRecord.source.like("openagents:%"))
    rows = db.execute(query.order_by(EventRecord.timestamp.desc()).limit(_SCAN_LIMIT)).scalars().all()
    waiting = []
    for row in rows:
        meta = row.metadata_ or {}
        if (row.payload or {}).get("message_type", "chat") != "chat" or meta.get("recalled"):
            continue
        if agent_name in (meta.get("target_agents") or []):
            waiting.append(row)
    waiting.reverse()
    return waiting


def _withdraw(rows: Iterable[EventRecord], agent_name: str, reason: str, by_event_id: Optional[str]) -> int:
    now = int(time.time() * 1000)
    count = 0
    for row in rows:
        meta = dict(row.metadata_ or {})
        remaining = [t for t in (meta.get("target_agents") or []) if t != agent_name]
        meta["target_agents"] = remaining if [t for t in remaining if t != NO_RESPONSE] else [NO_RESPONSE]
        record = {"agent": agent_name, "reason": reason, "at": now}
        if by_event_id:
            record["by_event_id"] = by_event_id
        meta["withdrawn_from"] = [*(meta.get("withdrawn_from") or []), record]
        row.metadata_ = meta  # reassigned so the JSON column is written back
        count += 1
    return count


def _plural(n: int, word: str) -> str:
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def withdraw_on_stop(db, workspace, channel, agent_name: str, *, stop_ts: int,
                     stop_event_id: Optional[str] = None) -> int:
    """Stop pressed on an offline agent: withdraw everything waiting for it here."""
    rows = _waiting_for(db, workspace, channel, agent_name, before_ts=stop_ts)
    count = _withdraw(rows, agent_name, "stopped", stop_event_id)
    if count:
        from app.mods.workspace_mod import _post_system_notice
        logger.info("offline_withdrawal: stop withdrew %d message(s) from offline %s in %s",
                    count, agent_name, channel.name)
        _post_system_notice(
            db, workspace, channel.name,
            f"ℹ️ {agent_name} is offline, so it cannot stop by itself. "
            f"{_plural(count, 'message')} waiting for it in this thread "
            f"{'was' if count == 1 else 'were'} withdrawn and will not run when it reconnects.",
            notice="offline_agent_stopped",
            extra={"agent": agent_name, "withdrawn_message_ids": [r.id for r in rows]},
        )
    return count


def withdraw_on_handover(db, workspace, channel, event, *, addressed: Iterable[str]) -> int:
    """A person addressed other agents: withdraw their earlier requests that
    only an offline agent, not named now, was going to pick up."""
    addressed = {name for name in addressed if name and name != NO_RESPONSE}
    if not addressed or not (event.source or "").startswith("human:"):
        return 0
    from app.mods.workspace_mod import _post_system_notice
    earlier = db.execute(select(EventRecord).where(
        EventRecord.network_id == workspace.id,
        EventRecord.type == MESSAGE_POSTED,
        EventRecord.target == f"channel/{channel.name}",
        EventRecord.source == event.source,
        EventRecord.timestamp < event.timestamp,
        EventRecord.timestamp > event.timestamp - PENDING_WINDOW_MS,
    ).order_by(EventRecord.timestamp.desc()).limit(_SCAN_LIMIT)).scalars().all()
    candidates = []
    for row in earlier:
        for name in ((row.metadata_ or {}).get("target_agents") or []):
            if name != NO_RESPONSE and name not in addressed and name not in candidates:
                candidates.append(name)
    total = 0
    handed_to = ", ".join(sorted(addressed))
    for agent_name in candidates:
        rows = _waiting_for(db, workspace, channel, agent_name, before_ts=event.timestamp, source=event.source)
        count = _withdraw(rows, agent_name, "handed_over", event.id)
        if not count:
            continue
        total += count
        logger.info("offline_withdrawal: hand-over to %s withdrew %d message(s) from offline %s in %s",
                    handed_to, count, agent_name, channel.name)
        _post_system_notice(
            db, workspace, channel.name,
            f"ℹ️ {agent_name} is offline. Your earlier {_plural(count, 'request')} to it "
            f"{'was' if count == 1 else 'were'} withdrawn because you asked {handed_to}, "
            f"so {agent_name} will not run {'it' if count == 1 else 'them'} when it reconnects. "
            f"Mention {agent_name} again if it should still do that.",
            notice="offline_agent_handed_over",
            extra={"agent": agent_name, "handed_to": sorted(addressed),
                   "withdrawn_message_ids": [r.id for r in rows]},
        )
    return total
