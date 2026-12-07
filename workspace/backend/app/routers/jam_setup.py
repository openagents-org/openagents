"""Private review links. Only the confirmation POST creates a shared thread.

A draft is opened either with its setup secret (X-Jam-Setup: what a local agent
hands the person) or, for drafts made through the Jam MCP server, with its
draft id (X-Jam-Draft) plus the signed-in account that made it: the model only
ever sees the id, which is useless without that person's sign-in.
"""
from datetime import timedelta
import secrets
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.models import JamSetupDraft, ThreadGuestLink
from app.routers.guest_links import PublishRequest, _fail, _ok
from app.services import guest_links as svc

router = APIRouter(prefix="/v1/jam/setup", tags=["share"])
FileName = Annotated[str, Field(min_length=1, max_length=240)]
SkillName = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")]
Email = Annotated[str, Field(max_length=320)]


class Topic(BaseModel):
    """One topic the session covered, summarised by the agent for guests (markdown)."""
    title: str = Field(min_length=1, max_length=120)
    summary: str = Field(min_length=1, max_length=svc.MAX_EXCERPT_CHARS - 200)
    files: list[FileName] = Field(default_factory=list, max_length=40)   # files this topic produced (names from `files`)


class TopicChoice(BaseModel):
    index: int = Field(ge=0, lt=10)
    summary: str | None = Field(default=None, max_length=svc.MAX_EXCERPT_CHARS - 200)   # the owner's edit; None keeps the agent's


def topic_text(title: str, summary: str) -> str:
    """A topic as it is posted in the jam: its title as a heading, then the summary."""
    return f"## {title.strip()}\n\n{summary.strip()}"


class SetupDraft(PublishRequest):
    # The server replaces this with an independent key before validation.
    idempotency_key: str = ""
    agent_name: str = Field(max_length=48)
    agent_type: str | None = Field(default=None, max_length=40)
    guest_agent_access: Literal["open", "approval", "off"] = "open"
    guests_can_post: bool = True
    guests_can_bring_agents: bool = True
    access: Literal["link", "signed_in", "invited"] = "link"
    files: list[FileName] = Field(default_factory=list, max_length=40)
    title: str = Field(max_length=120)
    owner_name: str | None = Field(default=None, max_length=60)
    invited_emails: list[Email] = Field(default_factory=list, max_length=100)
    # How the agent takes part (the person decides on the review page): "local" connects their own
    # agent from their computer; "cloud" leaves a copy that runs from a pack (hosted servers only).
    hosting: Literal["local", "cloud"] = "local"
    knowledge: str | None = Field(default=None, max_length=100_000)   # how the agent works, for a copy of it (kept privately)
    skills: list[SkillName] = Field(default_factory=list, max_length=20)  # skills the person may hand to a cloud copy (names)
    # One line about each offered skill, and the ones this role relies on (ticked on the page; None: all of them).
    skill_notes: dict[SkillName, str] = Field(default_factory=dict)
    skills_recommended: list[SkillName] | None = Field(default=None, max_length=20)
    # What the session covered, as up to 10 topics, newest first. With topics, guests get these summaries
    # and no raw messages (`excerpts` is then left empty).
    topics: list[Topic] = Field(default_factory=list, max_length=10)

    @field_validator("skill_notes")
    @classmethod
    def short_notes(cls, notes):
        return {name: str(text).strip()[:300] for name, text in list(notes.items())[:20]}

    @field_validator("files")
    @classmethod
    def filenames_only(cls, names):
        if len(set(names)) != len(names) or any(
            not name.strip() or name in (".", "..") or "/" in name or "\\" in name
            or not name.isprintable() for name in names
        ):
            raise ValueError("Use unique filenames without paths")
        return names


