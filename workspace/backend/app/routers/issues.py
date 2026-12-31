"""Shared issues: human discussion is independent of agent execution.

Only human comments mentioning an agent already on the issue start work.
Adding participants, ordinary discussion, and linking existing work stay passive.
"""

import uuid
import re
import logging
from datetime import date, datetime, timezone
from typing import Literal, Optional

from fastapi import BackgroundTasks, APIRouter, Depends, Header, HTTPException, Query
from pydantic_core import PydanticCustomError
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.access import resolve_current_user, role_at_least, verify_workspace_access
from app.database import get_db
from app.models import (
    Channel,
    ChannelMember,
    EventRecord,
    Issue,
    IssueBoard,
    IssueComment,
    IssueThread,
    IssueAgentSharing,
    ApprovalRequest,
    NotificationRecord,
    WorkspaceMember,
    WorkspaceMembership,
    User,
    Workspace,
)
from app.response import success_response
from app.routers.network import _emit_event_blocking, _resolve_workspace
from openagents.core.onm_events import Event

router = APIRouter(prefix="/v1/issues", tags=["Issues"])
IssueStatus = Literal["open", "in_progress", "paused", "closed"]
# The default board is implicit: issues with no board_id are on it.
TEAM_BOARD = "team"


class ActorRequest(BaseModel):
    source: str = Field(default="human:user", max_length=320)
    source_name: Optional[str] = Field(default=None, max_length=240)


class CreateIssueRequest(ActorRequest):
    assignee: Optional[str] = Field(default=None, max_length=330)
    knowledge_ids: list[str] = Field(default_factory=list, max_length=100)
    file_ids: list[str] = Field(default_factory=list, max_length=100)
    title: str = Field(min_length=1, max_length=240)
    description: str = Field(default="", max_length=50000)
    channel_name: Optional[str] = None
    board_id: Optional[str] = Field(default=None, max_length=64)

    @field_validator("title", mode="before")
    @classmethod
    def title_not_blank(cls, value):
        return value.strip() if isinstance(value, str) else value


class UpdateIssueRequest(ActorRequest):
    due_date: Optional[date] = None

    @field_validator("due_date", mode="before")
    @classmethod
    def calendar_date_only(cls, value):
        if value is not None and (not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value)):
            raise PydanticCustomError("due_date_format", "Due date must be YYYY-MM-DD or null")
        return value

    knowledge_ids: Optional[list[str]] = Field(default=None, max_length=100)
    file_ids: Optional[list[str]] = Field(default=None, max_length=100)
    title: Optional[str] = Field(default=None, min_length=1, max_length=240)
    description: Optional[str] = Field(default=None, max_length=50000)
    status: Optional[IssueStatus] = None
    assignee: Optional[str] = Field(default=None, max_length=330)
    labels: Optional[list[str]] = Field(default=None, max_length=20)
    board_id: Optional[str] = Field(default=None, max_length=64)

    @field_validator("labels")
    @classmethod
    def clean_labels(cls, values):
        if values is None:
            return values
        result = []
        for value in values:
            value = value.strip()
            if not value or len(value) > 40:
                raise PydanticCustomError("label_length", "Labels must be between 1 and 40 characters")
            if value.casefold() not in {item.casefold() for item in result}:
                result.append(value)
        return result

    @field_validator("title", mode="before")
    @classmethod
    def title_not_blank(cls, value):
        return value.strip() if isinstance(value, str) else value


class CommentRequest(ActorRequest):
    knowledge_ids: list[str] = Field(default_factory=list, max_length=100)
    file_ids: list[str] = Field(default_factory=list, max_length=20)
    content: str = Field(default="", max_length=50000)
    source_event_id: Optional[str] = None
    reply_to_event_id: Optional[str] = None


class LinkThreadRequest(ActorRequest):
    channel_name: str


class BoardRequest(BaseModel):
    name: str = Field(min_length=1, max_length=60)

    @field_validator("name", mode="before")
    @classmethod
    def name_not_blank(cls, value):
        return " ".join(value.split()) if isinstance(value, str) else value


class ParticipantRequest(BaseModel):
    kind: Literal["human", "agent"]
    id: str = Field(min_length=1, max_length=320)


class AddParticipantsRequest(BaseModel):
    participants: list[ParticipantRequest] = Field(min_length=1, max_length=100)


def _access(network, db, token, authorization, write=False):
    workspace = _resolve_workspace(db, network)
    if not workspace:
        raise HTTPException(404, "Workspace not found")
    if not verify_workspace_access(
        workspace, token, authorization, db, min_role="member" if write else None
    ):
        raise HTTPException(
            403, "You do not have access to this action in this workspace"
        )
    return workspace


def _issue(db, workspace, issue_id, lock=False):
    # Links use the per-workspace number (/issues/42); the id works everywhere.
    match = (
        Issue.number == int(issue_id)
        if re.fullmatch(r"[0-9]{1,9}", issue_id)
        else Issue.id == issue_id
    )
    query = select(Issue).where(Issue.workspace_id == workspace.id, match)
    if lock:
        query = query.with_for_update()
    issue = db.execute(query).scalar_one_or_none()
    if not issue:
        raise HTTPException(404, "Issue not found")
    return issue


def _board_id(db, workspace, board):
    """API board reference → stored board_id (None for the Team issues board)."""
    if not board or board == TEAM_BOARD:
        return None
    found = db.execute(select(IssueBoard.id).where(
        IssueBoard.workspace_id == workspace.id, IssueBoard.id == board,
    )).scalar_one_or_none()
    if not found:
        raise HTTPException(404, "Issue board not found")
    return found


def _actor(db, authorization, source, source_name=None):
    # A verified human identity wins over client-provided attribution. Machine
    # tokens remain trusted, as elsewhere in the workspace API.
    user = resolve_current_user(db, authorization)
    if user:
        return f"human:{user.email}", getattr(user, "display_name", None) or user.email
    if (
        not source.startswith(("human:", "openagents:"))
        or not source.split(":", 1)[1].strip()
    ):
        raise HTTPException(422, "Source must identify a human or agent")
    return source, (source_name or "").strip() or source.split(":", 1)[1]


def _iso(value):
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


def _resolve_assignee(db, workspace, actor, assignee):
    if not assignee:
        return None, None
    kind, _, identifier = assignee.partition(":")
    if kind == "human":
        member = db.execute(select(User).join(WorkspaceMembership).where(
            WorkspaceMembership.workspace_id == workspace.id,
            func.lower(User.email) == identifier.lower(),
        )).scalar_one_or_none()
        if member is None:
            raise HTTPException(422, "Choose a workspace member")
        assignee = f"human:{member.email.lower()}"
    else:
        raise HTTPException(422, "Issue assignees must be human workspace members. Mention an agent in the discussion to request work.")
    return assignee, member.display_name or identifier


