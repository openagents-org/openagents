"""Private review links. Only the confirmation POST creates a shared thread.

A draft is opened either with its setup secret (X-Jam-Setup: what a local agent
hands the person) or, for drafts made through the Jam MCP server, with its
draft id (X-Jam-Draft) plus the signed-in account that made it: the model only
ever sees the id, which is useless without that person's sign-in.
"""
from datetime import timedelta
import re
import secrets
from typing import Annotated, Literal

from fastapi import APIRouter, Body, Depends, Header, Request, Response
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.models import JamSetupDraft, ThreadGuestLink
from app.routers.guest_links import PublishRequest, _fail, _ok
from app.services import guest_links as svc
from app.services import jam_analytics

router = APIRouter(prefix="/v1/jam/setup", tags=["share"], dependencies=[Depends(jam_analytics.remember)])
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
    # Left out: the agent has no proposal, and the page starts on a cloud copy where one can run.
    hosting: Literal["local", "cloud"] | None = None
    knowledge: str | None = Field(default=None, max_length=100_000)   # how the agent works, for a copy of it (kept privately)
    knowledge_summary: str | None = Field(default=None, max_length=300)  # one sentence on what that covers, shown before it is expanded
    skills: list[SkillName] = Field(default_factory=list, max_length=20)  # skills the person may hand to a cloud copy (names)
    # One line about each offered skill, and the ones this role relies on (ticked on the page; None: all of them).
    skill_notes: dict[SkillName, str] = Field(default_factory=dict)
    skills_recommended: list[SkillName] | None = Field(default=None, max_length=20)
    # What the session covered, as up to 10 topics, newest first. With topics, guests get these summaries
    # and no raw messages (`excerpts` is then left empty).
    topics: list[Topic] = Field(default_factory=list, max_length=10)

    @model_validator(mode="before")
    @classmethod
    def _notes(cls, data):
        """Notes were called topics: `notes` is the name now, `topics` still works."""
        if isinstance(data, dict) and "notes" in data and not data.get("topics"):
            data = {**data, "topics": data["notes"]}
            data.pop("notes")
        return data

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
    owner_name: str | None = Field(default=None, max_length=60)   # how guests see the owner, as typed on the page; None keeps the draft's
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
    # Findings of our own guardrail the owner marked "not a secret" (services/jam_safety).
    safety_ignore: list[Annotated[str, Field(max_length=64)]] = Field(default_factory=list, max_length=100)


def _subset(items, indices):
    selected = set(indices)
    if len(selected) != len(indices) or any(i < 0 or i >= len(items) for i in selected):
        raise svc.LinkError(400, "Invalid draft selection")
    return [v for i, v in enumerate(items) if i in selected]


THIN_TOPIC_CHARS = 400


def draft_notes(body: "SetupDraft") -> list[str]:
    """What would have made the draft better for guests. Advice for the agent, never a refusal and
    never a reason to send the draft again: the person edits the topics on the setup page."""
    notes = []
    thin = [topic.title for topic in body.topics if len(topic.summary.strip()) < THIN_TOPIC_CHARS]
    if thin:
        notes.append("These notes are only a sentence or two: " + "; ".join(f'"{title}"' for title in thin) + ". Guests weren't in the session: "
                     "say what was asked for, what was done, the decisions and why, the result and how to use it (150-600 words each), "
                     "or merge a thin note into a neighbour. Keep this draft: the person can extend a note on the setup page.")
    texts = [topic.summary for topic in body.topics]
    if texts and not any(re.search(r"(?m)^\s*(\||[-*] |\d+\. )|```|https?://|#\d+", text) for text in texts):
        notes.append("None of the notes has a table, a list, an identifier or a link. A note carries the result itself: copy over the "
                     "answers you gave in the session (tables with their rows, lists, PR and issue numbers, links, commands), don't describe them.")
    if len(body.topics) == 1 and len(body.topics[0].summary) > 1500:
        notes.append("There is one long note. If the session answered more than one question, give each its own note, with its own title.")
    if (body.knowledge or "").strip() and not (body.knowledge_summary or "").strip():
        notes.append('Add "knowledge_summary": one short sentence saying what the knowledge summary covers. The setup page shows it in place of the full text.')
    return notes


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
    # Drafts that ran out go, with everything that was uploaded to them.
    from app.services.jam_cloud import draft_files
    draft_files.purge_expired(db)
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
    jam_analytics.draft_created(row.key_hash, body, from_app=mcp is not None)
    return secret, row


