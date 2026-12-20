"""A cloud copy's life: created with the jam, given its pack, checked, then
asked by people. Each request becomes a run at the provider, paid by the asker.

Everything here returns quickly: runs are asynchronous and their progress and
result arrive through `on_event` (the provider's callback).
"""
import hashlib
import hmac
import logging
import re
import secrets
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.config import config
from app.models import Channel, CloudAgentConfig, EventRecord, FileRecord, ThreadGuest, User, Workspace, WorkspaceMember
from app.services.jam_cloud import guard, packs, provider, storage
from app.services.jam_cloud.models import JamCopy, JamCopyRun, JamPack, JamWorkspaceVersion, ensure_tables

logger = logging.getLogger(__name__)

AGENT_TYPE = "cloud:jam-copy"
PROVIDER = "jam-copy"          # CloudAgentConfig.provider of a copy
GUEST_CAPABILITY = "guest_turns"
ACTIVE = ("waiting", "starting", "queued", "running")
FINAL = ("done", "failed", "timeout", "out_of_credits", "cancelled", "refused")
THREAD_MESSAGES, THREAD_CHARS = 12, 2000
KEEP_WORKSPACE_VERSIONS = 5
ARTIFACTS_PER_RUN, ARTIFACT_MAX_BYTES = 8, 5 * 1024 * 1024
READINESS_PROMPT = ("This is a readiness check before people start asking you. In two short sentences, introduce "
                    "yourself to the people in this jam: what you can help with here, based on your instructions. "
                    "Don't use any tools.")
_SKIP_DIRS = {"node_modules", ".venv", "venv", "__pycache__", ".cache", ".pack", ".jam", ".git"}


class CopyError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


# A run whose reply or files carried a copy of the copy's knowledge: recorded on the run, shown to the owner.
BLOCKED = "knowledge_blocked"
GUARD_FILE_BYTES, GUARD_FILES, GUARD_TOTAL_BYTES = 2 * 1024 * 1024, 200, 20 * 1024 * 1024


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _sha(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def enabled() -> bool:
    # The session secret signs who pays for a request (stamp_payer); without it nobody could be charged.
    return bool(config.JAM_COPIES_ENABLED and config.WORKSPACE_SESSION_SECRET and storage.configured() and provider.enabled())


# ── Finding ────────────────────────────────────────────────────────────────

def for_jam(db, workspace_id, channel_name) -> Optional[JamCopy]:
    if not ensure_tables(db):
        return None
    return db.execute(select(JamCopy).where(JamCopy.workspace_id == str(workspace_id), JamCopy.channel_name == channel_name)
                      .order_by(JamCopy.created_at)).scalars().first()


def cloud_copy_for(db, workspace_id, channel_name) -> Optional[JamCopy]:
    """The jam's cloud copy, or None when its agent runs on its owner's computer (a record may still
    exist then: it keeps what a copy would be built from)."""
    found = for_jam(db, workspace_id, channel_name)
    return found if found is not None and (found.draft or {}).get("mode") != "local" else None


def for_agent(db, workspace_id, agent_name) -> Optional[JamCopy]:
    if not ensure_tables(db):
        return None
    return db.execute(select(JamCopy).where(JamCopy.workspace_id == str(workspace_id), JamCopy.agent_name == agent_name)
                      .order_by(JamCopy.created_at)).scalars().first()


def _member(db, copy) -> Optional[WorkspaceMember]:
    return db.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == copy.workspace_id,
                                                    WorkspaceMember.agent_name == copy.agent_name)).scalar_one_or_none()


def _set_status(db, copy, status, error=None):
    copy.status, copy.error = status, error
    member = _member(db, copy)
    if member is not None:
        member.status = "online" if status == "ready" else "offline"


# ── Creating and packing ───────────────────────────────────────────────────

def create(db, workspace: Workspace, channel: Channel, agent_name: str, *, created_by: Optional[str], draft: dict) -> JamCopy:
    """Make the jam's agent a cloud copy (called when the jam is created with hosting = cloud)."""
    if not ensure_tables(db):
        raise CopyError(503, "Cloud copies aren't available on this server.")
    copy = JamCopy(workspace_id=str(workspace.id), channel_name=channel.name, agent_name=agent_name, provider=provider.NAME,
                   status="waiting_for_pack", created_by=created_by, draft=draft)
    db.add(copy)
    _attach(db, workspace, agent_name)
    db.flush()
    return copy


def _attach(db, workspace: Workspace, agent_name: str) -> Optional[WorkspaceMember]:
    """The jam's agent is the cloud copy from now on: its member row and the cloud routing say so."""
    member = db.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == workspace.id,
                                                      WorkspaceMember.agent_name == agent_name)).scalar_one_or_none()
    if member is not None:
        member.agent_type, member.status = AGENT_TYPE, "offline"
        member.capabilities = [GUEST_CAPABILITY]   # a copy takes anyone's request: it holds nothing of the owner's
        member.description = member.description or "Cloud copy"
    if db.execute(select(CloudAgentConfig).where(CloudAgentConfig.workspace_id == workspace.id,
                                                 CloudAgentConfig.agent_name == agent_name)).scalar_one_or_none() is None:
        db.add(CloudAgentConfig(workspace_id=str(workspace.id), agent_name=agent_name, provider=PROVIDER, model="standard",
                                category=PROVIDER, api_key="-", status="active"))
    return member


# ── Moving with its jam into one of the owner's workspaces ─────────────────

BUSY_STATES = ("waiting", "starting", "queued", "running")


def check_movable(db, workspace: Workspace, copy: JamCopy) -> None:
    """A copy follows its jam into a workspace unless it is answering right now, or the jam is public."""
    busy = db.execute(select(func.count()).select_from(JamCopyRun).where(
        JamCopyRun.copy_id == copy.id, JamCopyRun.state.in_(BUSY_STATES))).scalar()
    if busy:
        raise CopyError(409, f"{copy.agent_name} is answering right now. Move the jam once it has finished.")
    from app.services import jam_fork
    if jam_fork.is_published(workspace):
        # A public jam has an address, a place in the feed and forks that are made from this copy.
        raise CopyError(409, "This jam is public. Make it private first (Publish, then Unpublish), then move it.")


def follow_jam(db, source: Workspace, channel_name: str, target: Workspace, new_channel_name: str) -> None:
    """The jam's thread now lives in `target` as `new_channel_name`: its copy record (a cloud copy, or
    what a local agent's copy would be built from), the copy's runs and the comments on its artifacts
    point there. The pack and the saved files are stored under the copy's id, so they stay where they are."""
    if not ensure_tables(db):
        return
    from .models import JamComment
    for copy in db.execute(select(JamCopy).where(JamCopy.workspace_id == str(source.id),
                                                 JamCopy.channel_name == channel_name)).scalars().all():
        cloud = (copy.draft or {}).get("mode") != LOCAL
        copy.workspace_id, copy.channel_name = str(target.id), new_channel_name
        for run in db.execute(select(JamCopyRun).where(JamCopyRun.copy_id == copy.id)).scalars():
            run.workspace_id, run.channel_name = str(target.id), new_channel_name
        if cloud:
            db.flush()
            _attach(db, target, copy.agent_name)          # the member is a copy there too, routed to the cloud
            _set_status(db, copy, copy.status, copy.error)  # ready stays ready: nothing is rebuilt
    for comment in db.execute(select(JamComment).where(JamComment.workspace_id == str(source.id),
                                                       JamComment.channel_name == channel_name)).scalars():
        comment.workspace_id, comment.channel_name = str(target.id), new_channel_name


# ── Local or cloud: one agent, switched by its owner ───────────────────────
#
# A jam has one agent of its owner's. It runs on the owner's computer or as a cloud copy, and the
# owner can switch. The copy's record exists either way: for a local agent it only keeps what a
# copy would be built from (the knowledge summary written at setup), so moving to the cloud is
# one click and needs nothing more from the owner's computer.

LOCAL, CLOUD = "local", "cloud"


def mode(copy: Optional[JamCopy]) -> str:
    return LOCAL if copy is None or (copy.draft or {}).get("mode") == LOCAL else CLOUD


def remember_local(db, workspace: Workspace, channel: Channel, agent_name: str, *, created_by: Optional[str],
                   knowledge: Optional[str], intro: str, excerpts: list, agent_type: Optional[str]) -> Optional[JamCopy]:
    """A jam created with a local agent: keep its knowledge summary so it can move to the cloud later."""
    if not ensure_tables(db) or for_jam(db, workspace.id, channel.name) is not None:
        return None
    knowledge = (knowledge or "")[:packs.MAX_KNOWLEDGE_CHARS]
    copy = JamCopy(workspace_id=str(workspace.id), channel_name=channel.name, agent_name=agent_name, provider=provider.NAME,
                   status="off", created_by=created_by,
                   draft={"mode": LOCAL, "intro": intro or "", "excerpts": list(excerpts or []), "files": [], "selected_skills": [],
                          "knowledge": knowledge, "include_knowledge": bool(knowledge.strip()), "local_agent": {"type": agent_type}})
    db.add(copy)
    db.flush()
    return copy