def _validate_context(db, workspace, viewer, knowledge_ids, file_ids):
    from app.models import KnowledgeEntry, FileRecord
    from app.services.access_model import can_read_knowledge, can_read_file, can_manage, resource_for_file
    knowledge_ids, file_ids = list(dict.fromkeys(knowledge_ids)), list(dict.fromkeys(file_ids))
    for kind, ids, model, readable in (("knowledge", knowledge_ids, KnowledgeEntry, can_read_knowledge), ("file", file_ids, FileRecord, can_read_file)):
        rows = db.execute(select(model).where(model.workspace_id == workspace.id, model.id.in_(ids), model.status == "active")).scalars().all() if ids else []
        if len(rows) != len(ids) or any(not readable(db, str(workspace.id), viewer, row) for row in rows):
            raise HTTPException(404, f"Selected {kind} is unavailable")
        if kind == "file":
            for record in rows:
                # Issues are workspace-wide. Attaching a file deliberately shares
                # it with that audience, but requires the right to share it.
                if record.visibility not in ("public", "workspace", "team"):
                    if not can_manage(db, viewer, resource_for_file(record), str(workspace.id)):
                        raise HTTPException(403, "You cannot share this attachment with the issue")
                    record.visibility = "public"
    return knowledge_ids, file_ids


def _context_metadata(db, workspace, viewer, issue):
    from app.models import KnowledgeEntry, FileRecord
    from app.services.access_model import can_read_knowledge, can_read_file
    files = db.execute(select(FileRecord).where(FileRecord.workspace_id == workspace.id, FileRecord.id.in_(issue.file_ids or []), FileRecord.status == "active")).scalars().all()
    knowledge = db.execute(select(KnowledgeEntry).where(KnowledgeEntry.workspace_id == workspace.id, KnowledgeEntry.id.in_(issue.knowledge_ids or []), KnowledgeEntry.status == "active")).scalars().all()
    return {
        "attachments": [{"file_id": f.id, "filename": f.filename, "content_type": f.content_type, "size": f.size} for f in files if can_read_file(db, str(workspace.id), viewer, f)],
        "knowledge": [{"id": k.id, "title": k.title} for k in knowledge if can_read_knowledge(db, str(workspace.id), viewer, k)],
    }


def _serialize(issue):
    return {
        key: getattr(issue, key)
        for key in (
            "id",
            "number",
            "title",
            "description",
            "status",
            "assignee",
            "assignee_name",
            "labels",
            "knowledge_ids",
            "file_ids",
            "created_by",
            "created_by_name",
            "participants",
        )
    } | {
        "board_id": issue.board_id or TEAM_BOARD,
        "due_date": issue.due_date.isoformat() if issue.due_date else None,
        "created_at": _iso(issue.created_at),
        "updated_at": _iso(issue.updated_at),
    }


def _comment(comment):
    return {
        key: getattr(comment, key)
        for key in ("id", "author", "author_name", "content", "kind", "source_event_id")
    } | {
        "file_ids": comment.file_ids or [],
        "created_at": _iso(comment.created_at),
    }


def _attach_comment_files(db, workspace, viewer, discussion):
    from app.models import FileRecord
    from app.services.access_model import can_read_file
    ids = {i for item in discussion for i in item.get("file_ids") or []}
    if not ids:
        return
    files = {f.id: f for f in db.execute(select(FileRecord).where(
        FileRecord.workspace_id == workspace.id, FileRecord.id.in_(ids), FileRecord.status == "active",
    )).scalars() if can_read_file(db, str(workspace.id), viewer, f)}
    for item in discussion:
        item["attachments"] = [
            {"file_id": f.id, "filename": f.filename, "content_type": f.content_type, "size": f.size}
            for f in (files.get(i) for i in item.get("file_ids") or []) if f
        ]


def _add_comment(
    db, issue, author, content, kind="comment", source_event_id=None, author_name=None
):
    comment = IssueComment(
        issue_id=issue.id,
        author=author,
        author_name=author_name,
        content=content,
        kind=kind,
        source_event_id=source_event_id,
    )
    db.add(comment)
    issue.updated_at = datetime.now(timezone.utc)
    return comment


def _channel(db, workspace, name):
    channel = db.execute(
        select(Channel).where(
            Channel.workspace_id == workspace.id,
            Channel.name == name,
            Channel.status != "deleted",
        )
    ).scalar_one_or_none()
    if not channel:
        raise HTTPException(404, "Thread not found")
    return channel


def _viewer(db, workspace, token, authorization):
    # Permission model: issues are workspace-wide, but the threads linked to
    # them keep their own visibility. A private thread never shows through an
    # issue to someone who is not inside it.
    from app.services.visibility import resolve_viewer
    return resolve_viewer(db, workspace, token, authorization)


def _can_see(db, workspace, viewer, channel_name):
    from app.services.visibility import can_view_channel_name
    return can_view_channel_name(db, workspace.id, viewer, channel_name)


def _visible_channel(db, workspace, viewer, name):
    channel = _channel(db, workspace, name)
    if not _can_see(db, workspace, viewer, channel.name):
        raise HTTPException(404, "Thread not found")
    return channel


def _link_thread(db, issue, channel):
    if db.get(IssueThread, (issue.id, channel.id)) is None:
        db.add(IssueThread(issue_id=issue.id, channel_id=channel.id))
    issue.updated_at = datetime.now(timezone.utc)


def _linked_channels(db, issue):
    return list(
        db.execute(
            select(Channel)
            .join(IssueThread, IssueThread.channel_id == Channel.id)
            .where(
                IssueThread.issue_id == issue.id,
                Channel.workspace_id == issue.workspace_id,
                Channel.status != "deleted",
            )
            .order_by(IssueThread.created_at)
        ).scalars()
    )


def _participants(db, issue, channels):
    people = {issue.created_by: {"source": issue.created_by, "name": issue.created_by_name or issue.created_by.split(":", 1)[-1]}}
    for comment in db.execute(select(IssueComment).where(IssueComment.issue_id == issue.id)).scalars():
        people[comment.author] = {"source": comment.author, "name": comment.author_name or comment.author.split(":", 1)[-1]}
    for channel in channels:
        for agent in channel.participants:
            people[f"openagents:{agent.agent_name}"] = {"source": f"openagents:{agent.agent_name}", "name": agent.agent_name}
    for person in issue.participants or []:
        if person.get("removed"):
            people.pop(person["source"], None)
        else:
            people[person["source"]] = person
    return list(people.values())


def _participant_sources(db, issues):
    """{issue id: sources on the issue}, for any number of issues in two queries.

    The same people and agents as `_participants` over all linked threads."""
    found = {issue.id: {issue.created_by} for issue in issues}
    for issue_id, author in db.execute(select(IssueComment.issue_id, IssueComment.author).where(
            IssueComment.issue_id.in_(list(found))).distinct()):
        found[issue_id].add(author)
    for issue_id, agent in db.execute(
        select(IssueThread.issue_id, ChannelMember.agent_name)
        .join(Issue, Issue.id == IssueThread.issue_id)
        .join(Channel, Channel.id == IssueThread.channel_id)
        .join(ChannelMember, ChannelMember.channel_id == Channel.id)
        .where(IssueThread.issue_id.in_(list(found)), Channel.workspace_id == Issue.workspace_id,
               Channel.status != "deleted")
    ):
        found[issue_id].add(f"openagents:{agent}")
    for issue in issues:
        for person in issue.participants or []:
            if person.get("removed"):
                found[issue.id].discard(person["source"])
            else:
                found[issue.id].add(person["source"])
    return found