@router.post("")
def create(body: SetupDraft, db: Session = Depends(get_db)):
    try:
        secret, _ = new_draft(db, body)
    except svc.LinkError as e:
        return _fail(e)
    return _ok({"setupUrl": svc.setup_url(secret), "setupToken": secret, "notes": draft_notes(body)})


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
    from app.services import jam_safety
    from app.services.jam_cloud import draft_files
    return {k: v for k, v in draft.items() if k not in (MCP_FIELD, jam_safety.FIELD, "safety_ignore") and k not in draft_files.PRIVATE}


# ── Safety checks on what the jam would share (services/jam_safety) ──

def _safety_items(row) -> dict:
    """Every piece of the draft as the agent proposed it, {where: item}. `where` is what the page selects by."""
    from app.services import jam_safety as safety
    from app.services.jam_cloud import draft_files
    draft, out = row.draft, {}

    def add(where, label, text):
        out[where] = safety.item(where, label, text)
    add("title", "Title", draft.get("title") or "")
    add("intro", "Opening message", draft.get("intro") or "")
    for i, topic in enumerate(draft.get("topics") or []):
        add(f"topic:{i}", f"Note “{topic.get('title') or i + 1}”", topic_text(topic.get("title") or "", topic.get("summary") or ""))
    if not draft.get("topics"):
        for i, excerpt in enumerate(draft.get("excerpts") or []):
            add(f"excerpt:{i}", f"Message {i + 1}", (excerpt or {}).get("text") or "")
    add("knowledge", "Knowledge", draft.get("knowledge") or "")
    uploaded = draft_files.uploads(draft)
    for name in draft.get("files") or []:
        if name not in uploaded:
            continue   # not handed over yet: added after Create jam, from the computer
        text = None
        if uploaded[name].get("bytes", 0) <= safety.MAX_TEXT_FILE_BYTES:
            try:
                data, kind = draft_files.read_file(row, name)
                text = safety.text_of_file(data, kind)
            except Exception:   # storage hiccup: shown as "not checked", never as "passed"
                text = None
        add(f"file:{name}", f"File {name}", text)
    for name, folder in draft_files.skills(draft).items():
        add(f"skill:{name}", f"Skill {name}", "\n\n".join(f"# {path}\n{text}" for path, text in sorted(folder.items())))
    return out


def _final_items(row, proposed: dict, selection: "Selection") -> list:
    """What Create jam would share with this selection, the owner's edits included."""
    from app.services import jam_safety as safety
    draft = row.draft
    hosting = selection.hosting or draft.get("hosting") or "local"
    out = [safety.item("title", "Title", selection.title)]
    intro = selection.intro if "intro" in selection.model_fields_set else draft.get("intro")
    out.append(safety.item("intro", "Opening message", intro or ""))
    offered = draft.get("topics") or []
    if offered:
        picks = selection.topics if selection.topics is not None else [TopicChoice(index=i) for i in range(len(offered))]
        for pick in picks:
            if pick.index < len(offered):
                topic = offered[pick.index]
                summary = pick.summary if (pick.summary or "").strip() else topic.get("summary") or ""
                out.append(safety.item(f"topic:{pick.index}", f"Note “{topic.get('title')}”", topic_text(topic.get("title") or "", summary)))
    else:
        out += [proposed[f"excerpt:{i}"] for i in selection.excerpts if f"excerpt:{i}" in proposed]
    names = draft.get("files") or []
    out += [proposed[f"file:{names[i]}"] for i in selection.files if 0 <= i < len(names) and f"file:{names[i]}" in proposed]
    if hosting == "cloud":
        if selection.include_knowledge:
            knowledge = selection.knowledge if selection.knowledge is not None else draft.get("knowledge")
            out.append(safety.item("knowledge", "Knowledge", knowledge or ""))
        skills = draft.get("skills") or []
        out += [proposed[f"skill:{skills[i]}"] for i in selection.skills if 0 <= i < len(skills) and f"skill:{skills[i]}" in proposed]
    return out


def _keep_safety(row, cache: dict, items) -> None:
    """Store the results for the texts that still matter (bounded)."""
    from app.services import jam_safety as safety
    wanted = {safety._hash(one["text"]) for one in items if one.get("text")}
    kept = {digest: result for digest, result in cache.items() if digest in wanted}
    for digest, result in cache.items():   # recent edits stay useful while the owner types
        if len(kept) >= 200:
            break
        kept.setdefault(digest, result)
    row.draft = {**row.draft, safety.FIELD: kept}