def _jam_setup(db, workspace: Workspace, channel: Channel) -> dict:
    """What the jam was shared with, read back from the conversation: the opening message and the excerpts."""
    rows = db.execute(select(EventRecord).where(EventRecord.network_id == workspace.id, EventRecord.target == f"channel/{channel.name}",
                                                EventRecord.type == "workspace.message.posted").order_by(EventRecord.timestamp).limit(200)).scalars().all()
    intro, excerpts = "", []
    for row in rows:
        kind = (row.metadata_ or {}).get("share_seed_kind")
        text = (row.payload or {}).get("content") or ""
        if kind == "intro":
            intro = text
        elif kind == "excerpt" and text.strip():
            excerpts.append({"author": "agent" if (row.source or "").startswith("openagents:") else "owner", "text": text})
    return {"intro": intro, "excerpts": excerpts[:packs.MAX_EXCERPTS] if hasattr(packs, "MAX_EXCERPTS") else excerpts[:40]}


def _current_file_names(db, copy_like_workspace_id: str, channel_name: str, agent_name: str) -> list:
    """The jam's files as they are now, by the name a copy works on them under."""
    prefix, names = f"jam/{agent_name}/", []
    for record in db.execute(select(FileRecord).where(FileRecord.workspace_id == copy_like_workspace_id, FileRecord.channel_name == channel_name,
                                                      FileRecord.status == "active").order_by(FileRecord.created_at.desc())).scalars():
        name = record.filename[len(prefix):] if record.filename.startswith(prefix) else _STAMPED.sub("", record.filename.rsplit("/", 1)[-1])
        if name and "/" not in name and name not in names and packs.safe_file_name(name):
            names.append(name)
    return names[:packs.MAX_FILES]


def move_to_cloud(db, workspace: Workspace, channel: Channel, agent_name: str, *, moved_by: Optional[str], notice: bool = True) -> JamCopy:
    """The owner moves the jam's agent to the cloud: a copy built from the saved knowledge summary and
    the jam's files replaces the agent on their computer, under the same name."""
    from app.services import guest_links as svc
    if not enabled():
        raise CopyError(503, "Cloud copies aren't available on this server.")
    copy = for_jam(db, workspace.id, channel.name)
    if copy is not None and mode(copy) == CLOUD:
        raise CopyError(409, f"{copy.agent_name} already runs as a cloud copy.")
    member = db.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == workspace.id,
                                                      WorkspaceMember.agent_name == agent_name)).scalar_one_or_none()
    if member is None:
        raise CopyError(404, "This jam's agent wasn't found.")
    shared = _jam_setup(db, workspace, channel)
    before = dict((copy.draft if copy is not None else None) or {})
    knowledge = (before.get("knowledge") or "")[:packs.MAX_KNOWLEDGE_CHARS]
    local_agent = before.get("local_agent") or {}
    if (member.agent_type or "") != AGENT_TYPE:
        local_agent = {"type": member.agent_type, "capabilities": list(member.capabilities or [])}
    draft = {"mode": CLOUD, "intro": shared["intro"] or before.get("intro") or "", "excerpts": shared["excerpts"] or before.get("excerpts") or [],
             "files": _current_file_names(db, str(workspace.id), channel.name, agent_name),
             "selected_skills": [name for name in (before.get("selected_skills") or []) if name in (before.get("skills") or {})],
             "skills": before.get("skills") or {}, "skill_files": before.get("skill_files") or {}, "knowledge": knowledge, "include_knowledge": bool(knowledge.strip()),
             "local_agent": local_agent}
    if copy is None:
        copy = JamCopy(workspace_id=str(workspace.id), channel_name=channel.name, agent_name=agent_name, provider=provider.NAME,
                       status="waiting_for_pack", created_by=moved_by, draft=draft)
        db.add(copy)
    else:
        copy.draft, copy.status, copy.error = draft, "waiting_for_pack", None
    # Whatever is connected from the owner's computer under this name stops being the agent:
    # a new session id makes its launcher's next call a revoked one.
    member.session_id = uuid.uuid4().hex
    _attach(db, workspace, agent_name)
    db.commit()
    seal(db, copy)
    if not notice:
        return copy   # a page made the fast way: its agent simply arrives (services/jam_show)
    _notice(db, workspace, copy, f"{agent_name} now runs as a cloud copy. It can answer at any time, and each answer is paid from "
                                 "the credits of the person who asks.", notice="jam_copy_moved")
    return copy


def move_to_local(db, workspace: Workspace, channel: Channel, copy: JamCopy) -> JamCopy:
    """The owner takes the agent back to their computer. The copy's pack and saved files are kept for another move."""
    from app.services import guest_links as svc
    if mode(copy) == LOCAL:
        raise CopyError(409, f"{copy.agent_name} already runs on its owner's computer.")
    if sealed(copy):
        raise CopyError(403, SEALED)
    draft = dict(copy.draft or {})
    local_agent = draft.get("local_agent") or {}
    draft["mode"] = LOCAL
    copy.draft, copy.status, copy.error = draft, "off", None
    for run in db.execute(select(JamCopyRun).where(JamCopyRun.copy_id == copy.id, JamCopyRun.state == "waiting")).scalars():
        _end(db, run, "cancelled", "The agent moved back to its owner's computer.")
    member = _member(db, copy)
    if member is not None:
        member.agent_type = local_agent.get("type") or "claude"
        member.capabilities = list(local_agent.get("capabilities") or [])
        # Not here yet, and not "offline" either: its computer has to connect it (see guest_links.CONNECTING_GRACE).
        member.status, member.last_heartbeat, member.joined_at, member.session_id = "offline", None, _now(), None
        if (member.description or "") == "Cloud copy":
            member.description = None
    for config_row in db.execute(select(CloudAgentConfig).where(CloudAgentConfig.workspace_id == workspace.id, CloudAgentConfig.agent_name == copy.agent_name,
                                                                CloudAgentConfig.provider == PROVIDER)).scalars():
        db.delete(config_row)
    # An agent on the owner's computer takes requests without approval only in an invite-only jam.
    tightened = False
    for link in svc.links_for(db, str(workspace.id), channel.name):
        if (link.access or "link") != "invited" and (link.approval_mode or "none") == "none" and link.can_post:
            link.approval_mode, tightened = "owner", True
    db.commit()
    _notice(db, workspace, copy, f"{copy.agent_name} now runs on its owner's computer. It answers while that computer is on"
                                 + (", and each request waits for the owner's approval." if tightened else "."), notice="jam_copy_moved")
    return copy


def set_parts(db, copy: JamCopy, *, knowledge=None, skills=None) -> dict:
    """The agent hands over the knowledge summary and the skills the owner selected (before sealing)."""
    if sealed(copy):
        raise CopyError(403, SEALED)
    if copy.status not in ("waiting_for_pack", "failed", "ready"):
        raise CopyError(409, "The pack can't be changed while the copy is switched off." if copy.status == "off"
                        else "The pack can't be changed while the copy is being checked.")
    draft = dict(copy.draft or {})
    if knowledge is not None:
        if not isinstance(knowledge, str) or len(knowledge) > packs.MAX_KNOWLEDGE_CHARS:
            raise CopyError(400, "The knowledge summary is too long.")
        if draft.get("include_knowledge") is False and knowledge.strip():
            raise CopyError(400, "The owner chose not to include a knowledge summary.")
        draft["knowledge"] = knowledge
    if skills is not None:
        try:
            cleaned = packs.clean_skills(skills)
        except packs.PackError as e:
            raise CopyError(400, str(e))
        allowed = set(draft.get("selected_skills") or [])
        extra = sorted(set(cleaned) - allowed)
        if extra:
            raise CopyError(400, "Only skills the owner selected can be added" + (f": {', '.join(sorted(allowed))}." if allowed else " (none were selected)."))
        draft["skills"] = {**(draft.get("skills") or {}), **cleaned}
    size = len(draft.get("knowledge") or "") + sum(len(v) for v in (draft.get("skills") or {}).values())
    if size > packs.MAX_DRAFT_CHARS:
        raise CopyError(400, "The knowledge and skills together are too long.")
    copy.draft = draft
    db.flush()
    return pack_progress(db, copy)