def issue_signal_channel(issue_id) -> str:
    """Signal channel for an issue; the web app reads it as `issue:<id>`."""
    return f"issue:{issue_id}"


def _signal_people(db, workspace, issue, actor, emails, kind, title, message):
    """File personal unread signals about an issue; never to the actor.

    However many people are told, they are looked up in one query each for
    membership and unread rows, and new rows are filed in one."""
    from app.services.access_model import workspace_member_emails
    from app.services.notify import notify_each

    me = actor.removeprefix("human:").lower()
    sent = workspace_member_emails(db, workspace, {e.lower() for e in emails if e and "@" in e} - {me})
    if not sent:
        return sent
    # Activity collapses into the person's one unread row for the issue;
    # mentions stay individual so each can be found.
    unread = {}
    if kind == "issue":
        for row in db.execute(select(NotificationRecord).where(
            NotificationRecord.workspace_id == str(workspace.id),
            NotificationRecord.recipient_email.in_(sent),
            NotificationRecord.channel_name == issue_signal_channel(issue.id),
            NotificationRecord.kind == "issue",
            NotificationRecord.is_read.is_(False),
            NotificationRecord.status == "active",
        ).order_by(NotificationRecord.created_at)).scalars():
            unread[row.recipient_email] = row
    # Changed through the ORM rather than one bulk UPDATE: the flush also cleans
    # the text (db_text) and tells open pages to reread (agent_stream).
    for latest in unread.values():
        latest.title, latest.message, latest.created_by = title, message, actor
        latest.created_at = datetime.now(timezone.utc)
    notify_each(
        db, str(workspace.id), sorted(sent - unread.keys()),
        source=actor,
        kind=kind,
        channel_name=issue_signal_channel(issue.id),
        title=title,
        message=message,
        reason="mention",
        # Phones open `channel` as a thread; an issue id would not resolve.
        push=False,
    )
    return sent


def _snippet_of(content):
    from app.services.people_notify import _snippet
    return _snippet(content)


def _issue_people(issue):
    """People following an issue: its creator, assignee and joined participants."""
    sources = [issue.created_by, issue.assignee] + [
        p["source"] for p in issue.participants or [] if not p.get("removed")]
    return {s.removeprefix("human:").lower() for s in sources
            if s and s.startswith("human:") and "@" in s}


def _notify_issue_activity(db, workspace, issue, actor, actor_name, content, activity=None):
    """Signal people @mentioned in `content`; with `activity`, also the issue's followers."""
    from app.services.people_notify import _readable_mentions, _snippet, mentioned_people

    name = actor_name or actor.split(":", 1)[-1]
    prose = re.sub(r"```[\s\S]*?```|`[^`\n]*`|(?m:^>.*$)", "", content or "")
    message = _snippet(_readable_mentions(db, str(workspace.id), prose))
    mentioned = _signal_people(
        db, workspace, issue, actor, mentioned_people(db, str(workspace.id), {"content": prose}),
        "mention", f"{name} mentioned you in {issue.title}", message)
    if activity:
        _signal_people(db, workspace, issue, actor, _issue_people(issue) - mentioned,
                       "issue", f"{name} {activity} {issue.title}", message)


def _mentioned_agents(content, agents):
    # Exact handles only: email addresses and longer handles must not trigger
    # a similarly named agent. Code snippets and quoted text are passive.
    # re.ASCII keeps `\w` to [A-Za-z0-9_], the same as the web app's
    # mentionsAgent: Python's default Unicode `\w` matches CJK, so "吗@codex"
    # and "@codex看一下" (no spaces, normal in Chinese) would not count.
    prose = re.sub(r"```[\s\S]*?```|`[^`\n]*`|(?m:^>.*$)", "", content)
    return [name for name in agents
            if re.search(r"(?<![\w@])@" + re.escape(name) + r"(?![\w@-]|\.[\w-])", prose, re.ASCII)]


@router.get("")
def list_issues(
    network: str,
    q: str = Query("", max_length=240),
    status: Optional[IssueStatus] = None,
    assigned_to_me: bool = False,
    # One assignee ("human:<email>" or "openagents:<agent>"), or "none" for unassigned.
    assignee: Optional[str] = Query(None, max_length=320),
    active_only: bool = False,
    board: Optional[str] = Query(None, max_length=64),
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=200),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization)
    query = select(Issue).where(Issue.workspace_id == workspace.id)
    if board is not None:
        board_id = _board_id(db, workspace, board)
        query = query.where(Issue.board_id.is_(None) if board_id is None else Issue.board_id == board_id)
    if assigned_to_me:
        user = resolve_current_user(db, authorization)
        if not user:
            raise HTTPException(401, "Sign in to view issues assigned to you")
        query = query.where(func.lower(Issue.assignee) == f"human:{user.email.lower()}")
    if assignee:
        if assignee == "none":
            query = query.where(or_(Issue.assignee.is_(None), Issue.assignee == ""))
        else:
            query = query.where(func.lower(Issue.assignee) == assignee.strip().lower())
    if status:
        query = query.where(Issue.status == status)
    elif active_only:
        query = query.where(Issue.status.in_(("open", "in_progress")))
    if q.strip():
        query = query.where(
            Issue.title.icontains(q.strip(), autoescape=True)
            | Issue.description.icontains(q.strip(), autoescape=True)
        )
    rows = list(
        db.execute(
            query.order_by(Issue.updated_at.desc(), Issue.id)
            .offset(offset)
            .limit(limit + 1)
        ).scalars()
    )
    counts = dict(
        db.execute(
            select(IssueComment.issue_id, func.count())
            .where(
                IssueComment.issue_id.in_([i.id for i in rows[:limit]]),
                IssueComment.kind != "status",
            )
            .group_by(IssueComment.issue_id)
        ).all()
    )
    from app.services.visibility import hidden_channel_names
    viewer = _viewer(db, workspace, x_workspace_token, authorization)
    hidden = hidden_channel_names(db, str(workspace.id), viewer)
    linked = {}
    for issue_id, channel_name in db.execute(
        select(IssueThread.issue_id, Channel.name)
        .join(Channel, Channel.id == IssueThread.channel_id)
        .where(IssueThread.issue_id.in_([i.id for i in rows[:limit]]),
               Channel.workspace_id == workspace.id, Channel.status != "deleted")
    ):
        if channel_name not in hidden:
            linked.setdefault(issue_id, []).append(channel_name)
    return success_response(
        {
            "issues": [
                _serialize(i) | {"comment_count": counts.get(i.id, 0), "linked_channels": linked.get(i.id, []),
                                 "can_delete": _can_delete(viewer, i)}
                for i in rows[:limit]
            ],
            "next_offset": offset + limit if len(rows) > limit else None,
        }
    )


