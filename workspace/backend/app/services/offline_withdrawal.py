"""Take back requests that are still waiting on an offline agent.

A message routed to an agent whose connector is offline (a closed laptop, a
dead daemon) waits in the event stream. The connector picks it up when it is
back and runs it as if it had just been sent; only messages older than the
connector's replay limit (STALE_MESSAGE_MAX_AGE_MS, one hour) are skipped. By
then the person may have handed the work to another agent or pressed Stop, and
two agents end up doing the same job, interleaved in one thread.

Two explicit moves take such a request back from the offline agent:

* **Stop** on that agent in the thread. The agent cannot acknowledge a stop
  while it is offline, so the server withdraws everything waiting for it there.
* **Handing one request over.** A person replies to their earlier request and
  @mentions another agent. That one request is withdrawn from the offline
  agent once the new agent really gets it: straight away, or when an approval
  lets the new agent start. If the offline agent comes back and picks the
  request up while the approval waits, the approved agent does not start on
  it, so the two never do the same job; a notice says so.

A plain @mention of another agent withdraws nothing. Asking two agents for two
things is ordinary parallel work, and the server cannot tell "B instead of A"
from "B as well". When the offline agent still holds requests from that person
in the thread, a notice says so: they will run when it reconnects unless the
person hands them over by reply.

Withdrawing removes the agent from the message's ``target_agents``, so its next
poll never returns it, whatever connector version it runs. The message itself
stays in the thread; ``metadata.withdrawn_from`` records who it was taken from,
when and why. A system notice in the thread says what was withdrawn.

A request is withdrawn only while it is provably not started: the agent is
offline, has posted nothing in the thread since the request, and its last
heartbeat did not report the thread busy. The notices its connector posts by
itself ("Skipped 3 message(s)...") are not the agent at work and do not count.
"""
from __future__ import annotations

import logging
import time
from typing import Iterable, Iterator, List, Optional

from sqlalchemy import Text, and_, cast, func, or_, select

from app.models import ApprovalRequest, EventRecord, WorkspaceMember

logger = logging.getLogger(__name__)

MESSAGE_POSTED = "workspace.message.posted"
NO_RESPONSE = "__no_response__"
NOTICE_SOURCE = "system:workspace"

# Same horizon as the connector's replay limit: an agent that is back skips what
# is older, so the thread is not searched further. The one request a person
# hands over is taken back however old it is (see _still_holds).
PENDING_WINDOW_MS = 60 * 60 * 1000
# Rows read per query while walking the window. The walk covers the whole
# window, so a busy thread never hides an older request behind newer chatter.
_PAGE = 200


def _member(db, workspace_id, agent_name: str) -> Optional[WorkspaceMember]:
    return db.execute(select(WorkspaceMember).where(
        WorkspaceMember.workspace_id == workspace_id,
        WorkspaceMember.agent_name == agent_name,
    )).scalar_one_or_none()


def _offline(member: Optional[WorkspaceMember]) -> bool:
    from app.mods.workspace_mod import _member_is_online
    return member is not None and (member.status or "") != "removed" and not _member_is_online(member)


def _is_notice():
    """SQL: the connector posted this by itself (BaseAdapter._postNotice), not the agent at work.

    Compared as text: agents write this metadata themselves, and casting an
    odd value to a boolean is an error on Postgres. SQLite reads true as 1."""
    return func.coalesce(cast(EventRecord.metadata_["notice"].as_string(), Text), "").in_(("true", "1"))


def _last_post_at(db, workspace_id, channel_name: str, agent_name: str) -> int:
    """When the agent last posted anything of its own (a step, a status, a reply) in the thread."""
    return db.execute(select(func.max(EventRecord.timestamp)).where(
        EventRecord.network_id == workspace_id,
        EventRecord.target == f"channel/{channel_name}",
        EventRecord.source == f"openagents:{agent_name}",
        ~_is_notice(),
    )).scalar() or 0


def _targets(row) -> List[str]:
    return [t for t in ((row.metadata_ or {}).get("target_agents") or []) if t != NO_RESPONSE]