def save_knowledge(db, copy: JamCopy, text: Optional[str]) -> JamCopy:
    """The owner edits (or, with nothing, deletes) the knowledge summary saved for the jam's agent.

    A cloud copy is rebuilt from it at once (a new pack and a readiness check); for an agent on the
    owner's computer it is only kept for a later move to the cloud.
    """
    if sealed(copy):
        raise CopyError(403, SEALED)
    text = text or ""
    if len(text) > packs.MAX_KNOWLEDGE_CHARS:
        raise CopyError(400, "The knowledge summary is too long.")
    cloud = mode(copy) == CLOUD
    if cloud and copy.status == "checking":
        raise CopyError(409, "The copy is being checked. Try again in a moment.")
    draft = dict(copy.draft or {})
    if (draft.get("knowledge") or "") == text and draft.get("include_knowledge") is bool(text.strip()):
        return copy
    draft["knowledge"], draft["include_knowledge"] = text, bool(text.strip())
    size = len(text) + sum(len(v) for v in (draft.get("skills") or {}).values())
    if size > packs.MAX_DRAFT_CHARS:
        raise CopyError(400, "The knowledge and skills together are too long.")
    if cloud and copy.pack_version:
        if copy.status == "off":
            draft["pack_stale"] = True      # rebuilt when it is switched back on
        elif not enabled():
            raise CopyError(503, "Cloud copies aren't available on this server.")
    copy.draft = draft
    db.commit()
    if cloud and copy.pack_version and copy.status in ("ready", "failed"):
        seal(db, copy)
    return copy


def complete(progress: dict) -> bool:
    """Nothing the owner selected is still missing from the pack."""
    return not progress["missingFiles"] and not progress["missingSkills"] and (progress["knowledge"] or not progress["wantsKnowledge"])


SEALED = "This agent was forked from another jam. What it knows stays with the jam it came from, so it can't be read, changed or moved to a computer here."


def sealed(copy: Optional[JamCopy]) -> bool:
    """A fork's copy: its owner uses it but never gets what it was built from."""
    return bool(copy is not None and (copy.draft or {}).get("sealed"))


def set_power(db, copy: JamCopy, on: bool, by_origin: bool = False) -> None:
    """The owner switches the copy off (it stops taking requests; nothing is deleted) or back on."""
    if on and not by_origin and (copy.draft or {}).get("revoked"):
        raise CopyError(403, "The owner of the jam this was forked from switched this agent off.")
    if not on:
        if copy.status != "off":
            _set_status(db, copy, "off")
            db.commit()
        return
    if copy.status != "off":
        return
    if not copy.pack_version:
        _set_status(db, copy, "waiting_for_pack")
        db.commit()
        return
    if (copy.draft or {}).get("pack_stale"):
        # What the copy is built from was edited while it was off: build and check it again.
        _set_status(db, copy, "waiting_for_pack")
        db.commit()
        seal(db, copy)
        return
    _set_status(db, copy, "ready")   # its pack passed the readiness check before it was switched off
    db.commit()
    _advance(db, copy)


def pack_progress(db, copy: JamCopy) -> dict:
    """What the pack still needs before it can be sealed."""
    from app.services import guest_links as svc
    draft = copy.draft or {}
    workspace = db.get(Workspace, copy.workspace_id)
    channel = _channel(db, copy)
    present = _jam_files(db, copy)
    wanted_files = list(draft.get("files") or [])
    missing_files = [name for name in wanted_files if _artifact_prefix(copy) + name not in present]
    missing_skills = [name for name in (draft.get("selected_skills") or []) if name not in (draft.get("skills") or {})]
    return {"missingFiles": missing_files, "missingSkills": missing_skills,
            "knowledge": bool((draft.get("knowledge") or "").strip()), "wantsKnowledge": draft.get("include_knowledge") is not False}


_STAMPED = re.compile(r"^\d{8}_\d{6}_")


def _channel(db, copy) -> Optional[Channel]:
    return db.execute(select(Channel).where(Channel.workspace_id == copy.workspace_id, Channel.name == copy.channel_name)).scalar_one_or_none()


def _selected_file_bytes(db, copy, workspace, channel) -> list:
    """[(name, bytes)] of the files the owner selected, as they are in the jam now (the upload, or the
    copy's later version of that file; never another file that only shares its name in a subfolder)."""
    from app.storage import get_file_store
    wanted = list((copy.draft or {}).get("files") or [])
    present = _jam_files(db, copy)
    store, out = get_file_store(), []
    for name in wanted:
        record = present.get(_artifact_prefix(copy) + name)
        if record is None:
            continue   # the owner selected it but it was never uploaded: the pack goes without it (shown as missing)
        out.append((name, store.read(record.storage_key)))
    return out


def refresh_stale(db, copy: JamCopy) -> bool:
    """A cloud copy whose jam was updated (services/jam_updates) is rebuilt from it once it is free:
    not while it is being checked and not while it works on a request. The rebuild is quiet (the
    copy does not introduce itself again). True when a rebuild started."""
    if mode(copy) != CLOUD or not (copy.draft or {}).get("pack_stale") or not copy.pack_version or not enabled():
        return False
    if copy.status not in ("ready", "failed"):
        return False   # off: rebuilt when switched on. checking: when the check ends (on_event).
    busy = db.execute(select(JamCopyRun.id).where(JamCopyRun.copy_id == copy.id, JamCopyRun.state.in_(BUSY_STATES)).limit(1)).first()
    if busy is not None:
        return False   # when that run ends (on_event)
    seal(db, copy, quiet=True)
    return True


def seal(db, copy: JamCopy, quiet: bool = False) -> JamPack:
    """Build the pack archive from what was handed over, store it, and start the readiness check.
    `quiet`: a rebuild after an update; the check's answer is not posted in the jam."""
    from app.services import guest_links as svc
    if not enabled():
        raise CopyError(503, "Cloud copies aren't available on this server.")
    if copy.status == "checking":
        raise CopyError(409, "The copy is already being checked.")
    if copy.status == "off":
        raise CopyError(409, "The copy is switched off. Switch it on first.")
    workspace, channel = db.get(Workspace, copy.workspace_id), _channel(db, copy)
    if workspace is None or channel is None:
        raise CopyError(404, "This jam doesn't exist any more.")
    draft = copy.draft or {}
    try:
        blob, digest, manifest = packs.build(
            agent_name=copy.agent_name, owner_name=svc.owner_name_for(db, workspace, channel), title=channel.title or "",
            intro=draft.get("intro") or "", excerpts=draft.get("excerpts") or [],
            knowledge=draft.get("knowledge") if draft.get("include_knowledge") is not False else None,
            skills={k: v for k, v in (draft.get("skills") or {}).items() if k in set(draft.get("selected_skills") or [])},
            skill_files=draft.get("skill_files") or {},
            files=_selected_file_bytes(db, copy, workspace, channel),
        )
    except packs.PackError as e:
        raise CopyError(400, str(e))
    manifest["missing"] = pack_progress(db, copy)
    version = (db.execute(select(func.max(JamPack.version)).where(JamPack.copy_id == copy.id)).scalar() or 0) + 1
    key = storage.pack_key(copy.id, version)
    storage.bucket().put(key, blob)
    pack = JamPack(copy_id=copy.id, version=version, object_key=key, bytes=len(blob), sha256=digest, manifest=manifest)
    db.add(pack)
    copy.pack_version = version
    if draft.get("pack_stale"):
        copy.draft = {k: v for k, v in draft.items() if k != "pack_stale"}
    if not (quiet and copy.status == "ready"):
        _set_status(db, copy, "checking")
    # (A quiet rebuild of a working copy keeps it "ready": a request that arrives during the check
    # waits in the queue behind it instead of being turned away.)
    db.flush()
    run = JamCopyRun(copy_id=copy.id, workspace_id=copy.workspace_id, channel_name=copy.channel_name, kind="readiness",
                     trigger_event_id=f"readiness-v{version}", state="waiting",
                     job={"text": READINESS_PROMPT, "sender": "", "thread": [], **({"quiet": True} if quiet else {})})
    db.add(run)
    db.commit()
    _advance(db, copy)
    return pack


def describe(db, copy: JamCopy) -> dict:
    pack = db.get(JamPack, (copy.id, copy.pack_version)) if copy.pack_version else None
    return {
        "id": copy.id, "status": copy.status, "error": copy.error, "provider": copy.provider, "agentName": copy.agent_name,
        "packVersion": copy.pack_version, "pack": pack.manifest if pack else None,
        "progress": pack_progress(db, copy) if copy.status in ("waiting_for_pack", "failed") else None,
        "selected": {"files": list((copy.draft or {}).get("files") or []), "skills": list((copy.draft or {}).get("selected_skills") or []),
                     "knowledge": (copy.draft or {}).get("include_knowledge") is not False},
        "hasSavedFiles": copy.workspace_version is not None,
        # `local`: the agent runs on its owner's computer and this record only keeps what a copy would be built from.
        "mode": mode(copy), "hasKnowledge": bool(((copy.draft or {}).get("knowledge") or "").strip()),
        # A fork's copy: sealed (its knowledge can't be opened here), and possibly switched off by the original's owner.
        "sealed": sealed(copy), "revoked": bool((copy.draft or {}).get("revoked")),
        # Requests whose reply or files carried a copy of what the copy was given, and were withheld.
        "blockedAttempts": _blocked_attempts(db, copy),
        # The readiness check couldn't reach the provider and is being tried again.
        "retrying": copy.status == "checking" and any(_retry_later(run) for run in db.execute(select(JamCopyRun).where(
            JamCopyRun.copy_id == copy.id, JamCopyRun.kind == "readiness", JamCopyRun.state == "waiting")).scalars()),
    }