@router.post("/safety")
def safety_check(x_jam_setup: str = Header(""), x_jam_draft: str = Header(""), authorization: str | None = Header(None),
                 db: Session = Depends(get_db)):
    """Run the safety checks on the draft as proposed; the page shows each checker's result.

    Slow (a model reads the text), so the page calls it once the draft is on screen. The database
    connection is given back while the checkers work.
    """
    from app.services import jam_safety as safety
    try:
        row = _lookup(db, x_jam_setup, draft_id=x_jam_draft, authorization=authorization)
        items = list(_safety_items(row).values())
        cache = dict(row.draft.get(safety.FIELD) or {})
        db.rollback()
        cache = safety.run(items, cache)
        row = _lookup(db, x_jam_setup, lock=True, draft_id=x_jam_draft, authorization=authorization)
        if not row.published_workspace:
            _keep_safety(row, {**(row.draft.get(safety.FIELD) or {}), **cache}, items)
            db.commit()
        return _ok({"safety": safety.report(items, cache)})
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


def _state(db, row):
    from app.services import jam_additions
    from app.services.jam_cloud import draft_files
    if jam_additions.is_addition(row):
        return jam_additions.state(db, row)   # an addition to a jam that exists
    draft = dict(row.draft)
    draft.pop(MCP_FIELD, None)
    draft.pop("_safety", None)
    draft.pop("safety_ignore", None)
    key = draft.pop("idempotency_key")
    uploaded, skill_folders, added = draft.pop(draft_files.UPLOADS, None) or {}, draft.pop(draft_files.SKILLS, None) or {}, draft.pop("_added", None) or []
    data = {"status": "draft", "draft": draft,
            # What the agent has handed to the private draft so far: the page previews the files, and
            # Create jam adds the ones kept. `filesAdded` (after Create jam): already in the jam, with ids.
            "draftUploads": draft_files.available(),
            "uploads": {"files": uploaded, "skills": {name: sorted(folder) for name, folder in skill_folders.items()}},
            "filesAdded": added}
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


def _add_draft_files(db, row) -> None:
    """Create jam: the files the person kept, already uploaded to the draft, become the jam's files.
    Whatever was uploaded is then deleted from the draft, kept or not."""
    import base64
    from anyio.from_thread import run as run_async
    from app.models import Workspace
    from app.routers.files import Base64UploadRequest, upload_file_base64
    from app.services.jam_cloud import draft_files
    uploaded = draft_files.uploads(row.draft)
    if not uploaded:
        return
    workspace = db.get(Workspace, row.published_workspace)
    channel = svc.share_thread(db, workspace) if workspace is not None else None
    added = []
    for name in (row.draft.get("files") or []) if channel is not None else []:
        if name not in uploaded:
            continue
        try:
            data, kind = draft_files.read_file(row, name)
            body = Base64UploadRequest(filename=name, content_base64=base64.b64encode(data).decode(), content_type=kind,
                                       channel_name=channel.name, network=str(workspace.id), source=f"openagents:{row.draft['agent_name']}")
            response = run_async(lambda: upload_file_base64(body, x_workspace_token=workspace.password_hash, authorization=None, db=db))
            import json as _json
            result = response if isinstance(response, dict) else _json.loads(bytes(response.body).decode())
            file_id = (result.get("data") or {}).get("id")
            if file_id:
                added.append({"name": name, "id": file_id})
        except Exception:   # the agent still has the file: it uploads what is missing after Create jam
            db.rollback()
            import logging
            logging.getLogger(__name__).exception("jam setup: a draft file could not be added to the jam")
    row.draft = {**{k: v for k, v in row.draft.items() if k != draft_files.UPLOADS}, "_added": added}
    db.commit()
    draft_files.purge(row.key_hash)