class Selection(BaseModel):
    hosting: Literal["local", "cloud"] | None = None   # None (older pages): what the draft proposed
    agent_name: str | None = Field(default=None, max_length=48)   # the owner's name for the agent; None keeps the proposed one
    skills: list[int] = Field(default_factory=list, max_length=20)
    include_knowledge: bool = True
    intro: str | None = Field(default=None, max_length=svc.MAX_EXCERPT_CHARS)
    expiry: Literal["keep", "never", "1", "7", "30"] = "keep"
    title: str = Field(min_length=1, max_length=120)
    excerpts: list[int] = Field(default_factory=list, max_length=40)
    files: list[int] = Field(max_length=40)
    topics: list[TopicChoice] | None = Field(default=None, max_length=10)   # the topics kept, with the owner's edits
    knowledge: str | None = Field(default=None, max_length=100_000)         # the knowledge summary as the owner edited it
    guest_agent_access: Literal["open", "approval", "off"]
    access: Literal["link", "signed_in", "invited"]
    invited_emails: list[Email] = Field(default_factory=list, max_length=100)
    guests_can_post: bool
    guests_can_bring_agents: bool


def _subset(items, indices):
    selected = set(indices)
    if len(selected) != len(indices) or any(i < 0 or i >= len(items) for i in selected):
        raise svc.LinkError(400, "Invalid draft selection")
    return [v for i, v in enumerate(items) if i in selected]


DRAFT_TTL = timedelta(hours=1)
MCP_FIELD = "_mcp"  # {"draft_id", "user_id", "retry"}: a draft made through the Jam MCP server


def new_draft(db, body: SetupDraft, mcp: dict | None = None, secret: str | None = None) -> tuple[str, JamSetupDraft]:
    """Validate and store a private draft; (secret, row). Raises svc.LinkError.

    `secret` (the MCP server's, derived from the account and its retry key) makes
    a retried request land on the same primary key: a concurrent duplicate fails
    the insert and gets the stored draft back instead of a second one.
    """
    secret = secret or secrets.token_urlsafe(32)
    body.idempotency_key = secrets.token_urlsafe(32)
    svc._validate_publish(body)
    svc._parse_expiry(body.link_expires_at)
    svc.normalize_emails(body.invited_emails)
    now = svc._now()
    db.execute(delete(JamSetupDraft).where(JamSetupDraft.expires_at <= now))
    draft = body.model_dump(exclude={"workspace_name", "agent_display_name"})
    draft["excerpts"] = [{k: v for k, v in item.items() if v is not None} for item in draft["excerpts"]]
    if mcp:
        draft[MCP_FIELD] = mcp
    row = JamSetupDraft(key_hash=svc._sha(secret), draft=draft, expires_at=now + DRAFT_TTL)
    db.add(row)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        existing = db.get(JamSetupDraft, svc._sha(secret))
        if existing is None:
            raise
        return secret, existing
    return secret, row


@router.post("")
def create(body: SetupDraft, db: Session = Depends(get_db)):
    try:
        secret, _ = new_draft(db, body)
    except svc.LinkError as e:
        return _fail(e)
    return _ok({"setupUrl": svc.setup_url(secret), "setupToken": secret})


def mcp_drafts(db, user_id: str, lock=False):
    """This person's unexpired MCP drafts (few: drafts last an hour and are purged)."""
    query = select(JamSetupDraft).where(JamSetupDraft.expires_at > svc._now())
    rows = db.execute(query.with_for_update() if lock else query).scalars().all()
    return [r for r in rows if (r.draft or {}).get(MCP_FIELD, {}).get("user_id") == str(user_id)]


def draft_by_id(db, draft_id: str, user, lock=False):
    """An MCP draft, only for the account that made it (404 for anyone else)."""
    if user is not None and draft_id:
        for row in mcp_drafts(db, user.id, lock=lock):
            if secrets.compare_digest(str(row.draft[MCP_FIELD].get("draft_id", "")), str(draft_id)):
                return row
    raise svc.LinkError(404, "This draft doesn't exist, has expired, or belongs to another account.")


def _lookup(db, secret, lock=False, draft_id: str = "", authorization: str | None = None):
    if draft_id:
        user = resolve_current_user(db, authorization) if authorization else None
        if user is None:
            raise svc.LinkError(401, "Sign in with the account that asked for this jam.")
        return draft_by_id(db, draft_id, user, lock=lock)
    query = select(JamSetupDraft).where(JamSetupDraft.key_hash == svc._sha(secret))
    row = db.execute(query.with_for_update() if lock else query).scalar_one_or_none()
    if not row or svc._aware(row.expires_at) <= svc._now():
        raise svc.LinkError(404, "This setup link is invalid or expired. Ask your agent for a new one.")
    return row