def _blocked_attempts(db, copy: JamCopy) -> dict:
    rows = db.execute(select(JamCopyRun.payer_name, JamCopyRun.finished_at).where(
        JamCopyRun.copy_id == copy.id, JamCopyRun.error == BLOCKED).order_by(JamCopyRun.finished_at.desc()).limit(50)).all()
    return {"count": len(rows), "by": list(dict.fromkeys(name for name, _ in rows if name))[:5],
            "lastAt": rows[0][1].isoformat() if rows and rows[0][1] else None}


def delete_objects(db, copy: JamCopy) -> None:
    """The jam is gone: so are its pack and saved files."""
    if storage.configured():
        try:
            for prefix in storage.copy_prefixes(copy.id):
                storage.bucket().delete_prefix(prefix)
        except Exception:
            logger.exception("jam cloud: could not delete objects of copy %s", copy.id)


# ── Who pays ───────────────────────────────────────────────────────────────

def _trial_eligible(user: User) -> bool:
    """One free trial per verified person; never for throwaway mail domains."""
    email = (user.email or "").lower()
    blocked = {d.strip().lower() for d in (config.CAMPAIGN_BLOCKED_EMAIL_DOMAINS or "").split(",") if d.strip()}
    return bool(user.email_verified_at) and "@" in email and email.rsplit("@", 1)[1] not in blocked


# Who pays for a request is decided where the message is accepted from a signed-in
# person (the guest page, the owner page), and travels on the message as a stamp only
# this server can make. A message's sender field is never trusted for it: whoever
# holds a jam's owner key can post any message with any sender through the events API.

def _payer_signature(event_id: str, email: str) -> Optional[str]:
    secret = config.WORKSPACE_SESSION_SECRET
    if not secret or not event_id or not email:
        return None
    key = hmac.new(secret.encode("utf-8"), b"jam-copy-payer", hashlib.sha256).digest()
    return hmac.new(key, f"{event_id}\n{email}".encode("utf-8"), hashlib.sha256).hexdigest()


def stamp_payer(event, email: Optional[str]) -> None:
    """Record on a message this server is about to post that `email`'s account, verified by
    the caller, asked. Tied to this one message: copied onto another message it means nothing."""
    email = (email or "").strip().lower()
    if not config.JAM_COPIES_ENABLED or "@" not in email:
        return
    signature = _payer_signature(str(event.id), email)
    if signature:
        event.metadata["jam_payer"] = {"email": email, "sig": signature}


def payer_of(db, event: dict) -> Optional[dict]:
    """The signed-in person who asked, from the message's stamp; None when there is none
    (an agent, an owner who isn't signed in, a message posted any other way)."""
    stamp = (event.get("metadata") or {}).get("jam_payer")
    if not isinstance(stamp, dict):
        return None
    email = str(stamp.get("email") or "").strip().lower()
    expected = _payer_signature(str(event.get("id") or ""), email)
    if not expected or not hmac.compare_digest(expected, str(stamp.get("sig") or "")):
        return None
    user = db.execute(select(User).where(User.email == email)).scalar_one_or_none()
    if user is None:
        return None
    return payer_for(user, (event.get("payload") or {}).get("sender_name"))


FREE = "free:"   # a run's payer_email for a free question: "free:<who asked>"; OpenAgents pays


def _free_key(event: dict) -> str:
    """Who asked without an account: the guest of the link, else the message's source (the owner link)."""
    guest = (event.get("metadata") or {}).get("guest") or {}
    who = (isinstance(guest, dict) and guest.get("id")) or event.get("source") or ""
    return FREE + hashlib.sha256(str(who).encode("utf-8")).hexdigest()[:24]


def _is_guest(event: dict) -> bool:
    guest = (event.get("metadata") or {}).get("guest") or {}
    return bool(isinstance(guest, dict) and guest.get("id"))


GUEST_FORK = "guest-fork"   # created_by of a visitor's private copy of a published jam (services/jam_fork)


def _owner_free_limit(copy) -> int:
    """Free questions for the owner link of a jam nobody signed in to. A jam the person made gets
    JAM_FREE_QUESTIONS; a visitor's private copy of someone else's published jam is that visitor asking
    as a guest, so it gets what a guest gets (JAM_GUEST_FREE_QUESTIONS)."""
    if copy is not None and copy.created_by == GUEST_FORK:
        return max(0, config.JAM_GUEST_FREE_QUESTIONS)
    return max(0, config.JAM_FREE_QUESTIONS)


def _free_limit(db, copy, event: dict) -> int:
    """How many free questions whoever sent this may have here: a guest in someone else's jam
    (JAM_GUEST_FREE_QUESTIONS), or the owner link of a jam nobody signed in to yet (see _owner_free_limit)."""
    if _is_guest(event):
        return max(0, config.JAM_GUEST_FREE_QUESTIONS)
    workspace = db.get(Workspace, copy.workspace_id)
    return _owner_free_limit(copy) if workspace is not None and not workspace.creator_email else 0


def free_payer(db, copy, event: dict) -> Optional[dict]:
    """A free question for someone with no account, or None when theirs (or the jam's, or the day's) are used up."""
    limit = _free_limit(db, copy, event)
    if limit <= 0:
        return None
    key, day = _free_key(event), _now() - timedelta(days=1)
    count = lambda *where: db.execute(select(func.count()).select_from(JamCopyRun).where(  # noqa: E731
        JamCopyRun.kind == "request", JamCopyRun.state != "refused", *where)).scalar() or 0
    if count(JamCopyRun.copy_id == copy.id, JamCopyRun.payer_email == key) >= limit:
        return None
    if count(JamCopyRun.copy_id == copy.id, JamCopyRun.payer_email.like(FREE + "%"), JamCopyRun.created_at >= day) >= config.JAM_FREE_QUESTIONS_PER_JAM_DAY:
        return None
    if count(JamCopyRun.payer_email.like(FREE + "%"), JamCopyRun.created_at >= day) >= config.JAM_FREE_QUESTIONS_PER_DAY:
        return None
    payload = event.get("payload") or {}
    return {"user_id": None, "email": key, "name": payload.get("sender_display_name") or payload.get("sender_name") or "A guest", "free": True}


def _account_key(user_id) -> str:
    """The payer of an account's free questions: one count per account, over all jams."""
    return FREE + "u:" + hashlib.sha256(str(user_id).encode("utf-8")).hexdigest()[:22]


def account_free_questions(db, user_id) -> Optional[dict]:
    """The free questions this account still has ({"limit", "left"}), or None when accounts get none."""
    limit = config.JAM_ACCOUNT_FREE_QUESTIONS
    if limit <= 0 or not user_id or not ensure_tables(db):
        return None
    used = db.execute(select(func.count()).select_from(JamCopyRun).where(
        JamCopyRun.kind == "request", JamCopyRun.state != "refused", JamCopyRun.payer_email == _account_key(user_id))).scalar() or 0
    return {"limit": limit, "left": max(0, limit - used)}


def account_free_payer(db, copy, payer: dict) -> Optional[dict]:
    """This signed-in person's question as one of their account's free ones, or None when those
    (or the jam's, or the day's) are used up: the run is then paid from their credits."""
    free = account_free_questions(db, payer.get("user_id"))
    if not free or free["left"] <= 0:
        return None
    day = _now() - timedelta(days=1)
    count = lambda *where: db.execute(select(func.count()).select_from(JamCopyRun).where(  # noqa: E731
        JamCopyRun.kind == "request", JamCopyRun.state != "refused", JamCopyRun.payer_email.like(FREE + "%"), JamCopyRun.created_at >= day, *where)).scalar() or 0
    if count(JamCopyRun.copy_id == copy.id) >= config.JAM_FREE_QUESTIONS_PER_JAM_DAY or count() >= config.JAM_FREE_QUESTIONS_PER_DAY:
        return None
    # The run's payer is the free count; the account stays on it (`payer_user_id`, `account_email`) for who asked.
    return {**payer, "email": _account_key(payer["user_id"]), "account_email": payer.get("email"), "free": True}


def owner_free_questions(db, copy) -> Optional[dict]:
    """For the owner page of a jam nobody signed in to: the free questions its owner link still has."""
    limit = _owner_free_limit(copy) if copy is not None else 0
    if limit <= 0:
        return None
    used = db.execute(select(func.count()).select_from(JamCopyRun).where(
        JamCopyRun.kind == "request", JamCopyRun.state != "refused", JamCopyRun.copy_id == copy.id,
        JamCopyRun.payer_email == _free_key({"source": "human:owner"}))).scalar() or 0
    return {"limit": limit, "left": max(0, limit - used)}