def _requests_between(db, workspace_id, channel_name: str, *, after_ts: int, before_ts: int,
                      source: Optional[str] = None) -> Iterator[EventRecord]:
    """Every chat message a person or agent posted in the thread between the two
    times, newest first, read page by page down to ``after_ts``."""
    conditions = [
        EventRecord.network_id == workspace_id,
        EventRecord.type == MESSAGE_POSTED,
        EventRecord.target == f"channel/{channel_name}",
        EventRecord.timestamp < before_ts,
        EventRecord.timestamp > after_ts,
        func.coalesce(EventRecord.payload["message_type"].as_string(), "chat") == "chat",
        func.coalesce(EventRecord.metadata_["recalled"].as_boolean(), False).is_(False),
        (EventRecord.source == source) if source else
        (EventRecord.source.like("human:%") | EventRecord.source.like("openagents:%")),
    ]
    last = None
    while True:
        query = select(EventRecord).where(*conditions)
        if last is not None:
            query = query.where(or_(
                EventRecord.timestamp < last.timestamp,
                and_(EventRecord.timestamp == last.timestamp, EventRecord.id < last.id),
            ))
        rows = db.execute(query.order_by(EventRecord.timestamp.desc(), EventRecord.id.desc())
                          .limit(_PAGE)).scalars().all()
        yield from rows
        if len(rows) < _PAGE:
            return
        last = rows[-1]


def _waiting_for(db, workspace, channel, agent_name: str, *, before_ts: int,
                 source: Optional[str] = None) -> List[EventRecord]:
    """Chat messages in the thread routed to the agent that it has not started, oldest first."""
    member = _member(db, workspace.id, agent_name)
    if not _offline(member):
        return []
    if channel.name in (member.busy_channels or []):
        return []
    started = _last_post_at(db, workspace.id, channel.name, agent_name)
    waiting = [
        row for row in _requests_between(
            db, workspace.id, channel.name, before_ts=before_ts, source=source,
            after_ts=max(started, before_ts - PENDING_WINDOW_MS))
        # Re-checked here too: the JSON filters above are an optimisation.
        if (row.payload or {}).get("message_type", "chat") == "chat"
        and not (row.metadata_ or {}).get("recalled")
        and agent_name in _targets(row)
    ]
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


def _names(names: Iterable[str]) -> str:
    return ", ".join(sorted(names))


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


def _replied_request(db, workspace, channel, event) -> Optional[EventRecord]:
    """The person's own earlier request in this thread that the message replies to."""
    reply = (event.metadata or {}).get("reply_to") or {}
    message_id = reply.get("message_id") if isinstance(reply, dict) else None
    if not isinstance(message_id, str) or not message_id:
        return None
    row = db.get(EventRecord, message_id)
    if (row is None or str(row.network_id) != str(workspace.id) or row.type != MESSAGE_POSTED
            or row.target != f"channel/{channel.name}" or row.source != event.source):
        return None
    return row


def _already_told(db, workspace, channel, agent_name: str, ids: Iterable[str], since: int) -> bool:
    """A notice in the thread since ``since`` already named each of these waiting requests."""
    ids = set(ids)
    if not ids:
        return True
    told = set()
    for meta in db.execute(select(EventRecord.metadata_).where(
        EventRecord.network_id == workspace.id,
        EventRecord.type == MESSAGE_POSTED,
        EventRecord.target == f"channel/{channel.name}",
        EventRecord.source == NOTICE_SOURCE,
        EventRecord.timestamp > since,
        EventRecord.metadata_["agent"].as_string() == agent_name,
    )).scalars():
        told.update((meta or {}).get("pending_message_ids") or [])
    return ids <= told


def _acted_on(db, workspace, channel, agent_name: str, row) -> bool:
    """The agent answered this request, or was at work in the thread while its
    connector would still have accepted it.

    Later posts say nothing about it: past the replay limit the connector skips
    the request, and what follows is that skip's own notice or other work."""
    return db.execute(select(EventRecord.id).where(
        EventRecord.network_id == workspace.id,
        EventRecord.type == MESSAGE_POSTED,
        EventRecord.target == f"channel/{channel.name}",
        EventRecord.source == f"openagents:{agent_name}",
        EventRecord.timestamp > row.timestamp,
        or_(
            EventRecord.metadata_["in_reply_to"].as_string() == row.id,
            and_(EventRecord.timestamp <= row.timestamp + PENDING_WINDOW_MS, ~_is_notice()),
        ),
    ).limit(1)).first() is not None