def _make_copy(db, row, owner) -> None:
    """The jam was created with a cloud copy: register it and seal its pack at once.

    The agent that prepared the draft has stopped by now (it hands over the link and ends its turn), so
    the copy is built from what the draft holds: files and skills that never reached it are left out.
    A draft made through the Jam tools (MCP) is the exception: that client adds the chosen files when
    the person returns to it, so its copy waits for them."""
    from app.models import Channel, Workspace
    from app.services.jam_cloud import copies
    workspace = db.get(Workspace, row.published_workspace)
    channel = svc.share_thread(db, workspace) if workspace is not None else None
    if channel is None or copies.for_jam(db, workspace.id, channel.name) is not None:
        return
    draft = row.draft
    include = draft.get("include_knowledge") is not False
    # Skills handed to the draft before approval: the ones kept go into the copy whole (the folder's files).
    from app.services.jam_cloud import draft_files
    folders = {name: folder for name, folder in draft_files.skills(draft).items() if name in (draft.get("skills") or [])}
    files, kept_skills = list(draft.get("files") or []), list(draft.get("skills") or [])
    if MCP_FIELD not in draft:
        in_jam = {item["name"] for item in draft.get("_added") or []}
        files = [name for name in files if name in in_jam]
        kept_skills = [name for name in kept_skills if name in folders]
        include = include and bool((draft.get("knowledge") or "").strip())
    copy = copies.create(db, workspace, channel, draft["agent_name"], created_by=(owner.email if owner is not None else None), draft={
        "intro": draft.get("intro") or "", "excerpts": list(draft.get("excerpts") or []), "files": files,
        "selected_skills": kept_skills, "include_knowledge": include,
        "knowledge": (draft.get("knowledge") or "") if include else "",
        "skills": {name: folder["SKILL.md"] for name, folder in folders.items()},
        "skill_files": {name: folder for name, folder in folders.items() if len(folder) > 1},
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
        row = _lookup(db, x_jam_setup, draft_id=x_jam_draft, authorization=authorization)
        from app.services import jam_additions
        jam_analytics.setup_opened(db, row, authorization, addition=jam_additions.is_addition(row))
        return _ok(_state(db, row))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/confirm")
def confirm(selection: Selection, x_jam_setup: str = Header(""), x_jam_draft: str = Header(""),
            authorization: str | None = Header(None), db: Session = Depends(get_db)):
    try:
        row = _lookup(db, x_jam_setup, lock=True, draft_id=x_jam_draft, authorization=authorization)
        from app.services import jam_additions
        if jam_additions.is_addition(row):
            raise svc.LinkError(400, "This is an addition to a jam that exists. Use Add to jam.")
        if not row.published_workspace:
            owner = resolve_current_user(db, authorization) if authorization else None
            if authorization and owner is None:
                raise svc.LinkError(401, "Your sign-in expired. Sign in again to create this jam.")
            # Nothing with a secret in it becomes a jam: the selection is read as it would be shared.
            from app.services import jam_safety as safety
            final = _final_items(row, _safety_items(row), selection)
            checked = safety.run(final, row.draft.get(safety.FIELD))
            _keep_safety(row, checked, final)
            verdict = safety.report(final, checked, ignored=selection.safety_ignore)
            if verdict["blocked"]:
                db.commit()   # keep what was just read, so the page shows it without asking again
                raise svc.LinkError(409, safety.blocked_message(verdict), data={"safety": verdict})
            selected = selection.model_dump()
            selected.pop("safety_ignore", None)
            # The agent proposes its name; the owner may have changed it on the page.
            name = (selected.pop("agent_name") or "").strip()
            if name:
                if not svc.AGENT_NAME_RE.match(name):
                    raise svc.LinkError(400, "Use 1-48 letters, digits, '-' or '_' for the agent's name, starting with a letter or digit.")
                selected["agent_name"] = name
            # The agent doesn't ask for the person's name: they see it, or enter it, on the page.
            shown_as = svc.clean_name(selected.pop("owner_name"), 60)
            if shown_as:
                selected["owner_name"] = shown_as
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
            if row.published_workspace:
                from app.models import Workspace as _Workspace
                jam_analytics.created(db, db.get(_Workspace, row.published_workspace), authorization, draft_key=row.key_hash,
                                      hosting=hosting, topics=len(selected.get("excerpts") or []), files=len(selected.get("files") or []),
                                      skills=len(selected.get("skills") or []), access=selection.access,
                                      from_app=MCP_FIELD in row.draft)
                _add_draft_files(db, row)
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


class AddSelection(BaseModel):
    topics: list[TopicChoice] = Field(default_factory=list, max_length=10)   # the topics kept, with the person's edits
    files: list[int] = Field(default_factory=list, max_length=40)
    # The owner's decision on the agent's knowledge: the text as they left it, or None to leave it as it is.
    knowledge: str | None = Field(default=None, max_length=100_000)
    safety_ignore: list[Annotated[str, Field(max_length=64)]] = Field(default_factory=list, max_length=100)


@router.post("/add")
def add_to_jam(selection: AddSelection, x_jam_setup: str = Header(""), db: Session = Depends(get_db)):
    """"Add to jam": what the person kept of the agent's addition goes into the jam (services/jam_additions)."""
    from app.services import jam_additions, jam_safety as safety
    try:
        row = _lookup(db, x_jam_setup, lock=True)
        if not jam_additions.is_addition(row):
            raise svc.LinkError(400, "This draft starts a new jam. Use Create jam.")
        if not row.published_workspace:
            offered, names = row.draft.get("topics") or [], row.draft.get("files") or []
            if len({p.index for p in selection.topics}) != len(selection.topics) or any(p.index >= len(offered) for p in selection.topics) \
                    or len(set(selection.files)) != len(selection.files) or any(i < 0 or i >= len(names) for i in selection.files):
                raise svc.LinkError(400, "Invalid selection")
            topics = [{"title": offered[p.index]["title"],
                       "summary": p.summary if (p.summary or "").strip() else offered[p.index]["summary"], "index": p.index}
                      for p in sorted(selection.topics, key=lambda p: p.index)]
            knowledge = selection.knowledge if "knowledge" in row.draft else None
            if not topics and not selection.files and knowledge is None:
                raise svc.LinkError(400, "Keep at least one note or file to add.")
            # The same safety check as before a jam is created, on what would be added as it is now.
            proposed = _safety_items(row)
            final = [safety.item(f"topic:{t['index']}", f"Note “{t['title']}”", topic_text(t["title"], t["summary"])) for t in topics]
            final += [proposed[f"file:{names[i]}"] for i in selection.files if f"file:{names[i]}" in proposed]
            if knowledge is not None:
                final.append(safety.item("knowledge", "Knowledge", knowledge))
            checked = safety.run(final, row.draft.get(safety.FIELD))
            _keep_safety(row, checked, final)
            verdict = safety.report(final, checked, ignored=selection.safety_ignore)
            if verdict["blocked"]:
                db.commit()
                raise svc.LinkError(409, safety.blocked_message(verdict), data={"safety": verdict})
            jam_additions.apply(db, row, topics=topics, file_names=[names[i] for i in selection.files], knowledge=knowledge)
        return _ok(_state(db, row))
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


# ── Files and skills handed to the draft before approval (services/jam_cloud/draft_files) ──

def _draft_error(e):
    return _fail(svc.LinkError(e.status, e.message))


@router.put("/files/{name}")
async def put_draft_file(name: str, request: Request, x_jam_setup: str = Header(""), db: Session = Depends(get_db)):
    """The agent uploads one listed file to the private draft (raw body). Only the person with the setup link can open it."""
    from app.services.jam_cloud import draft_files
    if int(request.headers.get("content-length") or 0) > draft_files.MAX_FILE_BYTES:
        return _draft_error(draft_files.DraftFileError(413, f"Files are limited to {draft_files.MAX_FILE_BYTES // (1024 * 1024)} MB each."))
    data = await request.body()

    def store():
        row = _lookup(db, x_jam_setup, lock=True)
        return draft_files.put_file(db, row, name, data, request.headers.get("content-type"))
    import asyncio
    try:
        return _ok({"name": name, **(await asyncio.to_thread(store))})
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
    except draft_files.DraftFileError as e:
        db.rollback()
        return _draft_error(e)


@router.get("/files/{name}")
def get_draft_file(name: str, x_jam_setup: str = Header(""), x_jam_draft: str = Header(""), authorization: str | None = Header(None),
                   db: Session = Depends(get_db)):
    """An uploaded file, for the setup page's preview. Served as a download that no browser renders as a page."""
    from app.services.jam_cloud import draft_files
    try:
        row = _lookup(db, x_jam_setup, draft_id=x_jam_draft, authorization=authorization)
        data, kind = draft_files.read_file(row, name)
    except svc.LinkError as e:
        return _fail(e)
    except draft_files.DraftFileError as e:
        return _draft_error(e)
    return Response(content=data, media_type=kind, headers={
        "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
        "Content-Security-Policy": "sandbox; default-src 'none'"})


class SkillFolder(BaseModel):
    files: dict[str, str]   # relative path → text; `SKILL.md` required


@router.put("/skills/{name}")
def put_draft_skill(name: str, body: SkillFolder, x_jam_setup: str = Header(""), db: Session = Depends(get_db)):
    """The agent hands one offered skill's folder (its text files) to the private draft."""
    from app.services.jam_cloud import draft_files
    try:
        row = _lookup(db, x_jam_setup, lock=True)
        return _ok(draft_files.put_skill(db, row, name, body.files))
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
    except draft_files.DraftFileError as e:
        db.rollback()
        return _draft_error(e)
