# -*- coding: utf-8 -*-
"""Fork a thread: a new thread with the same settings, agents and history.

The copy is a snapshot. Messages are inserted directly as event rows rather
than posted through the pipeline, so nothing is routed and no agent wakes up;
agents in the fork read the copied history the same way they read any thread
they join. Later activity in either thread never reaches the other.
"""

import copy
import time
import uuid
from typing import Optional

from sqlalchemy import and_, or_, select, text
from sqlalchemy.orm import Session

from app.models import (
    Channel,
    ChannelAgentSharing,
    ChannelBrief,
    ChannelHumanMember,
    ChannelMember,
    EventRecord,
    ReadMarker,
)

# Transient rows (typing, status lines, live todo lists, approval cards) are
# not conversation; an approval card in the fork would also act on the
# original request. Decisions on approvals arrive as ordinary chat messages.
_SKIPPED_MESSAGE_TYPES = {"thinking", "status", "todos", "approval"}

FORK_TITLE_SUFFIX = " (fork)"


def _forkable(record: EventRecord) -> bool:
    payload = record.payload or {}
    if payload.get("message_type", "chat") in _SKIPPED_MESSAGE_TYPES:
        return False
    return not (record.metadata_ or {}).get("recalled")


def _remap_reply(metadata: dict, id_map: dict) -> dict:
    metadata = copy.deepcopy(metadata or {})
    if metadata.get("in_reply_to") in id_map:
        metadata["in_reply_to"] = id_map[metadata["in_reply_to"]]
    reply = metadata.get("reply_to")
    if isinstance(reply, dict) and reply.get("message_id") in id_map:
        metadata["reply_to"] = {**reply, "message_id": id_map[reply["message_id"]]}
    return metadata


def _newest_messages(db: Session, source: Channel, limit: int) -> list:
    """The newest `limit` messages of `source` that a fork copies, oldest first.

    Status lines and the other skipped rows outnumber real messages several
    times over, so the newest rows are read in batches until enough messages
    are found. This reads only the tail of the thread, which is what makes a
    limited fork of a long thread quick.
    """
    if limit <= 0:
        return []
    batch = max(limit * 3, 200)
    picked: list = []
    cursor = None
    while len(picked) < limit:
        stmt = select(EventRecord).where(
            EventRecord.network_id == source.workspace_id,
            EventRecord.target == f"channel/{source.name}",
            EventRecord.type == "workspace.message.posted",
        )
        if cursor is not None:
            stmt = stmt.where(or_(
                EventRecord.timestamp < cursor[0],
                and_(EventRecord.timestamp == cursor[0], EventRecord.id < cursor[1]),
            ))
        rows = db.execute(
            stmt.order_by(EventRecord.timestamp.desc(), EventRecord.id.desc()).limit(batch)
        ).scalars().all()
        for row in rows:
            if _forkable(row):
                picked.append(row)
                if len(picked) == limit:
                    break
        if len(rows) < batch:
            break
        cursor = (rows[-1].timestamp, rows[-1].id)
    picked.reverse()
    return picked


def _source_messages(db: Session, source: Channel) -> list:
    """Every message row of `source`, oldest first.

    A long thread's rows are spread over thousands of table pages, and most
    are not in memory for a thread nobody has open. PostgreSQL's default plan
    here (an ordered index scan; it expects a handful of rows) fetches those
    pages one at a time: 7–18 s for 2,000–8,000 rows in production, and past
    the 30 s statement limit for the longest threads, so the fork failed.
    With index scans off for this one statement it collects the pages first
    and reads them ahead in bulk, which measured 0.7–2.6 s on threads of the
    same size.
    """
    stmt = select(EventRecord).where(
        EventRecord.network_id == source.workspace_id,
        EventRecord.target == f"channel/{source.name}",
        EventRecord.type == "workspace.message.posted",
    ).order_by(EventRecord.timestamp, EventRecord.id)
    if db.get_bind().dialect.name != "postgresql":
        return db.execute(stmt).scalars().all()
    # SET LOCAL lasts until the transaction ends; put the planner back for the
    # statements that follow in this request.
    db.execute(text("SET LOCAL enable_indexscan = off"))
    records = db.execute(stmt).scalars().all()
    db.execute(text("SET LOCAL enable_indexscan = on"))
    return records