def _picked_up(db, workspace, channel, agent_name: str, row, now_ts: int) -> bool:
    """The agent has run, or is about to run, this request it still holds."""
    if agent_name not in _targets(row):
        return False  # withdrawn meanwhile (Stop)
    member = _member(db, workspace.id, agent_name)
    if member is None or (member.status or "") == "removed":
        return False
    if _acted_on(db, workspace, channel, agent_name, row):
        return True
    if now_ts - row.timestamp > PENDING_WINDOW_MS:
        return False  # its connector skips requests this old
    # Online, its next poll returns it; a thread reported busy is running.
    return not _offline(member) or channel.name in (member.busy_channels or [])


def _still_holds(db, workspace, channel, agent_name: str, row) -> bool:
    """The agent is offline and has not started this request.

    However old it is: the connector applies its replay limit to the first page
    it reads when it is back, so an old request further down would still run.
    _acted_on says whether it was started, as in _picked_up, so that a request
    does not count as untouched there and as started here."""
    member = _member(db, workspace.id, agent_name)
    return (_offline(member) and channel.name not in (member.busy_channels or [])
            and agent_name in _targets(row)
            and (row.payload or {}).get("message_type", "chat") == "chat"
            and not (row.metadata_ or {}).get("recalled")
            and not _acted_on(db, workspace, channel, agent_name, row))


def _awaiting_approval(db, workspace, channel, event, names: Iterable[str]) -> List[ApprovalRequest]:
    """The approvals that agents wait for before they start on this very message."""
    names = [n for n in names if n]
    if not names:
        return []
    rows = db.execute(select(ApprovalRequest).where(
        ApprovalRequest.workspace_id == str(workspace.id),
        ApprovalRequest.channel_name == channel.name,
        ApprovalRequest.requested_by.in_(names),
        ApprovalRequest.status == "pending",
    )).scalars().all()
    return [r for r in rows if (r.policy_requirements or {}).get("trigger_event_id") == event.id]


def _record_handover(approvals: Iterable[ApprovalRequest], request_id: str, agent_name: str) -> None:
    """Note on each approval that it hands this request over from the agent.

    Kept on the approval, not read back from the thread's notices: a later
    approval for a reply to the same request may ask for something else, and
    must not inherit this one's hand-over."""
    for approval in approvals:
        policy = dict(approval.policy_requirements or {})
        holders = (policy.get("handover") or {}).get("from") or []
        policy["handover"] = {"request_id": request_id, "from": [*holders, agent_name]}
        approval.policy_requirements = policy  # reassigned so the JSON column is written back