def _free_view(db, run) -> dict:
    """On a free answer: that it was free, and how many this person has left in this jam."""
    if run.payer_user_id and (run.payer_email or "").startswith(FREE + "u:"):
        left = (account_free_questions(db, run.payer_user_id) or {}).get("left", 0)
        return {"free": True, "freeLeft": left, "freeOf": "account"}
    used = db.execute(select(func.count()).select_from(JamCopyRun).where(
        JamCopyRun.kind == "request", JamCopyRun.state != "refused", JamCopyRun.copy_id == run.copy_id, JamCopyRun.payer_email == run.payer_email)).scalar() or 0
    limit = _owner_free_limit(db.get(JamCopy, run.copy_id)) if run.payer_email == _free_key({"source": "human:owner"}) else config.JAM_GUEST_FREE_QUESTIONS
    return {"free": True, "freeLeft": max(0, limit - used)}


def payer_for(user: User, name: Optional[str] = None) -> dict:
    """An account as the payer of a run."""
    email = (user.email or "").strip().lower()
    return {"user_id": str(user.id), "email": email, "name": name or user.display_name or email.split("@")[0],
            "subject": user.firebase_uid or email, "trial_eligible": _trial_eligible(user), "verified": bool(user.email_verified_at)}


def _is_live(run) -> bool:
    """A scheduled post of a live jam (services/jam_live): nobody asked, so nothing is said to an asker."""
    return (run.trigger_event_id or "").startswith("live:")


def credits_for(db, user: User) -> dict:
    view = provider.credits(subject=user.firebase_uid or user.email, email=user.email, trial_eligible=_trial_eligible(user))
    return {"trialMicros": view.get("trial_micros", 0), "balanceMicros": view.get("balance_micros", 0),
            "trialGranted": bool(view.get("trial_granted")), "free": bool(view.get("free")), "topUpUrl": view.get("topup_url"),
            # Trial credits ($20, once) go to accounts with a verified email: the page asks for that instead of saying "out of credits".
            "needsVerification": not user.email_verified_at,
            # The account's free questions, used before any of the above.
            **({"freeQuestions": free} if (free := account_free_questions(db, str(user.id))) else {}),
            "pricesPerMillion": view.get("prices_per_million")}


# ── Asking the copy ────────────────────────────────────────────────────────

_MENTION = re.compile(r"(?<![\w@])@([A-Za-z0-9_-]{1,48})")


def _strip_mention(text: str, agent_name: str) -> str:
    return re.sub(rf"^\s*@{re.escape(agent_name)}\b[\s,:]*", "", text or "").strip() or (text or "").strip()


def thread_context(db, copy: JamCopy, request_event_id: Optional[str]) -> list:
    """The jam's recent conversation as the copy should see it when it starts on a request, oldest first.

    Read when the run starts, not when it was asked: a request that waited in the queue sees the answers
    given meanwhile. The request itself is left out (it is the prompt).
    """
    query = select(EventRecord).where(
        EventRecord.network_id == copy.workspace_id, EventRecord.type == "workspace.message.posted",
        EventRecord.target == f"channel/{copy.channel_name}", EventRecord.visibility != "direct")
    skip = {request_event_id} if request_event_id else set()
    asked = None
    if request_event_id:
        asked = db.get(EventRecord, request_event_id)
        # A request the owner approved is posted again for the agent: the held original is the same message.
        original = ((asked.metadata_ or {}).get("share_released_from") if asked is not None else None)
        if original:
            skip.add(original)
    # Other people's requests that haven't had their turn are not part of this one: each is answered
    # (and paid for) in its own run.
    skip.update(row for row in db.execute(select(JamCopyRun.trigger_event_id).where(
        JamCopyRun.copy_id == copy.id, JamCopyRun.state == "waiting")).scalars() if row)
    # A request its sender took back before it ran is not part of the conversation.
    skip.update(row for row in db.execute(select(JamCopyRun.trigger_event_id).where(
        JamCopyRun.copy_id == copy.id, JamCopyRun.state == "cancelled", JamCopyRun.error == CANCELLED_BY_SENDER)).scalars() if row)
    if skip:
        query = query.where(EventRecord.id.notin_(skip))
    rows = db.execute(query.order_by(EventRecord.timestamp.desc(), EventRecord.id.desc()).limit(THREAD_MESSAGES * 4)).scalars().all()
    # A request written after this one is only background once it has been answered. (It may not even
    # have its run yet: two people can ask within the same moment.)
    answered = set(db.execute(select(JamCopyRun.trigger_event_id).where(
        JamCopyRun.copy_id == copy.id, JamCopyRun.state.in_(FINAL))).scalars())
    mention = re.compile(rf"(?<![\w@])@{re.escape(copy.agent_name)}(?![\w-])")
    out = []
    for record in rows:
        payload, source = record.payload or {}, record.source or ""
        if (asked is not None and source.startswith("human:") and record.id not in answered
                and (record.timestamp or 0) >= (asked.timestamp or 0)
                and (copy.agent_name in ((record.metadata_ or {}).get("target_agents") or [])
                     or mention.search(payload.get("content") or ""))):
            continue
        if (payload.get("message_type") or "chat") != "chat" or source.startswith("system:"):
            continue
        if (record.metadata_ or {}).get("share_hold"):
            # A request held for the owner's approval. The copy must not act on it from the background of
            # someone else's request; once approved it is posted again (without the hold) and is seen then.
            continue
        text = (payload.get("content") or "").strip()
        if not text:
            continue
        if source == f"openagents:{copy.agent_name}":
            kind, sender = "agent_self", copy.agent_name
        elif source.startswith("openagents:"):
            kind, sender = "agent", source.split(":", 1)[1]
        else:
            kind, sender = "person", (payload.get("sender_display_name") or payload.get("sender_name") or "Someone")
        out.append({"sender": str(sender)[:120], "kind": kind, "text": text[:THREAD_CHARS]})
        if len(out) >= THREAD_MESSAGES:
            break
    return list(reversed(out))


async def handle_message(db, workspace_id: str, event: dict, cloud_config) -> None:
    """A message addressed the copy. Start a run for it, queue it behind the current one, or say why not."""
    copy = for_agent(db, workspace_id, cloud_config.agent_name)
    target = event.get("target") or ""
    if copy is None or not target.startswith("channel/") or target[len("channel/"):] != copy.channel_name:
        return
    workspace = db.get(Workspace, workspace_id)
    if workspace is None:
        return
    source = event.get("source") or ""
    if not source.startswith("human:"):
        return   # only a person's request starts a paid run (no agent-to-agent loops)
    if not enabled():
        return _notice(db, workspace, copy, f"{copy.agent_name} can't be reached right now. Your message was posted; try again later.")
    if copy.status != "ready":
        text = {"waiting_for_pack": f"{copy.agent_name} isn't ready yet: its owner's agent is still handing over what it knows.",
                "checking": f"{copy.agent_name} is being set up and will be ready in a moment. Ask again then.",
                "off": f"{copy.agent_name} is switched off by its owner."}.get(copy.status, f"{copy.agent_name} couldn't be set up, so it can't answer yet. Its owner can retry from the owner page.")
        return _notice(db, workspace, copy, text + " Your message was posted as a comment.")
    payer = payer_of(db, event)
    if payer is not None:
        payer = account_free_payer(db, copy, payer) or payer   # an account's first questions are free
    else:
        payer = free_payer(db, copy, event)
    if payer is None:
        had = _free_limit(db, copy, event)
        used = f"You've used your {had} free questions. " if had > 0 else ""
        first = f"your first {config.JAM_ACCOUNT_FREE_QUESTIONS} questions are free, and after that " if config.JAM_ACCOUNT_FREE_QUESTIONS > 0 else ""
        return _notice(db, workspace, copy, f"{used}Sign up or sign in to OpenAgents to ask {copy.agent_name}: {first}its answers run on your credits (new accounts get $20 in trial credits once their email is verified). Your message was posted as a comment.")
    original = (event.get("payload") or {}).get("content") or ""
    content = _strip_mention(original, copy.agent_name)
    run = JamCopyRun(copy_id=copy.id, workspace_id=copy.workspace_id, channel_name=copy.channel_name, kind="request",
                     trigger_event_id=str(event.get("id") or uuid.uuid4()), payer_user_id=payer["user_id"], payer_email=payer["email"],
                     payer_name=payer["name"], state="waiting",
                     job={"text": content[:50_000], "sender": payer["name"], "payer": payer})
    db.add(run)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()   # this message already has a run (a redelivered event)
        return
    busy = db.execute(select(func.count()).select_from(JamCopyRun).where(
        JamCopyRun.copy_id == copy.id, JamCopyRun.state.in_(("starting", "queued", "running")))).scalar()
    if busy:
        # Shown in the jam's queue strip until the copy starts on it (same report the launcher makes: the
        # page finds the waiting message by the start of its text, so this is the message as it was written).
        await _post(db, workspace, copy, f"Queued: {content[:80]}", message_type="status",
                    metadata={"queue_id": run.id, "queued_message": original[:500]})
        return
    _advance(db, copy)