@router.post("")
def create_issue(
    body: CreateIssueRequest,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    actor, actor_name = _actor(db, authorization, body.source, body.source_name)
    channel = (
        _visible_channel(db, workspace, _viewer(db, workspace, x_workspace_token, authorization), body.channel_name)
        if body.channel_name else None
    )
    assignee, assignee_name = _resolve_assignee(db, workspace, actor, body.assignee)
    viewer = _viewer(db, workspace, x_workspace_token, authorization)
    knowledge_ids, file_ids = _validate_context(db, workspace, viewer, body.knowledge_ids, body.file_ids)
    # Lock the workspace row so concurrent creates take consecutive numbers;
    # the unique (workspace_id, number) index backs this up.
    db.execute(select(Workspace.id).where(Workspace.id == workspace.id).with_for_update())
    number = (db.execute(
        select(func.max(Issue.number)).where(Issue.workspace_id == workspace.id)
    ).scalar() or 0) + 1
    issue = Issue(
        number=number,
        board_id=_board_id(db, workspace, body.board_id),
        assignee=assignee, assignee_name=assignee_name,
        knowledge_ids=knowledge_ids, file_ids=file_ids,
        participants=[{"source": assignee, "name": assignee_name}] if assignee else [],
        workspace_id=workspace.id,
        title=body.title,
        description=body.description.strip(),
        created_by=actor,
        created_by_name=actor_name,
    )
    db.add(issue)
    db.flush()
    if channel:
        _link_thread(db, issue, channel)
    if actor.startswith("human:"):
        _notify_issue_activity(db, workspace, issue, actor, actor_name, issue.description)
    if assignee:
        _signal_people(db, workspace, issue, actor, {assignee.removeprefix("human:")}, "issue",
                       f"{actor_name} assigned you {issue.title}", _snippet_of(issue.description))
    db.commit()
    return success_response(_serialize(issue))


@router.get("/labels")
def list_issue_labels(
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization)
    labels = {}
    for values in db.scalars(select(Issue.labels).where(Issue.workspace_id == workspace.id)):
        for value in values or []:
            labels.setdefault(value.casefold(), value)
    return success_response({"labels": sorted(labels.values(), key=str.casefold)})


def _can_manage_board(viewer, board):
    """The person who created a board, or a workspace admin, may rename or delete it."""
    if viewer.kind != "human" or not viewer.email:
        return False
    return f"human:{viewer.email}".lower() == board.created_by.lower() or role_at_least(viewer.role, "admin")


def _board_name_taken(db, workspace, name, exclude=None):
    if name.casefold() == "team issues":
        return True
    query = select(IssueBoard.id).where(IssueBoard.workspace_id == workspace.id,
                                        func.lower(IssueBoard.name) == name.lower())
    if exclude:
        query = query.where(IssueBoard.id != exclude)
    return db.scalar(query.limit(1)) is not None


@router.get("/boards")
def list_issue_boards(
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    """The default Team issues board first, then extra boards oldest first."""
    workspace = _access(network, db, x_workspace_token, authorization)
    viewer = _viewer(db, workspace, x_workspace_token, authorization)
    counts = dict(db.execute(
        select(Issue.board_id, func.count()).where(
            Issue.workspace_id == workspace.id, Issue.status.in_(("open", "in_progress")),
        ).group_by(Issue.board_id)
    ).all())
    boards = db.scalars(select(IssueBoard).where(IssueBoard.workspace_id == workspace.id)
                        .order_by(IssueBoard.created_at, IssueBoard.id)).all()
    return success_response({"boards": [
        {"id": TEAM_BOARD, "name": "Team issues", "default": True, "active_count": counts.get(None, 0),
         "can_manage": False},
        *({"id": b.id, "name": b.name, "default": False, "active_count": counts.get(b.id, 0),
           "created_by": b.created_by, "can_manage": _can_manage_board(viewer, b)} for b in boards),
    ]})


@router.post("/boards")
def create_issue_board(
    body: BoardRequest,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    viewer = _viewer(db, workspace, x_workspace_token, authorization)
    if viewer.kind != "human" or not viewer.email:
        raise HTTPException(403, "Sign in to create an issue board")
    if _board_name_taken(db, workspace, body.name):
        raise HTTPException(409, "A board with this name already exists")
    board = IssueBoard(workspace_id=workspace.id, name=body.name, created_by=f"human:{viewer.email.lower()}")
    db.add(board)
    db.commit()
    return success_response({"id": board.id, "name": board.name, "default": False, "active_count": 0,
                             "created_by": board.created_by, "can_manage": True})


def _managed_board(db, workspace, viewer, board_id):
    board = db.execute(select(IssueBoard).where(
        IssueBoard.workspace_id == workspace.id, IssueBoard.id == board_id,
    ).with_for_update()).scalar_one_or_none()
    if not board:
        raise HTTPException(404, "Issue board not found")
    if not _can_manage_board(viewer, board):
        raise HTTPException(403, "Only the person who created this board or a workspace admin can change it")
    return board


@router.patch("/boards/{board_id}")
def rename_issue_board(
    board_id: str,
    body: BoardRequest,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    board = _managed_board(db, workspace, _viewer(db, workspace, x_workspace_token, authorization), board_id)
    if _board_name_taken(db, workspace, body.name, exclude=board.id):
        raise HTTPException(409, "A board with this name already exists")
    board.name = body.name
    db.commit()
    return success_response({"id": board.id, "name": board.name})


@router.delete("/boards/{board_id}")
def delete_issue_board(
    board_id: str,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    """Delete a board. Its issues are kept and move to Team issues."""
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    board = _managed_board(db, workspace, _viewer(db, workspace, x_workspace_token, authorization), board_id)
    moved = 0
    for issue in db.scalars(select(Issue).where(Issue.workspace_id == workspace.id, Issue.board_id == board.id)):
        issue.board_id = None
        moved += 1
    db.delete(board)
    db.commit()
    return success_response({"id": board_id, "deleted": True, "moved_issues": moved})


def _discussion_entries(db, issue, channels, limit=None):
    """Merge saved comments and projected replies for display and handoff."""
    query = select(IssueComment).where(IssueComment.issue_id == issue.id)
    if limit:
        query = query.where(IssueComment.kind.in_(["comment", "result"]))
    query = query.order_by(IssueComment.created_at.desc(), IssueComment.id.desc())
    comments = db.scalars(query.limit(limit) if limit else query).all()
    discussion = [_comment(comment) for comment in comments]
    names = [f"channel/{channel.name}" for channel in channels]
    if names:
        shared = select(IssueComment.source_event_id).where(
            IssueComment.issue_id == issue.id, IssueComment.source_event_id.is_not(None))
        replies = select(EventRecord).where(
            EventRecord.network_id == issue.workspace_id,
            EventRecord.target.in_(names),
            EventRecord.type == "workspace.message.posted",
            EventRecord.source.startswith("openagents:"),
            func.coalesce(EventRecord.payload["message_type"].as_string(), "chat") == "chat",
            func.trim(EventRecord.payload["content"].as_string()) != "",
            EventRecord.id.not_in(shared),
        ).order_by(EventRecord.timestamp.desc(), EventRecord.id.desc())
        for reply in db.scalars(replies.limit(limit) if limit else replies):
            discussion.append({"id": reply.id, "source_event_id": reply.id,
                "author": reply.source, "author_name": reply.source.split(":", 1)[-1],
                "content": (reply.payload or {}).get("content", ""), "kind": "result",
                "created_at": datetime.fromtimestamp(reply.timestamp / 1000, timezone.utc).isoformat()})
    discussion.sort(key=lambda item: (item["created_at"], item["id"]))
    replyable = {f"channel/{c.name}": c.name for c in channels if c.status == "active" and not c.service_id}
    source_ids = [item["source_event_id"] for item in discussion if item.get("source_event_id")]
    if replyable and source_ids:
        origins = dict(db.execute(select(EventRecord.id, EventRecord.target).where(
            EventRecord.network_id == issue.workspace_id, EventRecord.id.in_(source_ids),
            EventRecord.target.in_(replyable),
        )).all())
        for item in discussion:
            item["reply_channel_name"] = replyable.get(origins.get(item.get("source_event_id")))
    return discussion[-limit:] if limit else discussion


@router.get("/{issue_id}")
def get_issue(
    issue_id: str,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization)
    viewer = _viewer(db, workspace, x_workspace_token, authorization)
    issue = _issue(db, workspace, issue_id)
    channels = [c for c in _linked_channels(db, issue) if _can_see(db, workspace, viewer, c.name)]
    # Only expose replies from linked execution threads the caller may read.
    names = {c.name for c in channels}
    latest = {}
    if names:
        ranked = (
            select(
                EventRecord.id,
                EventRecord.target,
                func.row_number()
                .over(
                    partition_by=EventRecord.target,
                    order_by=(EventRecord.timestamp.desc(), EventRecord.id.desc()),
                )
                .label("rank"),
            )
            .where(
                EventRecord.network_id == workspace.id,
                EventRecord.target.in_([f"channel/{n}" for n in names]),
                EventRecord.type == "workspace.message.posted",
                EventRecord.source.startswith("openagents:"),
                func.coalesce(EventRecord.payload["message_type"].as_string(), "chat")
                == "chat",
            )
            .subquery()
        )
        events = db.execute(
            select(EventRecord)
            .join(ranked, ranked.c.id == EventRecord.id)
            .where(ranked.c.rank == 1)
        ).scalars()
        for event in events:
            latest[event.target[len("channel/") :]] = {
                "id": event.id,
                "author": event.source,
                "content": (event.payload or {}).get("content", ""),
            }
    # Project completed chat replies into the discussion without copying
    # private thread content into a workspace-visible IssueComment record.
    discussion = _discussion_entries(db, issue, channels)
    _attach_comment_files(db, workspace, viewer, discussion)
    from app.services.approvals import serialize_many
    approvals = db.execute(select(ApprovalRequest).where(ApprovalRequest.workspace_id == workspace.id,
        ApprovalRequest.channel_name.in_(names), ApprovalRequest.kind == "issue_agent_request")).scalars().all() if names else []
    cards = serialize_many(db, str(workspace.id), approvals) if approvals else []
    for approval, card in zip(approvals, cards):
        discussion.append({"id": approval.id, "author": "system:approval", "author_name": "Approval",
            "kind": "approval", "content": approval.action, "source_event_id": None,
            "created_at": _iso(approval.created_at), "approval": card})
    discussion.sort(key=lambda item: (item["created_at"], item["id"]))
    from app.services.thread_agent_requests import issue_request_access_many
    participants = [dict(person) for person in _participants(db, issue, channels)]
    agent_names = [p["source"].split(":", 1)[1] for p in participants if p["source"].startswith("openagents:")]
    members = {m.agent_name: m for m in db.execute(select(WorkspaceMember).where(
        WorkspaceMember.workspace_id == workspace.id, WorkspaceMember.agent_name.in_(agent_names),
    )).scalars()} if agent_names else {}
    owners = {m.owner_email for m in members.values() if m.owner_email}
    owner_names = dict(db.execute(select(User.email, User.display_name).where(User.email.in_(owners))).all()) if owners else {}
    access = issue_request_access_many(db, workspace.id, issue, list(members.values()), viewer.email)
    for person in participants:
        if not person["source"].startswith("openagents:"):
            continue
        name = person["source"].split(":", 1)[1]
        owner = members[name].owner_email if name in members else None
        person.update(owner_email=owner, owner_name=owner_names.get(owner), request_access=access.get(name, "no"))
    sharing = db.get(IssueAgentSharing, (issue.id, viewer.email)) if viewer.email else None

    return success_response(
        _serialize(issue)
        | _context_metadata(db, workspace, viewer, issue)
        | {
            "participants": participants,
            "comments": discussion,
            "agent_sharing_mode": sharing.mode if sharing else "no",
            "can_delete": _can_delete(viewer, issue),
            "threads": [
                {
                    "channel_name": c.name,
                    "title": c.title or c.name,
                    "status": c.status,
                    "agents": [p.agent_name for p in c.participants],
                    "latest_reply": latest.get(c.name),
                }
                for c in channels
            ],
        }
    )


@router.patch("/{issue_id}")
def update_issue(
    issue_id: str,
    body: UpdateIssueRequest,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    issue = _issue(db, workspace, issue_id, lock=True)
    actor, actor_name = _actor(db, authorization, body.source, body.source_name)
    if "due_date" in body.model_fields_set:
        # Attribution in the request is not proof of ownership. Require the
        # creator's authenticated human identity, even for workspace tokens.
        user = resolve_current_user(db, authorization)
        if not user or f"human:{user.email}".lower() != issue.created_by.lower():
            raise HTTPException(403, "Only the person who opened this issue can change its due date")
        if body.due_date != issue.due_date:
            issue.due_date = body.due_date
            _add_comment(db, issue, actor, body.due_date.isoformat() if body.due_date else "",
                         "due_date", author_name=actor_name)
    # Before the signals below, so they carry the title saved by this request.
    if body.title is not None:
        issue.title = body.title
    if body.description is not None:
        issue.description = body.description.strip()
    # Anyone who can edit the issue can hand it over. Issues opened by an agent
    # would otherwise be stuck with whoever they were first assigned to.
    if "assignee" in body.model_fields_set and body.assignee != issue.assignee:
        assignee, name = _resolve_assignee(db, workspace, actor, body.assignee)
        if assignee:
            roster = {p["source"]: p for p in issue.participants or []}
            roster[assignee] = {"source": assignee, "name": name}
            issue.participants = list(roster.values())
        issue.assignee, issue.assignee_name = assignee, name
        _add_comment(db, issue, actor, f"assigned this issue to {name}" if name else "removed the assignment", "activity", author_name=actor_name)
        if assignee:
            _signal_people(db, workspace, issue, actor, {assignee.removeprefix("human:")}, "issue",
                           f"{actor_name} assigned you {issue.title}", _snippet_of(issue.description))
    if body.knowledge_ids is not None or body.file_ids is not None:
        viewer = _viewer(db, workspace, x_workspace_token, authorization)
        knowledge_ids, file_ids = _validate_context(db, workspace, viewer,
            body.knowledge_ids or [], body.file_ids or [])
        if body.knowledge_ids is not None:
            issue.knowledge_ids = knowledge_ids
        if body.file_ids is not None:
            issue.file_ids = file_ids
    if body.labels is not None and body.labels != issue.labels:
        issue.labels = body.labels
        _add_comment(db, issue, actor, "updated labels: " + (", ".join(body.labels) or "none"), "activity", author_name=actor_name)
    if "board_id" in body.model_fields_set:
        board_id = _board_id(db, workspace, body.board_id)
        if board_id != issue.board_id:
            board_name = db.scalar(select(IssueBoard.name).where(IssueBoard.id == board_id)) if board_id else "Team issues"
            issue.board_id = board_id
            _add_comment(db, issue, actor, f"moved this issue to {board_name}", "activity", author_name=actor_name)
    if body.status is not None and body.status != issue.status:
        _add_comment(
            db,
            issue,
            actor,
            f"{issue.status} → {body.status}",
            "status",
            author_name=actor_name,
        )
        _signal_people(db, workspace, issue, actor, _issue_people(issue), "issue",
                       f"{actor_name} updated {issue.title}", f"{issue.status} → {body.status}")
        issue.status = body.status
    db.commit()
    return success_response(_serialize(issue))


def _can_delete(viewer, issue):
    """Only the signed-in person who opened an issue, or a workspace admin, may delete it."""
    if viewer.kind != "human" or not viewer.email:
        return False
    return f"human:{viewer.email}" == issue.created_by.lower() or role_at_least(viewer.role, "admin")


@router.delete("/{issue_id}")
def delete_issue(
    issue_id: str,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    """Delete an issue together with the agent threads it started.

    Ordinary threads that were only linked to the issue stay. Kanban tasks
    keep their cards and just lose the link.
    """
    from app.services.approvals import STATUS_EXPIRED, STATUS_PENDING
    from app.services.workflow import cancel_run

    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    issue = _issue(db, workspace, issue_id, lock=True)
    viewer = _viewer(db, workspace, x_workspace_token, authorization)
    if not _can_delete(viewer, issue):
        raise HTTPException(403, "Only the person who opened this issue or a workspace admin can delete it")
    now = datetime.now(timezone.utc)
    # Work threads are hidden from the conversation list and only open from
    # their issue, so they would be unreachable once it is gone. Keep one that
    # another issue also links.
    retired = []
    for channel in _linked_channels(db, issue):
        if not channel.name.startswith("issue-work-") or db.scalar(select(IssueThread.issue_id).where(
                IssueThread.channel_id == channel.id, IssueThread.issue_id != issue.id).limit(1)):
            continue
        channel.status = "deleted"
        cancel_run(db, str(workspace.id), channel.name)
        retired.append(channel.name)
    if retired:
        for approval in db.scalars(select(ApprovalRequest).where(
                ApprovalRequest.workspace_id == workspace.id,
                ApprovalRequest.channel_name.in_(retired),
                ApprovalRequest.status == STATUS_PENDING)):
            approval.status, approval.resolved_by, approval.resolved_at = STATUS_EXPIRED, "system", now
    # Unread signals would otherwise keep pointing at an issue that no longer exists.
    for notification in db.scalars(select(NotificationRecord).where(
            NotificationRecord.workspace_id == str(workspace.id),
            NotificationRecord.status == "active",
            or_(NotificationRecord.channel_name.in_([issue_signal_channel(issue.id), *retired]),
                and_(NotificationRecord.kind == "issue_completed",
                     NotificationRecord.action_ref.endswith(f":{issue.id}"))))):
        notification.status = "dismissed"
    # Comments, thread links and sharing settings cascade in the database;
    # linked Kanban tasks are set to no issue.
    logging.getLogger(__name__).info(
        "issue deleted ws=%s id=%s title=%r by=%s retired=%s",
        workspace.id, issue.id, issue.title, viewer.email, retired)
    db.delete(issue)
    db.commit()
    return success_response({"id": issue_id, "deleted": True})


@router.post("/{issue_id}/comments")
def add_comment(
    issue_id: str,
    body: CommentRequest,
    network: str,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db, scope="function"),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    issue = _issue(db, workspace, issue_id, lock=True)
    actor, actor_name = _actor(db, authorization, body.source, body.source_name)
    content, kind = body.content.strip(), "comment"
    sharer = actor
    if body.source_event_id:
        event = db.get(EventRecord, body.source_event_id)
        if event and (event.target or "").startswith("channel/") and not _can_see(
            db, workspace, _viewer(db, workspace, x_workspace_token, authorization),
            event.target[len("channel/"):],
        ):
            event = None
        names = {c.name for c in _linked_channels(db, issue)}
        if (
            not event
            or event.network_id != workspace.id
            or event.target not in {f"channel/{n}" for n in names}
            or event.type != "workspace.message.posted"
            or not event.source.startswith("openagents:")
            or (event.payload or {}).get("message_type", "chat") != "chat"
        ):
            raise HTTPException(
                404, "Agent reply not found in this issue's linked work"
            )
        existing = db.execute(
            select(IssueComment).where(
                IssueComment.issue_id == issue.id,
                IssueComment.source_event_id == event.id,
            )
        ).scalar_one_or_none()
        if existing:
            return success_response(_comment(existing))
        content, actor, kind = (
            (event.payload or {}).get("content", "").strip(),
            event.source,
            "result",
        )
        actor_name = event.source.removeprefix("openagents:")
    file_ids = []
    if body.file_ids:
        if kind != "comment" or not actor.startswith("human:"):
            raise HTTPException(422, "Only human comments can attach files")
        viewer = _viewer(db, workspace, x_workspace_token, authorization)
        _, file_ids = _validate_context(db, workspace, viewer, [], body.file_ids)
    if not content and not file_ids:
        raise HTTPException(422, "Comment cannot be empty")
    targets = []
    # Only a mention or a reply asks an agent for work; an ordinary comment
    # needs none of the lookups that decide which agent.
    if kind == "comment" and actor.startswith("human:") and ("@" in content or body.reply_to_event_id):
        viewer = _viewer(db, workspace, x_workspace_token, authorization)
        visible = [c for c in _linked_channels(db, issue) if _can_see(db, workspace, viewer, c.name)]
        roster = {p["source"].removeprefix("openagents:") for p in _participants(db, issue, visible) if p["source"].startswith("openagents:")}
        active = db.execute(select(WorkspaceMember.agent_name).where(
            WorkspaceMember.workspace_id == workspace.id, WorkspaceMember.status != "removed",
            WorkspaceMember.agent_name.in_(roster),
        )).scalars()
        targets = _mentioned_agents(content, sorted(active))
        if targets and issue.status == "closed":
            raise HTTPException(409, "Reopen the issue before asking an agent to work")
    reply_channel = None
    if body.reply_to_event_id:
        event = db.get(EventRecord, body.reply_to_event_id)
        if kind != "comment" or not actor.startswith("human:"):
            raise HTTPException(422, "Only human comments can reply to agent work")
        reply_channel = next((c for c in visible if event and event.target == f"channel/{c.name}"), None)
        if (not event or event.network_id != workspace.id or not reply_channel
                or event.type != "workspace.message.posted" or not event.source.startswith("openagents:")
                or (event.payload or {}).get("message_type", "chat") != "chat"):
            raise HTTPException(404, "Agent reply not found in this issue's linked work")
        if reply_channel.status != "active" or reply_channel.service_id:
            raise HTTPException(409, "This thread cannot receive replies")
        if not targets or not set(targets).issubset({p.agent_name for p in reply_channel.participants}):
            raise HTTPException(422, "Mention an agent in the thread you are replying to")
    elif targets:
        # A direct mention continues the most recently active accessible work
        # with these agents. Never select another viewer's hidden thread.
        candidates = [c for c in visible if c.status == "active" and not c.service_id
                      and set(targets).issubset({p.agent_name for p in c.participants})]
        reply_channel = max(candidates, key=lambda c: (c.last_event_at or 0, c.created_at, c.name), default=None)
    if body.knowledge_ids:
        if kind != "comment" or not actor.startswith("human:"):
            raise HTTPException(422, "Only human requests can attach knowledge context")
        from types import SimpleNamespace
        from app.routers.tasks import _context_block
        knowledge_ids, _ = _validate_context(db, workspace,
            _viewer(db, workspace, x_workspace_token, authorization), body.knowledge_ids, [])
        # Preserve request-specific context in the discussion and kickoff without
        # changing the issue's default context or treating document titles as mentions.
        content += _context_block(db, str(workspace.id), SimpleNamespace(issue_id=None, knowledge_ids=knowledge_ids))
    comment = _add_comment(
        db, issue, actor, content, kind, body.source_event_id, author_name=actor_name
    )
    comment.file_ids = file_ids
    if kind == "comment" and actor.startswith("human:"):
        _notify_issue_activity(db, workspace, issue, actor, actor_name, body.content, "commented on")
    elif kind == "result":
        _signal_people(db, workspace, issue, sharer, _issue_people(issue), "issue",
                       f"{actor_name} shared a result in {issue.title}", _snippet_of(content))
    try:
        # Build the answer before saving. A read that fails once the comment is
        # saved would report an error for it, and posting it again adds a second one.
        db.flush()
        result = _comment(comment)
        if file_ids:
            # The page shows this answer at once, before it rereads the issue.
            _attach_comment_files(db, workspace, viewer, [result])
        db.commit()
    except IntegrityError:
        db.rollback()
        # Concurrent attempts to share the same result are idempotent.
        if not body.source_event_id:
            raise
        comment = db.execute(
            select(IssueComment).where(
                IssueComment.issue_id == issue_id,
                IssueComment.source_event_id == body.source_event_id,
            )
        ).scalar_one_or_none()
        if comment is None:
            raise
        result = _comment(comment)
    if targets:
        from app.services.thread_agent_requests import issue_request_access
        try:
            allowed_targets = []
            for name in targets:
                member = db.get(WorkspaceMember, (str(workspace.id), name))
                if not viewer.machine and issue_request_access(db, workspace.id, issue, member, actor.removeprefix("human:")) == "no":
                    owner_email = member.owner_email if member else None
                    owner_user = db.execute(select(User).where(User.email == owner_email)).scalar_one_or_none() if owner_email else None
                    owner = (owner_user.display_name if owner_user else None) or owner_email or "the owner"
                    result["dispatch_error"] = f"Your comment was posted, but {name} wasn’t asked to work. Ask {owner} to enable sharing or require approval in this issue’s Details."
                else:
                    allowed_targets.append(name)
            if allowed_targets and reply_channel:
                result["channel_name"] = _continue_issue_work(db, workspace, issue, reply_channel, actor, actor_name, allowed_targets, content, background_tasks, file_ids)
            elif allowed_targets:
                result["channel_name"] = _start_issue_work(db, workspace, issue, actor, actor_name, allowed_targets, content, background_tasks, file_ids)
        except Exception:
            # The comment is saved. Do not encourage reposting it (which could
            # create duplicate work); expose delivery failure separately.
            logging.getLogger(__name__).exception("Issue comment saved but agent dispatch failed")
            result["dispatch_error"] = "Your comment was saved, but the agent request could not be delivered. Check the linked work before trying again."
    return success_response(result)


@router.post("/{issue_id}/links")
def link_thread(
    issue_id: str,
    body: LinkThreadRequest,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    issue = _issue(db, workspace, issue_id, lock=True)
    viewer = _viewer(db, workspace, x_workspace_token, authorization)
    _link_thread(db, issue, _visible_channel(db, workspace, viewer, body.channel_name))
    db.commit()
    return success_response({"linked": True})


def _comment_attachments(db, workspace, file_ids):
    from types import SimpleNamespace
    from app.routers.tasks import _task_attachments
    return _task_attachments(db, str(workspace.id), SimpleNamespace(issue_id=None, file_ids=file_ids)) if file_ids else []


def _continue_issue_work(db, workspace, issue, channel, actor, actor_name, agents, content, background_tasks, file_ids=()):
    attachments = _comment_attachments(db, workspace, list(file_ids))
    sent = _emit_event_blocking(Event(
        type="workspace.message.posted", source=actor, target=f"channel/{channel.name}",
        payload={"content": content, "message_type": "chat", "sender_name": actor_name,
                 **({"attachments": attachments} if attachments else {}),
                 "sender_email": actor.removeprefix("human:") if "@" in actor else None},
        metadata={"target_agents": agents},
    ), workspace, db, token=workspace.password_hash)
    if sent is None:
        raise HTTPException(502, "Could not deliver the reply to the linked thread")
    db.refresh(issue)
    if issue.status == "open":
        issue.status = "in_progress"
    db.commit()
    from app.services.cloud_agent import invoke_cloud_agents
    background_tasks.add_task(invoke_cloud_agents, str(workspace.id), {
        "id": str(sent.id), "type": sent.type, "source": sent.source,
        "target": sent.target, "payload": sent.payload, "metadata": sent.metadata,
    })
    return channel.name


def _start_issue_work(db, workspace, issue, actor, actor_name, agents, instruction, background_tasks, file_ids=()):
    # New work threads are workspace-visible. Include the same projected
    # replies shown in the issue, but never copy private linked-thread content
    # into that wider audience. Explicitly shared result comments are public.
    from app.services.access_model import resource_for_channel
    channels = [channel for channel in _linked_channels(db, issue)
                if not channel.service_id and resource_for_channel(channel).visibility == "public"]
    comments = _discussion_entries(db, issue, channels, limit=20)
    discussion = "\n\n".join(
        f"{comment['author_name'] or comment['author']} ({comment['author']}): "
        f"{comment['content'][:4000]}{' [truncated]' if len(comment['content']) > 4000 else ''}"
        for comment in comments
    )
    name = f"issue-work-{uuid.uuid4().hex[:12]}"
    created = _emit_event_blocking(
        Event(
            type="network.channel.create",
            source=actor,
            target="core",
            # Issues are workspace-wide, so the execution thread an issue starts
            # is public (everyone who can read the issue can follow its work),
            # owned by the person who brought the agents in.
            payload={
                "name": name, "title": issue.title, "participants": agents,
                "visibility": "public",
                **({"owner_email": actor.split(":", 1)[1]} if actor.startswith("human:") and "@" in actor else {}),
            },
            metadata={},
        ),
        workspace,
        db,
        token=workspace.password_hash,
    )
    if created is None:
        raise HTTPException(502, "Could not create the agent thread")
    channel = _channel(db, workspace, name)
    _link_thread(db, issue, channel)
    db.commit()
    from types import SimpleNamespace
    from app.routers.tasks import _context_block, _task_attachments
    context = SimpleNamespace(issue_id=issue.id, knowledge_ids=[], file_ids=list(file_ids))
    attachments = _task_attachments(db, str(workspace.id), context)
    kickoff = Event(
        type="workspace.message.posted",
        source=actor,
        target=f"channel/{name}",
        payload={
            "content": (
                f"{' '.join('@' + a for a in agents)}\n\nRequested work: {instruction.strip()}\n\n"
                f"Issue: {issue.title}\n{issue.description[:20000]}\n\nRecent discussion:\n{discussion}\n\n"
                f"{_context_block(db, str(workspace.id), SimpleNamespace(issue_id=None, knowledge_ids=issue.knowledge_ids))}\n\n"
                "Post your findings or deliverable here for the team to review. "
                "The issue stays open until the team decides it is resolved."
            ),
            "message_type": "chat",
            **({"attachments": attachments} if attachments else {}),
            "sender_email": actor.removeprefix("human:") if "@" in actor else None,
            "sender_name": actor_name,
        },
        metadata={"target_agents": agents},
    )
    sent = _emit_event_blocking(kickoff, workspace, db, token=workspace.password_hash)
    if sent is None:
        raise HTTPException(
            502,
            "Thread created, but the request could not be delivered. Open the linked thread to retry.",
        )
    db.refresh(issue)
    if issue.status == "open":
        issue.status = "in_progress"
    db.commit()
    from app.services.cloud_agent import invoke_cloud_agents
    background_tasks.add_task(invoke_cloud_agents, str(workspace.id), {
        "id": str(sent.id), "type": sent.type, "source": sent.source,
        "target": sent.target, "payload": sent.payload, "metadata": sent.metadata,
    })
    return name


@router.post("/{issue_id}/participants")
def add_participants(
    issue_id: str,
    body: AddParticipantsRequest,
    network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    issue = _issue(db, workspace, issue_id, lock=True)
    participants = {p["source"]: p for p in (issue.participants or [])}
    already = _issue_people(issue)
    # Validate the entire selection before changing the saved roster. Adding
    # an agent here is passive: only the explicit start-work endpoint routes it.
    picked = [(p.kind, p.id.strip().lower() if p.kind == "human" else p.id.strip()) for p in body.participants]
    emails = {identity for kind, identity in picked if kind == "human"}
    agents = {identity for kind, identity in picked if kind == "agent"}
    names = {}
    if emails:
        for user in db.execute(select(User).join(WorkspaceMembership).where(
            WorkspaceMembership.workspace_id == workspace.id, func.lower(User.email).in_(emails),
        )).scalars():
            names[f"human:{user.email.lower()}"] = user.display_name or user.email.lower()
    if agents:
        from app.services.personal_assistant import require_group_agent
        for name in agents:
            require_group_agent(db, workspace.id, name)
        for agent in db.execute(select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == workspace.id,
            WorkspaceMember.agent_name.in_(agents),
            WorkspaceMember.status != "removed",
        )).scalars():
            names[f"openagents:{agent.agent_name}"] = agent.display_name or agent.agent_name
    for kind, identity in picked:
        source = f"{'human' if kind == 'human' else 'openagents'}:{identity}"
        if source not in names:
            raise HTTPException(422, "Choose an existing workspace member or agent")
        participants[source] = {"source": source, "name": names[source]}
    issue.participants = list(participants.values())
    issue.updated_at = datetime.now(timezone.utc)
    user = resolve_current_user(db, authorization)
    actor = f"human:{user.email}" if user else "human:user"
    actor_name = (user.display_name or user.email) if user else "Someone"
    _signal_people(db, workspace, issue, actor, _issue_people(issue) - already, "issue",
                   f"{actor_name} added you to {issue.title}", _snippet_of(issue.description))
    db.commit()
    return success_response({"participants": issue.participants})


@router.post("/{issue_id}/participants/remove")
def remove_participant(
    issue_id: str, body: ParticipantRequest, network: str,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None),
):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    issue = _issue(db, workspace, issue_id, lock=True)
    if body.kind != "agent":
        raise HTTPException(422, "Only agents can be removed from an issue")
    source = f"openagents:{body.id.strip()}"
    participants = {p["source"]: p for p in (issue.participants or [])}
    # A tombstone prevents historical comments/threads re-adding this agent.
    # Existing work and discussion remain intact. Re-adding clears it.
    participants[source] = {"source": source, "name": body.id.strip(), "removed": True}
    issue.participants = list(participants.values())
    issue.updated_at = datetime.now(timezone.utc)
    db.commit()
    return success_response({"removed": True})


class IssueAgentSharingPatch(BaseModel):
    mode: Literal["no", "yes", "approval"]


@router.patch("/{issue_id}/my-agent-sharing")
def update_issue_agent_sharing(issue_id: str, network: str, body: IssueAgentSharingPatch,
        db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    workspace = _access(network, db, x_workspace_token, authorization, write=True)
    issue = _issue(db, workspace, issue_id, lock=True)
    user = resolve_current_user(db, authorization)
    if not user:
        raise HTTPException(403, "Sign in to manage sharing of your agents")
    setting = db.get(IssueAgentSharing, (issue.id, user.email))
    if setting is None:
        setting = IssueAgentSharing(issue_id=issue.id, owner_email=user.email)
        db.add(setting)
    setting.mode = body.mode
    # Saving this personal preference also joins the person to the issue.
    roster = {p["source"]: p for p in issue.participants or []}
    roster[f"human:{user.email}"] = {"source": f"human:{user.email}", "name": user.display_name or user.email}
    issue.participants = list(roster.values())
    db.commit()
    return success_response({"mode": setting.mode})