def review_handover(db, workspace, channel, event, *, mentioned: Iterable[str],
                    on_approval: bool = False, handover: Optional[dict] = None) -> int:
    """A person @mentioned agents in the thread. Settle what offline agents
    still hold from them; returns how many requests were withdrawn.

    ``event.metadata["target_agents"]`` must already be final (after the
    approval gate): it lists who starts on this message now. A reply to one of
    the person's earlier requests hands that request over and withdraws it
    from the offline agent, if someone starts on the reply now. When the start
    waits for an approval, the request stays until then, and the approved
    message comes back here with ``on_approval`` and the ``handover`` recorded
    on that approval. If the offline agent picked the request up in between,
    the approved agent is not started on it after all (``target_agents``
    becomes no-response). An approval without a hand-over always starts its
    agent. Other waiting requests are only pointed out, never withdrawn.
    """
    sender = event.source or ""
    mentioned = {n for n in mentioned if n and n != NO_RESPONSE}
    if not sender.startswith("human:") or not mentioned:
        return 0
    from app.mods.workspace_mod import _post_system_notice
    routed = [t for t in ((event.metadata or {}).get("target_agents") or []) if t != NO_RESPONSE]
    addressed = mentioned | set(routed)
    since = event.timestamp - PENDING_WINDOW_MS
    original = _replied_request(db, workspace, channel, event)
    awaiting = _awaiting_approval(db, workspace, channel, event, mentioned - set(routed)) if original else []

    if (on_approval and original is not None and routed
            and (handover or {}).get("request_id") == original.id):
        # While the approval waited, the agent the request was handed away
        # from took it after all: starting the approved one now would have
        # both do the same job.
        taken = [name for name in _targets(original) if name not in addressed
                 and name in (handover.get("from") or [])
                 and _picked_up(db, workspace, channel, name, original, event.timestamp)]
        if taken:
            event.metadata["target_agents"] = [NO_RESPONSE]
            event.metadata["handover_taken_by"] = taken
            to = _names(routed)
            logger.info("offline_withdrawal: %s picked up the request handed to %s in %s before approval",
                        _names(taken), to, channel.name)
            _post_system_notice(
                db, workspace, channel.name,
                f"ℹ️ {_names(taken)} picked up the request you replied to before {to} "
                f"was approved, so {to} was not started on it, to keep both from doing the same work. "
                f"Mention {to} again if you still want {to} on it.",
                notice="offline_agent_handover_taken",
                extra={"agent": taken[0], "handed_to": sorted(routed),
                       "withdrawn_message_ids": [], "pending_message_ids": []},
            )
            return 0

    candidates = []
    for name in [*(_targets(original) if original else []),
                 *(p.agent_name for p in (channel.participants or []))]:
        if name != NO_RESPONSE and name not in addressed and name not in candidates:
            candidates.append(name)

    total = 0
    for agent_name in candidates:
        waiting = _waiting_for(db, workspace, channel, agent_name, before_ts=event.timestamp, source=sender)
        handed = [original] if original is not None and _still_holds(
            db, workspace, channel, agent_name, original) else []
        if not waiting and not handed:
            continue
        rest = [r for r in waiting if original is None or r.id != original.id]
        parts, kind, to = [], "offline_agent_pending", _names(routed or mentioned)
        withdrawn, deferred = [], []
        if handed and routed:
            withdrawn = handed
            total += _withdraw(withdrawn, agent_name, "handed_over", event.id)
            kind = "offline_agent_handed_over"
            parts.append(
                f"ℹ️ {agent_name} is offline. The request you replied to was handed to {to} "
                f"and withdrawn from {agent_name}, so {agent_name} will not run it when it reconnects.")
            logger.info("offline_withdrawal: reply handed a request from offline %s to %s in %s",
                        agent_name, to, channel.name)
        elif handed and awaiting:
            deferred = handed
            _record_handover(awaiting, original.id, agent_name)
            waits_for = _names({a.requested_by for a in awaiting})
            kind = "offline_agent_handover_pending"
            parts.append(
                f"ℹ️ {agent_name} is offline. The request you replied to stays with {agent_name} "
                f"until {waits_for} is approved to start it, and is withdrawn from {agent_name} then.")
        else:
            rest = waiting
        if not on_approval and rest and not _already_told(db, workspace, channel, agent_name, [r.id for r in rest], since):
            # The reply is the move to point at: an agent that never started
            # has no Stop in the thread's run strip to press.
            n = len(rest)
            lead = f"{agent_name} still has" if parts else f"ℹ️ {agent_name} is offline and still has"
            how = (f"If {to} is taking it over, reply to that request and mention {to}"
                   if n == 1 else f"To hand one of them to {to}, reply to it and mention {to}")
            parts.append(
                f"{lead} {_plural(n, 'other request' if parts else 'request')} from you waiting in "
                f"this thread, which it will run when it reconnects. {how}, and {agent_name} "
                f"will not run it.")
        else:
            rest = []
        if not parts:
            continue
        _post_system_notice(
            db, workspace, channel.name, " ".join(parts), notice=kind,
            extra={"agent": agent_name, "handed_to": sorted(routed or mentioned),
                   "withdrawn_message_ids": [r.id for r in withdrawn],
                   # What this notice told the person is still waiting, so the
                   # next message does not repeat it.
                   "pending_message_ids": [r.id for r in [*deferred, *rest]]},
        )
    return total