def _publish_fields(draft: dict) -> dict:
    return {k: v for k, v in draft.items() if k != MCP_FIELD}


def _state(db, row):
    draft = dict(row.draft)
    draft.pop(MCP_FIELD, None)
    key = draft.pop("idempotency_key")
    data = {"status": "draft", "draft": draft}
    if row.published_workspace:
        link = db.execute(select(ThreadGuestLink).where(
            ThreadGuestLink.publish_key_hash == svc._sha("share-publish:" + key),
            ThreadGuestLink.workspace_id == row.published_workspace,
        )).scalar_one_or_none()
        if not link or link.revoked_at:
            raise svc.LinkError(410, "The jam has moved or its link was turned off.")
        data.update(status="published", jam=svc._publish_result(db, link, created=False))
        if draft.get("hosting") == "cloud":
            # What the agent still has to hand over for the cloud copy (files, skills, knowledge), and its state.
            from app.services.jam_cloud import copies
            copy = copies.for_jam(db, link.workspace_id, link.channel_name)
            data["copy"] = copies.describe(db, copy) if copy is not None else None
    data["cloudCopies"] = _cloud_available()
    return data


def _cloud_available() -> bool:
    from app.services.jam_cloud import copies
    return copies.enabled()


def _remember_local(db, row, owner) -> None:
    """The jam's agent runs on its owner's computer: keep the knowledge summary it wrote, so the owner
    can move it to the cloud later with one click."""
    from app.models import Workspace
    from app.services.jam_cloud import copies
    workspace = db.get(Workspace, row.published_workspace)
    channel = svc.share_thread(db, workspace) if workspace is not None else None
    if channel is None:
        return
    draft = row.draft
    copies.remember_local(db, workspace, channel, draft["agent_name"], created_by=(owner.email if owner is not None else None),
                          knowledge=draft.get("knowledge"), intro=draft.get("intro") or "", excerpts=list(draft.get("excerpts") or []),
                          agent_type=draft.get("agent_type"))
    db.commit()


def _make_copy(db, row, owner) -> None:
    """The jam was created with a cloud copy: register it, and seal its pack at once when nothing is missing."""
    from app.models import Channel, Workspace
    from app.services.jam_cloud import copies
    workspace = db.get(Workspace, row.published_workspace)
    channel = svc.share_thread(db, workspace) if workspace is not None else None
    if channel is None or copies.for_jam(db, workspace.id, channel.name) is not None:
        return
    draft = row.draft
    include = draft.get("include_knowledge") is not False
    copy = copies.create(db, workspace, channel, draft["agent_name"], created_by=(owner.email if owner is not None else None), draft={
        "intro": draft.get("intro") or "", "excerpts": list(draft.get("excerpts") or []), "files": list(draft.get("files") or []),
        "selected_skills": list(draft.get("skills") or []), "include_knowledge": include,
        "knowledge": (draft.get("knowledge") or "") if include else "",
    })
    db.commit()
    progress = copies.pack_progress(db, copy)
    if not progress["missingFiles"] and not progress["missingSkills"] and (progress["knowledge"] or not include):
        try:
            copies.seal(db, copy)   # nothing to wait for: the copy starts its readiness check now
        except copies.CopyError as e:
            copy.status, copy.error = "failed", e.message
            db.commit()


@router.get("")
def status(x_jam_setup: str = Header(""), x_jam_draft: str = Header(""), authorization: str | None = Header(None),
           db: Session = Depends(get_db)):
    try:
        return _ok(_state(db, _lookup(db, x_jam_setup, draft_id=x_jam_draft, authorization=authorization)))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/confirm")