def fork_channel(db: Session, source: Channel, owner_email: str, *, title: Optional[str] = None,
                 max_messages: Optional[int] = None) -> Channel:
    """Create and flush the fork of `source`, owned by `owner_email`.

    `max_messages` copies only that many of the newest messages (0 copies
    none); None copies the whole history.
    """
    fork = Channel(
        workspace_id=source.workspace_id,
        name=f"channel-{uuid.uuid4().hex[:8]}",
        service_id=source.service_id,
        icon=source.icon,
        title=(title or "").strip() or f"{source.title or 'Untitled thread'}{FORK_TITLE_SUFFIX}",
        title_manually_set=True,
        created_by=f"human:{owner_email}",
        master_agent=source.master_agent,
        # A workflow run belongs to the thread it ran in; the fork starts idle.
        orchestration_mode="dynamic",
        response_mode=source.response_mode or "proactive",
        orchestration_instruction=source.orchestration_instruction,
        status="active",
        is_channel=False,
        # Only the person forking is in the fork, so it is theirs and private.
        visibility="private",
        owner_email=owner_email,
        participants_can_invite=bool(source.participants_can_invite),
        members_can_add_agents=bool(source.members_can_add_agents),
        director_email=owner_email,
        forked_from=source.name,
    )
    db.add(fork)
    db.flush()

    db.add(ChannelHumanMember(channel_id=fork.id, user_email=owner_email))
    for member in db.execute(select(ChannelMember).where(ChannelMember.channel_id == source.id)).scalars():
        db.add(ChannelMember(channel_id=fork.id, agent_name=member.agent_name))
    for sharing in db.execute(select(ChannelAgentSharing).where(ChannelAgentSharing.channel_id == source.id)).scalars():
        db.add(ChannelAgentSharing(channel_id=fork.id, owner_email=sharing.owner_email,
                                   enabled=sharing.enabled, mode=sharing.mode))

    brief = db.get(ChannelBrief, (source.workspace_id, source.name))
    if brief is not None:
        db.add(ChannelBrief(
            workspace_id=source.workspace_id, channel_name=fork.name, objective=brief.objective,
            owner=brief.owner, latest_result=brief.latest_result,
            open_questions=copy.deepcopy(brief.open_questions), next_step=brief.next_step,
            updated_by=brief.updated_by,
        ))

    records = (_source_messages(db, source) if max_messages is None
               else _newest_messages(db, source, max_messages))
    records = [r for r in records if _forkable(r)]
    id_map = {r.id: str(uuid.uuid4()) for r in records}
    for record in records:
        metadata = _remap_reply(record.metadata_, id_map)
        metadata["forked_from_event_id"] = record.id
        db.add(EventRecord(
            id=id_map[record.id],
            network_id=record.network_id,
            type=record.type,
            source=record.source,
            target=f"channel/{fork.name}",
            payload=copy.deepcopy(record.payload),
            metadata_=metadata,
            timestamp=record.timestamp,
            visibility=record.visibility,
        ))
    # The fork is a new thread, so it sorts by when it was made, at the top of
    # the list, not by its newest copied message next to the original.
    now_ms = int(time.time() * 1000)
    fork.last_event_at = max([now_ms] + [r.timestamp for r in records])
    if records:
        fork.forked_at_event_id = records[-1].id
        # The copied history is already read by the person who forked it.
        db.add(ReadMarker(workspace_id=source.workspace_id, user_email=owner_email,
                          session_id=fork.name, read_at=fork.last_event_at,
                          updated_at=fork.last_event_at))
    db.flush()
    return fork