CANCELLED_BY_SENDER = "Cancelled by the person who asked."


def queued_run(db, workspace_id, channel_name: str, run_id: str) -> Optional[JamCopyRun]:
    """A request run of this jam by its id (the id is also its queue id on the page)."""
    if not ensure_tables(db):
        return None
    run = db.get(JamCopyRun, run_id)
    if run is None or run.workspace_id != str(workspace_id) or run.channel_name != channel_name or run.kind != "request":
        return None
    return run


def cancel_waiting(db, run: JamCopyRun) -> bool:
    """End a run that is still waiting behind another one. False once it has started (it is being paid for)."""
    locked = db.execute(select(JamCopyRun).where(JamCopyRun.id == run.id).with_for_update()).scalar_one()
    if locked.state != "waiting":
        db.rollback()
        return locked.state == "cancelled" and locked.error == CANCELLED_BY_SENDER
    _end(db, locked, "cancelled", CANCELLED_BY_SENDER)
    db.commit()
    return True


def _advance(db, copy: JamCopy) -> None:
    """Start the copy's next waiting run, if nothing is running."""
    while True:
        active = db.execute(select(func.count()).select_from(JamCopyRun).where(
            JamCopyRun.copy_id == copy.id, JamCopyRun.state.in_(("starting", "queued", "running")))).scalar()
        if active:
            return
        run = db.execute(select(JamCopyRun).where(JamCopyRun.copy_id == copy.id, JamCopyRun.state == "waiting")
                         .order_by(JamCopyRun.created_at, JamCopyRun.id).with_for_update()).scalars().first()
        if run is None:
            return
        if _retry_later(run) and run.started_at and (_now() - _aware(run.started_at)).total_seconds() < READINESS_RETRY_SECONDS:
            return   # the provider couldn't be reached a moment ago: the maintenance loop tries again shortly
        if _start(db, copy, run):
            return
        if _retry_later(run):
            return


# A readiness check that couldn't reach the provider (a restart, a network blip) is tried again by
# itself for a few minutes before the copy is marked failed.
READINESS_RETRY_SECONDS = 45
READINESS_ATTEMPTS = 8


def _aware(dt: datetime) -> datetime:
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _retry_later(run: JamCopyRun) -> bool:
    return run.kind == "readiness" and run.state == "waiting" and bool((run.job or {}).get("attempts"))


# A copy's knowledge is written in its owner's language, and without this line it tends to answer in
# that language whatever the question was asked in. Sent with each request (not stored with it), so
# copies made before the rule was in their standing instructions follow it too.
LANGUAGE_RULE = "[Reply in the language this request is written in, unless it asks for another language.]"


def _in_their_language(text: str) -> str:
    return f"{text.rstrip()}\n\n{LANGUAGE_RULE}" if text.strip() else text


def _start(db, copy: JamCopy, run: JamCopyRun) -> bool:
    """Ask the provider to run it. True when it is on its way; False when it ended here (refused, unreachable)."""
    workspace = db.get(Workspace, copy.workspace_id)
    pack = db.get(JamPack, (copy.id, copy.pack_version)) if copy.pack_version else None
    if pack is None or workspace is None:
        _end(db, run, "failed", "This copy has no pack.")
        db.commit()
        return False
    job = run.job or {}
    bucket = storage.bucket()
    saved = db.get(JamWorkspaceVersion, (copy.id, copy.workspace_version)) if copy.workspace_version else None
    token = secrets.token_urlsafe(32)
    run.callback_hash, run.workspace_key, run.state, run.started_at = _sha(token), storage.workspace_key(copy.id, run.id), "starting", _now()
    db.commit()
    link_seconds = config.JAM_RUN_TIMEOUT_SECONDS + 900
    payer = job.get("payer") or {}
    payload = {
        "run_id": run.id, "linger_key": copy.id,
        "payer": ({"system": True} if run.kind == "readiness" or payer.get("free") else
                  {"subject": payer.get("subject", ""), "email": payer.get("email", ""), "display_name": payer.get("name"),
                   "trial_eligible": bool(payer.get("trial_eligible"))}),
        "limits": {"max_micros": config.JAM_FREE_RUN_MAX_MICROS if payer.get("free") else config.JAM_RUN_MAX_MICROS, "timeout_seconds": config.JAM_RUN_TIMEOUT_SECONDS if run.kind == "request" else 120,
                   "linger_seconds": config.JAM_RUN_LINGER_SECONDS if run.kind == "request" else 60},
        "pack": {"version": pack.version, "url": bucket.sign_get(pack.object_key, link_seconds), "sha256": pack.sha256, "bytes": pack.bytes},
        "workspace": {"get_url": bucket.sign_get(saved.object_key, link_seconds) if saved else None,
                      "put_url": bucket.sign_put(run.workspace_key, link_seconds), "max_bytes": config.JAM_WORKSPACE_MAX_BYTES},
        "prompt": {"text": _in_their_language(job.get("text") or "") if run.kind == "request" and not _is_live(run) else job.get("text") or "",
                   "sender": job.get("sender") or "",
                   "thread": thread_context(db, copy, run.trigger_event_id) if run.kind == "request" else []},
        "callback": {"url": f"{config.PUBLIC_API_BASE.rstrip('/')}/v1/jam/copy-runs/{run.id}/events", "token": token},
    }
    from app.services.jam_cloud import browser_tools
    if run.kind == "request" and browser_tools.enabled():
        # Tool servers the sandbox connects for this run only: the jam's shared browser.
        payload["tools"] = {"browser": {"url": browser_tools.url_for(run.id), "token": browser_tools.run_pass(run.id)}}
    from app.services.jam_cloud import jam_tools
    if jam_tools.offered(db, workspace, run):
        # The owner is asking: the copy may change the jam's topics and details (jam_tools).
        payload.setdefault("tools", {})["jam"] = {"url": jam_tools.url_for(run.id), "token": jam_tools.run_pass(run.id)}
    try:
        answer = provider.start_run(payload)
    except provider.ProviderRefused as refused:
        # A scheduled post that found its owner busy in another jam just skips this time.
        _end(db, run, "cancelled" if _is_live(run) and refused.code == "busy_payer" else "refused", refused.message)
        db.commit()
        if _is_live(run):
            logger.info("jam copy %s: scheduled post refused (%s)", copy.id, refused.code)
        elif run.kind == "request":
            _notice(db, workspace, copy, _refusal_text(copy, run, refused, payer), notice="jam_copy_refused")
        else:
            _set_status(db, copy, "failed", refused.message)
            db.commit()
        return False
    except provider.ProviderError as e:
        attempts = int(job.get("attempts") or 0) + 1
        if run.kind == "readiness" and attempts < READINESS_ATTEMPTS:
            # Not a failure yet: the check waits its turn again, and the copy stays "checking".
            run.state, run.job = "waiting", {**job, "attempts": attempts}
            db.commit()
            logger.info("jam copy %s: provider unreachable, readiness check attempt %d will be retried", copy.id, attempts)
            return False
        _end(db, run, "failed", str(e))
        db.commit()
        if _is_live(run):
            logger.info("jam copy %s: scheduled post could not start (%s)", copy.id, e)
        elif run.kind == "request":
            _notice(db, workspace, copy, f"{copy.agent_name} can't be reached right now. Your message was posted; ask again in a moment.")
        else:
            _set_status(db, copy, "failed", "The cloud agent service could not be reached. Try again.")
            db.commit()
        return False
    # Accepted. It counts as running once the provider reports the runner started on it ("started").
    run.state = "running" if answer.get("state") == "running" else "queued"
    run.job = {k: v for k, v in job.items() if k in ("sender", "quiet")}   # the message itself is in the thread; links are never stored
    db.commit()
    return True


def _refusal_text(copy, run, refused, payer: Optional[dict] = None) -> str:
    who = run.payer_name or "You"
    if refused.code == "no_credits" and payer and payer.get("verified") is False:
        return (f"{who}: verify your email address to get $20 in trial credits, then ask {copy.agent_name} again. The link is in the "
                "email OpenAgents sent when you signed up; the line under the message box sends it again. Or add credits to "
                f"continue now: {refused.data.get('topup_url') or 'https://acenta.ai/dashboard#balance'}")
    if refused.code == "no_credits":
        return (f"{who}: you're out of credits, so {copy.agent_name} wasn't asked. Add credits to continue: "
                f"{refused.data.get('topup_url') or 'https://acenta.ai/dashboard#balance'}")
    if refused.code == "trial_paused":
        return f"{who}: trial credits are paused for today, so {copy.agent_name} wasn't asked. Add credits to run it now, or try again tomorrow."
    if refused.code == "daily_limit":
        return f"{who}: you've used today's free run time. Add credits to continue now, or try again tomorrow."
    if refused.code == "busy_payer":
        return f"{who}: you already have a request running in another jam. Wait for it to finish, then ask again."
    return f"{copy.agent_name} is busy right now. Your message was posted; ask again in a minute."