def confirm(selection: Selection, x_jam_setup: str = Header(""), x_jam_draft: str = Header(""),
            authorization: str | None = Header(None), db: Session = Depends(get_db)):
    try:
        row = _lookup(db, x_jam_setup, lock=True, draft_id=x_jam_draft, authorization=authorization)
        if not row.published_workspace:
            owner = resolve_current_user(db, authorization) if authorization else None
            if authorization and owner is None:
                raise svc.LinkError(401, "Your sign-in expired. Sign in again to create this jam.")
            selected = selection.model_dump()
            # The agent proposes its name; the owner may have changed it on the page.
            name = (selected.pop("agent_name") or "").strip()
            if name:
                if not svc.AGENT_NAME_RE.match(name):
                    raise svc.LinkError(400, "Use 1-48 letters, digits, '-' or '_' for the agent's name, starting with a letter or digit.")
                selected["agent_name"] = name
            if "intro" not in selection.model_fields_set:
                selected.pop("intro")  # Older clients keep the proposed opening message.
            expiry = selected.pop("expiry")
            if expiry != "keep":
                selected["link_expires_at"] = None if expiry == "never" else (
                    svc._now() + timedelta(days=int(expiry))
                ).isoformat()
            if not selection.guests_can_post:
                selected.update(guest_agent_access="off", guests_can_bring_agents=False)
            selected["hosting"] = hosting = selection.hosting or row.draft.get("hosting") or "local"
            if hosting == "cloud" and not _cloud_available():
                raise svc.LinkError(400, "Cloud copies aren't available on this server. Choose “Live on my computer”.")
            if (hosting == "local" and selected["guest_agent_access"] == "open" and selection.guests_can_post
                    and selection.access != "invited"):
                # A live agent runs on the owner's computer: without their approval, only invited people may ask it.
                raise svc.LinkError(400, "Requests that run without your approval need an invite-only jam, because this agent "
                                         "runs on your computer. Keep approval on, make the jam invite-only, or use a cloud copy.")
            offered = row.draft.get("topics") or []
            chosen_topics = selected.pop("topics")
            edited_knowledge = selected.pop("knowledge")
            if edited_knowledge is not None:
                selected["knowledge"] = edited_knowledge.strip()   # the owner read it and may have changed it
            selected["files"] = _subset(row.draft["files"], selected["files"])
            if offered:
                # The session is shared as topic summaries: the ones kept, each as the owner left it. No raw messages.
                picks = chosen_topics if chosen_topics is not None else [{"index": i, "summary": None} for i in range(len(offered))]
                if len({p["index"] for p in picks}) != len(picks) or any(p["index"] >= len(offered) for p in picks):
                    raise svc.LinkError(400, "Invalid draft selection")
                selected["excerpts"] = [
                    {"author": "agent", "kind": "topic",
                     "text": topic_text(offered[p["index"]]["title"], p["summary"] if (p.get("summary") or "").strip() else offered[p["index"]]["summary"])}
                    for p in sorted(picks, key=lambda p: p["index"])]
            else:
                selected["excerpts"] = _subset(row.draft["excerpts"], selected["excerpts"])
            selected["skills"] = _subset(row.draft.get("skills") or [], selected["skills"]) if hosting == "cloud" else []
            if hosting == "cloud":
                selected["agent_type"] = "cloud:jam-copy"
            selected["invited_emails"] = svc.normalize_emails(selection.invited_emails) if selection.access == "invited" else []
            if selection.access == "invited" and not selected["invited_emails"]:
                raise svc.LinkError(400, "Enter at least one invited email address.")
            row.draft = {**row.draft, **selected}
            svc.publish(db, PublishRequest(**_publish_fields(row.draft)), owner, setup_draft=row)
            if row.draft.get("hosting") == "cloud" and row.published_workspace:
                _make_copy(db, row, owner)
            elif row.published_workspace and _cloud_available():
                _remember_local(db, row, owner)
            if MCP_FIELD in row.draft and row.published_workspace:
                # A remote client adds the chosen files' contents afterwards (add_jam_file): only these.
                from app.models import Workspace
                published = db.get(Workspace, row.published_workspace)
                if published is not None:
                    svc._set_share_flag(db, published, mcp_files=list(row.draft.get("files") or []))
                    db.commit()
        return _ok(_state(db, row))
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