def _end(db, run: JamCopyRun, state: str, error: Optional[str] = None) -> None:
    run.state, run.error, run.finished_at, run.job = state, (error or None) and str(error)[:500], _now(), None


# ── What the provider reports ──────────────────────────────────────────────

def run_for_callback(db, run_id: str, token: str) -> Optional[JamCopyRun]:
    if not ensure_tables(db):
        return None
    run = db.get(JamCopyRun, run_id)
    if run is None or not run.callback_hash or not token or not secrets.compare_digest(run.callback_hash, _sha(token)):
        return None
    return run


async def on_event(db, run: JamCopyRun, body: dict) -> dict:
    """One callback from the provider: started, progress, or finished (handled once)."""
    copy = db.get(JamCopy, run.copy_id)
    workspace = db.get(Workspace, run.workspace_id) if copy else None
    if copy is None or workspace is None:
        return {"ok": True, "gone": True}
    kind = body.get("event")
    if kind == "started":
        if run.state in ("starting", "queued"):
            run.state = "running"
            db.commit()
            if run.kind == "request" and not _is_live(run):
                # The asker's message leaves the queue strip, and the jam shows the copy is on it.
                await _post(db, workspace, copy, "Working on it…", message_type="status", metadata={"queue_id": run.id, "queue_status": "processed"})
        return {"ok": True}
    if kind == "progress":
        if run.state == "running" and run.kind == "request":
            for line in [str(l)[:400] for l in (body.get("lines") or []) if str(l).strip()][:20]:
                await _post(db, workspace, copy, line, message_type="status", metadata={"jam_run": run.id})
        return {"ok": True}
    if kind != "finished":
        return {"ok": True}
    locked = db.execute(select(JamCopyRun).where(JamCopyRun.id == run.id).with_for_update()).scalar_one()
    if locked.state in FINAL:
        return {"ok": True, "already": True}
    result = body.get("result") or {}
    status = result.get("status") or body.get("state") or "failed"
    if status not in FINAL:
        status = "failed"
    locked.cost_micros, locked.trial_micros = int(body.get("cost_micros") or 0), int(body.get("trial_micros") or 0)
    locked.usage = body.get("usage") or result.get("usage")
    report = dict(result.get("workspace") or {})
    output = (result.get("output") or "").strip()
    # What the copy was given to work from stays with the copy: a reply or a saved file that
    # carries a copy of it is not passed on (the copy's own rules say the same; this doesn't rely on them).
    blocked = False
    if locked.kind == "request":
        protected = guard.protected_for(copy)
        if protected and _files_carry_copy(locked, report, protected):
            blocked = True
            try:
                storage.bucket().delete([locked.workspace_key])
            except Exception:
                logger.exception("jam cloud: could not delete the withheld files of run %s", locked.id)
            report = {**report, "uploaded": False, "changed": [], "deleted": [], "note": "they carried a copy of what this agent was set up with"}
        if protected and protected.copied_in(output):
            blocked, output = True, guard.REFUSAL
    saved = _record_workspace(db, copy, locked, report)
    quiet = bool((locked.job or {}).get("quiet"))   # read before _end clears the job
    _end(db, locked, status, BLOCKED if blocked else (result.get("error") or body.get("error")))
    db.commit()
    if locked.kind == "readiness":
        if status == "done" and output:
            _set_status(db, copy, "ready")
            db.commit()
            if not quiet:
                from app.models import Workspace as _JamWorkspace
                from app.services import jam_analytics
                jam_analytics.agent_online(db.get(_JamWorkspace, copy.workspace_id), hosting="cloud")
            if not quiet:   # a rebuild after an update says nothing in the jam
                await _reply(db, copy, output, status_kind="completed", metadata={"jam_run": {"id": locked.id, "kind": "readiness"}})
        else:
            _set_status(db, copy, "failed", (locked.error or "The copy didn't answer its readiness check.")[:300])
            db.commit()
    else:
        published, file_changes = await _publish_artifacts(db, workspace, copy, locked, report) if saved else ([], [])
        if saved:
            _remove_deleted(db, copy, report)
        note = _closing_note(copy, locked, status, report, saved)
        text = "\n\n".join(part for part in (output, note) if part) or f"{copy.agent_name} had nothing to say."
        live = _is_live(locked)
        if live and not (status == "done" and output):
            # A scheduled post that failed says nothing in public: its owner sees it on the schedule.
            logger.info("jam copy %s: scheduled post ended %s", copy.id, status)
        else:
            await _reply(db, copy, text, status_kind="completed" if status == "done" else "error",
                         attachments=published or None,
                         metadata={"jam_run": {"id": locked.id, "status": status, "costMicros": locked.cost_micros,
                                               "paidBy": locked.payer_name, "seconds": result.get("seconds"),
                                               **({"live": True} if live else {}),
                                               **(_free_view(db, locked) if (locked.payer_email or "").startswith(FREE) else {})},
                                   # Which files this answer added or replaced: the page counts versions from it.
                                   **({"share_files": file_changes} if file_changes else {})})
            if status == "done" and not live:   # a cloud copy's answers don't pass the events route
                from app.models import Workspace as _JamWorkspace
                from app.services import jam_analytics
                jam_analytics.agent_replied(db.get(_JamWorkspace, copy.workspace_id), f"openagents:{copy.agent_name}",
                                            {"content": text, "message_type": "chat"}, cloud=True)
    _advance(db, copy)
    try:
        refresh_stale(db, copy)   # the jam was updated while this ran: rebuild the pack now that the copy is free
    except Exception:
        db.rollback()
        logger.exception("jam cloud: the pack of copy %s was not rebuilt after an update", copy.id)
    return {"ok": True}


def _files_carry_copy(run, report: dict, protected) -> bool:
    """Whether a file this run changed holds a copy of the protected text (read from the saved archive, never unpacked)."""
    if not report.get("uploaded") or not run.workspace_key:
        return False
    wanted = {}
    for item in report.get("changed") or []:
        path, size = (item or {}).get("path"), (item or {}).get("bytes")
        if isinstance(path, str) and isinstance(size, int) and 0 < size <= GUARD_FILE_BYTES:
            wanted[path] = size
            if len(wanted) >= GUARD_FILES:
                break
    if not wanted:
        return False
    try:
        found = packs.read_members(storage.bucket().open(run.workspace_key), wanted, max_file_bytes=GUARD_FILE_BYTES, max_total_bytes=GUARD_TOTAL_BYTES)
    except Exception:
        logger.exception("jam cloud: could not read the saved files of run %s to check them", run.id)
        return False
    return any(guard.looks_like_text(data) and protected.copied_in(data.decode("utf-8", "ignore")) for data in found.values())


def _closing_note(copy, run, status, workspace_report, saved) -> str:
    notes = []
    if status == "out_of_credits":
        notes.append(f"_{run.payer_name or 'The asker'} ran out of credits, so I stopped here. Add credits and ask again to continue._")
    elif status == "timeout":
        notes.append("_I ran out of time on this request and stopped. Ask again to continue from where the files are now._")
    elif status == "cancelled":
        notes.append("_This request was stopped._")
    elif status == "failed":
        notes.append(f"_I couldn't finish this request{': ' + run.error if run.error else ''}._")
    if not saved and (workspace_report.get("note") or "") not in ("", "unchanged"):
        notes.append(f"_The files from this request weren't saved: {workspace_report['note']}_")
    return "\n\n".join(notes)


def _record_workspace(db, copy, run, report: dict) -> bool:
    """The run says it saved the jam's files: check the object really is there and within limits, then make it the latest."""
    if not report.get("uploaded") or not run.workspace_key:
        return False
    try:
        found = storage.bucket().head(run.workspace_key)
    except Exception:
        logger.exception("jam cloud: could not check the saved files of run %s", run.id)
        return False
    if found is None or found["bytes"] <= 0:
        return False
    if found["bytes"] > config.JAM_WORKSPACE_MAX_BYTES:
        storage.bucket().delete([run.workspace_key])
        return False
    version = (db.execute(select(func.max(JamWorkspaceVersion.version)).where(JamWorkspaceVersion.copy_id == copy.id)).scalar() or 0) + 1
    db.add(JamWorkspaceVersion(copy_id=copy.id, version=version, object_key=run.workspace_key, bytes=found["bytes"],
                               sha256=str(report.get("sha256") or "")[:64] or None, run_id=run.id))
    copy.workspace_version = version
    db.flush()
    old = db.execute(select(JamWorkspaceVersion).where(JamWorkspaceVersion.copy_id == copy.id,
                                                       JamWorkspaceVersion.version <= version - KEEP_WORKSPACE_VERSIONS)).scalars().all()
    if old:
        try:
            storage.bucket().delete([row.object_key for row in old])
        except Exception:
            logger.exception("jam cloud: could not prune old saved files of copy %s", copy.id)
        for row in old:
            db.delete(row)
    return True


def _artifact_prefix(copy) -> str:
    return f"jam/{copy.agent_name}/"


def _jam_files(db, copy) -> dict:
    """{working-folder path: the jam's file record for it}: files the copy made, and the files the owner handed over."""
    handed_over = set((copy.draft or {}).get("files") or [])
    prefix, found = _artifact_prefix(copy), {}
    for record in db.execute(select(FileRecord).where(
            FileRecord.workspace_id == copy.workspace_id, FileRecord.channel_name == copy.channel_name,
            FileRecord.status == "active").order_by(FileRecord.created_at.desc())).scalars():
        if record.filename.startswith(prefix):
            found.setdefault(record.filename, record)
            continue
        # A file the owner handed over is the same file the copy now works on: the jam keeps one
        # "index.html" (and a pin on it keeps showing the current page), not the original plus an edit.
        base = _STAMPED.sub("", record.filename.rsplit("/", 1)[-1])
        if base in handed_over:
            found.setdefault(prefix + base, record)
    return found


def _remove_deleted(db, copy, report: dict) -> int:
    """Files the run deleted, renamed or moved leave the jam's files too (to the trash, like any deleted file)."""
    deleted = [p for p in (report.get("deleted") or []) if isinstance(p, str)][:200]
    still_there = {item.get("path") for item in report.get("changed") or [] if isinstance(item, dict)}
    if not deleted:
        return 0
    existing, prefix, removed, gone = _jam_files(db, copy), _artifact_prefix(copy), 0, []
    for path in deleted:
        record = existing.get(prefix + path)
        if record is None or path in still_there:
            continue
        record.status, record.deleted_at, record.trash_id, record.trash_path = "deleted", _now(), str(uuid.uuid4()), record.filename
        gone.append(record.id)
        removed += 1
    if removed:
        from app.services.public_shares import revoke_file_links
        revoke_file_links(db, gone)   # a public link to a file that no longer exists stops working
        db.commit()
    return removed


def artifact_candidates(report: dict) -> dict:
    """{path: bytes} of the changed files worth showing: visible, not in dependency folders, within the size limit."""
    out = {}
    for item in report.get("changed") or []:
        path, size = item.get("path"), item.get("bytes")
        if not isinstance(path, str) or not isinstance(size, int) or size <= 0 or size > ARTIFACT_MAX_BYTES:
            continue
        parts = path.split("/")
        if path.startswith("/") or ".." in parts or any(p.startswith(".") or p in _SKIP_DIRS for p in parts):
            continue
        out[path] = size
        if len(out) >= ARTIFACTS_PER_RUN:
            break
    return out


async def _publish_artifacts(db, workspace, copy, run, report: dict) -> tuple:
    """Files the run changed become the jam's files (same name replaces the copy's earlier version).

    Returns (attachments for the reply, [{"name", "replaced"}] for the page's version count).
    """
    import mimetypes
    from app.storage import get_file_store
    wanted = artifact_candidates(report)
    if not wanted:
        return [], []
    try:
        stream = storage.bucket().open(run.workspace_key)
        found = packs.read_members(stream, wanted, max_file_bytes=ARTIFACT_MAX_BYTES, max_total_bytes=ARTIFACT_MAX_BYTES * ARTIFACTS_PER_RUN)
    except Exception:
        logger.exception("jam cloud: could not read the saved files of run %s", run.id)
        return [], []
    store, uploader, attachments, changes = get_file_store(), f"openagents:{copy.agent_name}", [], []
    existing = _jam_files(db, copy)
    for path in wanted:
        data = found.get(path)
        if data is None:
            continue
        filename = _artifact_prefix(copy) + path
        content_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
        record = existing.get(filename)
        if record is None:
            file_id = str(uuid.uuid4())
            key = store.save(copy.workspace_id, file_id, path.rsplit("/", 1)[-1], data)
            record = FileRecord(id=file_id, workspace_id=copy.workspace_id, filename=filename, content_type=content_type, size=len(data),
                                storage_key=key, uploaded_by=uploader, channel_name=copy.channel_name)
            db.add(record)
        else:
            record.storage_key = store.save(copy.workspace_id, record.id, path.rsplit("/", 1)[-1], data)
            record.size, record.content_type = len(data), content_type
        attachments.append({"file_id": record.id, "filename": path, "content_type": content_type, "size": len(data)})
        changes.append({"name": path.rsplit("/", 1)[-1], "replaced": existing.get(filename) is not None})
    db.commit()
    return attachments, changes


# ── Speaking in the jam ────────────────────────────────────────────────────

def _notice(db, workspace, copy, text: str, notice: str = "jam_copy") -> None:
    from app.mods.workspace_mod import _post_system_notice
    _post_system_notice(db, workspace, copy.channel_name, text, notice=notice)
    db.commit()


async def _post(db, workspace, copy, content: str, *, message_type: str, metadata: Optional[dict] = None) -> None:
    """A status line from the copy (progress, queue reports). Never wakes another agent."""
    from app.pipeline_factory import pipeline
    from openagents.core.onm_events import Event
    from openagents.core.onm_mods import EventRejected, PipelineContext
    event = Event(type="workspace.message.posted", source=f"openagents:{copy.agent_name}", target=f"channel/{copy.channel_name}",
                  payload={"content": content, "message_type": message_type},
                  metadata={**(metadata or {}), "explicit_targets": [], "target_agents": ["__no_response__"]},
                  visibility="channel", network=copy.workspace_id)
    context = PipelineContext(network_id=copy.workspace_id, agent_address=event.source, db=db, workspace=workspace, token=workspace.password_hash)
    try:
        await pipeline.process(event, context)
        db.commit()
    except EventRejected as exc:
        db.rollback()
        logger.warning("jam cloud: status event rejected: %s", exc.reason)


async def _reply(db, copy, content: str, *, status_kind: str, metadata: dict, attachments: Optional[list] = None) -> None:
    from app.services.cloud_agent import _post_response
    await _post_response(db, copy.workspace_id, f"channel/{copy.channel_name}", copy.agent_name, content, 0,
                         attachments=attachments, explicit_targets=[], status_kind=status_kind, extra_metadata=metadata)


# ── Runs that never reported back ──────────────────────────────────────────

def reconcile_blocking() -> int:
    """`reconcile` with its own database session, for the server's maintenance loop (run on a thread)."""
    import asyncio
    from app.database import SessionLocal
    if not enabled():
        return 0
    db = SessionLocal()
    try:
        return asyncio.run(reconcile(db))
    finally:
        db.close()


async def reconcile(db, limit: int = 20) -> int:
    """Ask the provider about runs that should have ended by now (a lost callback)."""
    if not ensure_tables(db):
        return 0
    cutoff = _now() - timedelta(seconds=config.JAM_RUN_TIMEOUT_SECONDS + 300)
    # "starting" is the moment between our record and the provider's answer: if it lasts, this server
    # stopped mid-request, and the provider either never heard of the run or is running it.
    unsent = _now() - timedelta(seconds=120)
    stuck = db.execute(select(JamCopyRun).where(
        ((JamCopyRun.state.in_(("queued", "running"))) & (JamCopyRun.started_at < cutoff))
        | ((JamCopyRun.state == "starting") & (JamCopyRun.started_at < unsent))).limit(limit)).scalars().all()
    handled = 0
    # Readiness checks waiting for another try at reaching the provider.
    for run in db.execute(select(JamCopyRun).where(JamCopyRun.kind == "readiness", JamCopyRun.state == "waiting").limit(limit)).scalars().all():
        if not _retry_later(run):
            continue
        copy = db.get(JamCopy, run.copy_id)
        if copy is None or copy.status != "checking":
            continue
        _advance(db, copy)
        handled += 1
    for run in stuck:
        try:
            remote = provider.get_run(run.id)
        except provider.ProviderError:
            continue
        if remote is None:
            await on_event(db, run, {"event": "finished", "state": "failed", "result": {"status": "failed", "error": "The request was lost before it could run."}})
        elif remote.get("state") in FINAL:
            await on_event(db, run, {"event": "finished", **remote})
        elif run.state == "starting":
            run.state = "running" if remote.get("state") == "running" else "queued"   # it did reach the provider
            db.commit()
        else:
            continue
        handled += 1
    return handled
