"""Forking and publishing a jam (hosted).

**Fork.** A signed-in guest makes a new jam of their own from one whose owner allows it (or
that is published). The fork gets the topics, the files and a *sealed* copy of the agent: its
own cloud copy built from a snapshot of the original's knowledge and skills. The fork's owner
uses that agent but can never read, edit or take away what it was given: only the original
owner sees and edits the knowledge, on the original jam. The conversation is not copied.

**Publish.** The owner of a jam whose agent runs as a cloud copy makes it public: anyone with
the link reads it, nobody new can post, and visitors fork it to ask the agent. It can be
unpublished at any time. Its public address, its place on the owner's profile and in the feed
are in services/jam_public.

Flags live in the jam workspace's `settings.openagents_share`: `allow_fork`, `published_at`,
`forked_from`, `forks`, `reports` (with `reported_at`, `reports_reviewed_at`). No table.
"""
import base64
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import select

from app.models import Channel, EventRecord, FileRecord, ThreadGuestLink, Workspace
from app.services import guest_links as svc

logger = logging.getLogger(__name__)
MAX_FORKS_LISTED = 200
READ_ONLY = "This jam is public and read-only. Fork it to ask the agent in a jam of your own."


def _share(workspace: Optional[Workspace]) -> dict:
    return ((workspace.settings or {}).get("openagents_share") or {}) if workspace is not None else {}


def is_published(workspace: Optional[Workspace]) -> bool:
    return bool(_share(workspace).get("published_at"))


def _copy(db, workspace, channel):
    from app.services.jam_cloud import copies
    copy = copies.cloud_copy_for(db, workspace.id, channel.name)
    return copy if copy is not None and copy.agent_name == channel.master_agent else None


def allows_fork(workspace) -> bool:
    """The owner's choice. A private jam is forked only once they allow it (`allow_fork`); a
    published one is forked unless they switched that off (`no_fork`)."""
    share = _share(workspace)
    return not share.get("no_fork") if share.get("published_at") else bool(share.get("allow_fork"))


def can_fork(db, workspace, channel) -> bool:
    if not allows_fork(workspace):
        return False
    copy = _copy(db, workspace, channel)
    return copy is not None and copy.status == "ready" and bool(copy.pack_version)


def guest_view(db, workspace, channel) -> dict:
    """What a guest's page needs: is it public, may it be forked, was it forked from somewhere."""
    share = _share(workspace)
    origin = share.get("forked_from") or None
    public = _public_state(db, workspace, channel)
    return {"published": bool(share.get("published_at")), "canFork": can_fork(db, workspace, channel),
            # Someone with no account may fork (a private copy that answers the free questions); else forking asks for one.
            "freeFork": guest_forks_on(),
            "forkedFrom": {"title": origin.get("title"), "owner": origin.get("owner")} if origin else None,
            # A published jam's own address (/<owner>/<name> on the Jam host), and its owner's profile.
            **({"publicUrl": public["publicUrl"], "ownerProfileUrl": public.get("ownerProfileUrl")} if public else {}),
            # A live jam: its agent posts by itself ({"schedule", "nextAt", "lastAt"}; services/jam_live).
            **({"live": live} if (live := _live(db, workspace, channel, public=True)) else {})}


def card(db, token: str, avatar: bool = False) -> dict:
    """What a link preview of a *published* jam may show: its title, its agent and its owner.
    Any other jam has no card (404), so its preview stays the same for every jam."""
    link, workspace, channel = svc.live_link(db, token)
    if not is_published(workspace):
        raise svc.LinkError(404, "No public card for this jam.")
    agents = svc.channel_agents(db, workspace, channel)
    first = next((a for a in agents if a.get("name") == channel.master_agent), agents[0] if agents else None) or {}
    out = {"title": (channel.title or "").strip() or "Jam", "owner": svc.owner_name_for(db, workspace, channel),
           "agent": first.get("displayName") or first.get("display_name") or first.get("name") or "",
           "forks": len(_share(workspace).get("forks") or [])}
    from app.services import jam_cover
    cover = jam_cover.url(workspace, token)
    if cover:
        out["cover"] = cover   # the owner's own picture replaces the drawn card
    if avatar:
        picture = svc.jam_avatars(db, workspace, []).get("owner")
        # Only a picture the person uploaded: other addresses can be private or expire.
        if picture and picture.startswith("data:image/"):
            out["ownerAvatar"] = picture
    return out


def owner_view(db, workspace, channel) -> dict:
    share = _share(workspace)
    copy = _copy(db, workspace, channel)
    origin = share.get("forked_from") or None
    return {"published": bool(share.get("published_at")), "allowFork": allows_fork(workspace),
            # Publishing and forking both need the agent to run as a cloud copy that is ready.
            "cloudReady": copy is not None and copy.status == "ready",
            "sealed": bool(copy is not None and (copy.draft or {}).get("sealed")),
            "forkedFrom": {"title": origin.get("title"), "owner": origin.get("owner")} if origin else None,
            "forks": len(share.get("forks") or []),
            # The picture on the jam's link preview and cards, when the owner set one (services/jam_cover).
            "cover": _cover(db, workspace, channel),
            # Scheduled posts as the owner set them (services/jam_live); None when never set.
            "live": _live(db, workspace, channel),
            # While published: {"publicUrl", "publicName", "ownerKey", "hasHandle"} (services/jam_public).
            **_public_state(db, workspace, channel)}


def _cover(db, workspace, channel) -> Optional[str]:
    from app.services import jam_cover, jam_public
    if not _share(workspace).get("cover"):
        return None
    return jam_cover.url(workspace, jam_public._live_token(db, workspace, channel))


def _live(db, workspace, channel, public: bool = False) -> Optional[dict]:
    from app.services import jam_live
    try:
        return jam_live.public_view(db, workspace, channel) if public else jam_live.owner_view(db, workspace, channel)
    except Exception:
        logger.exception("jam live: could not read the schedule of %s", workspace.id)
        return None


def _public_state(db, workspace, channel) -> dict:
    if not _share(workspace).get("published_at"):
        return {}
    from app.services import jam_public
    found = jam_public.state(db, workspace, channel)
    if found:
        from app.models import ProfileLink
        from app.services.jam_cloud.models import JamPublished
        row = db.get(JamPublished, str(workspace.id))
        link = db.get(ProfileLink, row.owner_user_id) if row is not None else None
        found["ownerProfileUrl"] = jam_public.profile_url(found["ownerKey"]) if link is None or not link.hidden else None
    return found


def set_allow_fork(db, workspace, allow: bool) -> None:
    if _share(workspace).get("published_at"):
        svc._set_share_flag(db, workspace, no_fork=not allow)
    else:
        svc._set_share_flag(db, workspace, allow_fork=bool(allow))
    db.commit()


def _public_text(db, workspace, channel) -> list:
    """What publishing would show anyone: the jam's messages, as items for the safety check."""
    from app.services import jam_safety as safety
    rows = db.execute(select(EventRecord).where(
        EventRecord.network_id == str(workspace.id), EventRecord.target == f"channel/{channel.name}",
        EventRecord.type == "workspace.message.posted").order_by(EventRecord.timestamp.desc(), EventRecord.id.desc()).limit(400)).scalars().all()
    out = []
    for row in reversed(rows):
        payload = row.payload or {}
        text = payload.get("content") or ""
        if (payload.get("message_type") or "chat") != "chat" or not text.strip() or (row.metadata_ or {}).get("recalled"):
            continue
        who = payload.get("sender_display_name") or payload.get("sender_name") or "Message"
        out.append(safety.item(f"message:{row.id}", f"{who}: {safety.label_for(text, 'message')}", text))
    return out


def set_published(db, workspace, channel, on: bool, ignore=()) -> dict:
    if on:
        # A fork's agent is someone else's work, sealed: the public place for it is the jam it came from.
        if _share(workspace).get("forked_from"):
            raise svc.LinkError(409, "A forked jam can't be published: its agent belongs to the jam it was forked from.")
        # A public jam is someone's: it is listed under an account and a name.
        if not workspace.creator_email:
            raise svc.LinkError(409, "Claim this jam to publish it: sign in from your owner link, then publish.", data={"claim": True})
        copy = _copy(db, workspace, channel)
        if copy is None:
            raise svc.LinkError(409, "Move the agent to the cloud to publish: a public jam's agent has to answer without your computer.")
        # Public means anyone reads it: the same safety check as before a jam is created, on
        # everything said in it since. Read without holding the database connection.
        from app.services import jam_safety as safety
        workspace_id, channel_name = str(workspace.id), channel.name
        said = _public_text(db, workspace, channel)
        db.rollback()
        verdict = safety.report(said, safety.run(said), ignored=ignore)
        workspace = db.get(Workspace, workspace_id)
        channel = db.execute(select(Channel).where(Channel.workspace_id == workspace_id, Channel.name == channel_name)).scalar_one()
        if verdict["blocked"]:
            raise svc.LinkError(409, safety.blocked_message(verdict), data={"safety": verdict})
        svc._set_share_flag(db, workspace, published_at=datetime.now(timezone.utc).isoformat())
        # Public means anyone with the link can open it.
        for link in svc.links_for(db, str(workspace.id), channel.name):
            if (link.access or "link") == "invited":
                link.access = "link"
    else:
        svc._set_share_flag(db, workspace, published_at=None)
        from app.services import jam_live
        jam_live.stop(db, workspace, channel)   # a private jam doesn't post by itself
    from app.services import jam_public
    jam_public.sync(db, workspace, channel, on)
    db.commit()
    return owner_view(db, workspace, channel)


def refuse_new_guest(db, link: ThreadGuestLink) -> None:
    """A published jam takes no new participants (people already in it keep posting)."""
    if is_published(db.get(Workspace, link.workspace_id)):
        raise svc.LinkError(403, READ_ONLY, data={"published": True})


def _topics_and_intro(db, workspace, channel) -> tuple:
    rows = db.execute(select(EventRecord).where(
        EventRecord.network_id == str(workspace.id), EventRecord.target == f"channel/{channel.name}",
        EventRecord.type == "workspace.message.posted").order_by(EventRecord.timestamp, EventRecord.id).limit(300)).scalars().all()
    intro, topics = "", []
    for row in rows:
        kind, text = (row.metadata_ or {}).get("share_seed_kind"), (row.payload or {}).get("content") or ""
        if kind == "intro":
            intro = text
        elif kind == "topic" and text.strip():
            topics.append({"author": "agent", "kind": "topic", "text": text})
    return topics, intro


GUEST_FORK = "guest-fork"   # created_by of a copy forked by someone with no account


def guest_forks_on() -> bool:
    """Someone with no account may fork: their copy answers a guest's free questions (JAM_GUEST_FREE_QUESTIONS), then asks for an account."""
    import app.config as app_config  # read at call time: settings can be reloaded
    return app_config.config.JAM_GUEST_FREE_QUESTIONS > 0 and app_config.config.JAM_GUEST_FORKS_PER_DAY > 0


def guest_forks_today(db) -> int:
    from sqlalchemy import func, select
    from app.services.jam_cloud.models import JamCopy
    since = datetime.now(timezone.utc) - timedelta(days=1)
    return db.execute(select(func.count()).select_from(JamCopy).where(JamCopy.created_by == GUEST_FORK, JamCopy.created_at >= since)).scalar() or 0


def fork(db, token: str, user, authorization: Optional[str]) -> dict:
    """Make `user` a jam of their own from the jam behind this guest link. Without an account
    (`user` is None) the new jam is unclaimed: its owner link is the only key, as for any jam
    made without signing in, and its agent answers the free questions."""
    import app.config as app_config  # read at call time: settings can be reloaded
    from anyio.from_thread import run as run_async
    from app.routers.files import Base64UploadRequest, upload_file_base64
    from app.routers.guest_links import PublishRequest
    from app.services.jam_cloud import copies
    from app.storage import get_file_store

    link, workspace, channel = svc.live_link(db, token, authorization)
    if user is None and not guest_forks_on():
        raise svc.LinkError(401, "Sign up or sign in to fork this jam.")
    if not can_fork(db, workspace, channel):
        raise svc.LinkError(403, "This jam can't be forked: its owner hasn't allowed it, or its agent doesn't run as a cloud copy.")
    if user is None and guest_forks_today(db) >= app_config.config.JAM_GUEST_FORKS_PER_DAY:
        raise svc.LinkError(429, "Too many people are trying this without an account right now. Sign up or sign in to ask.")
    origin = _copy(db, workspace, channel)
    source = dict(origin.draft or {})
    topics, intro = _topics_and_intro(db, workspace, channel)
    # No account: the jam has no owner name until someone signs in on its owner page and claims it.
    owner_name = (user.display_name or user.email.split("@")[0])[:60] if user is not None else None
    title = (channel.title or "Jam")[:120]
    made = svc.publish(db, PublishRequest(
        idempotency_key=f"fork:{uuid.uuid4().hex}", title=title, agent_name=origin.agent_name, agent_type="cloud:jam-copy",
        owner_name=owner_name, excerpts=topics, intro=intro or source.get("intro") or None,
        guest_agent_access="open", access="link", guests_can_post=True, guests_can_bring_agents=True), user)
    new_workspace = db.get(Workspace, made["workspaceId"])
    new_channel = svc.share_thread(db, new_workspace)

    # The files as they are now in the original.
    store, names = get_file_store(), []
    for path, record in copies._jam_files(db, origin).items():
        name = path[len(copies._artifact_prefix(origin)):]
        if not name or "/" in name or name in names:
            continue
        try:
            data = store.read(record.storage_key)
            body = Base64UploadRequest(filename=name, content_base64=base64.b64encode(data).decode(), content_type=record.content_type or "application/octet-stream",
                                       channel_name=new_channel.name, network=str(new_workspace.id), source=f"openagents:{origin.agent_name}")
            run_async(lambda: upload_file_base64(body, x_workspace_token=new_workspace.password_hash, authorization=None, db=db))
            names.append(name)
        except Exception:
            db.rollback()
            logger.exception("jam fork: a file could not be copied")

    # The agent: a sealed copy, built from a snapshot of what the original was given.
    selected = [n for n in (source.get("selected_skills") or []) if n in (source.get("skills") or {})]
    forked_from = {"workspace_id": str(workspace.id), "copy_id": origin.id, "title": title, "owner": svc.owner_name_for(db, workspace, channel)}
    copy = copies.create(db, new_workspace, new_channel, origin.agent_name, created_by=user.email if user is not None else GUEST_FORK, draft={
        "intro": intro or source.get("intro") or "", "excerpts": topics, "files": names,
        "selected_skills": selected, "skills": {n: source["skills"][n] for n in selected},
        "skill_files": {n: v for n, v in (source.get("skill_files") or {}).items() if n in selected},
        "include_knowledge": source.get("include_knowledge") is not False, "knowledge": source.get("knowledge") or "",
        "sealed": True, "forked_from": forked_from,
    })
    from app.services import jam_show
    # Made without an account: it closes after JAM_PAGE_DAYS unless someone signs in on its owner page and keeps it.
    svc._set_share_flag(db, new_workspace, forked_from=forked_from, **({jam_show.GUEST_FORK: True} if user is None else {}))
    forks = list(_share(workspace).get("forks") or [])
    forks.append({"workspace_id": str(new_workspace.id), "copy_id": copy.id, "owner": owner_name, "at": datetime.now(timezone.utc).isoformat()})
    svc._set_share_flag(db, workspace, forks=forks[-MAX_FORKS_LISTED:])
    from app.services import jam_public
    jam_public.forked(db, workspace)
    db.commit()
    try:
        copies.seal(db, copy)
    except copies.CopyError as e:
        copy.status, copy.error = "failed", e.message
        db.commit()
    return {"ownerUrl": made["ownerUrl"], "guestUrl": made["guestUrl"], "slug": made.get("slug"), "copy": copies.describe(db, copy)}


def forks_of(db, workspace) -> list:
    """The forks made from this jam, for its owner: who, when, and whether their agent is still on."""
    from app.services.jam_cloud.models import JamCopy
    out = []
    for item in reversed(_share(workspace).get("forks") or []):
        copy = db.get(JamCopy, item.get("copy_id")) if item.get("copy_id") else None
        if copy is None:
            continue   # that fork was deleted
        out.append({"id": copy.id, "owner": item.get("owner"), "at": item.get("at"), "status": copy.status,
                    "revoked": bool((copy.draft or {}).get("revoked"))})
    return out


def revoke_fork(db, workspace, copy_id: str, revoked: bool) -> list:
    """The original owner switches a fork's agent off (or back on): it is their knowledge it runs on."""
    from app.services.jam_cloud import copies
    from app.services.jam_cloud.models import JamCopy
    if not any(item.get("copy_id") == copy_id for item in _share(workspace).get("forks") or []):
        raise svc.LinkError(404, "That fork isn't one of this jam's.")
    copy = db.get(JamCopy, copy_id)
    if copy is None:
        raise svc.LinkError(404, "That fork was deleted.")
    copy.draft = {**(copy.draft or {}), "revoked": bool(revoked)}
    db.commit()
    copies.set_power(db, copy, not revoked, by_origin=True)
    return forks_of(db, workspace)


def report(db, token: str, reason: str, reporter: Optional[str], authorization: Optional[str]) -> dict:
    """Someone flags a published jam. Stored with the jam for the OpenAgents team; never shown in it."""
    link, workspace, channel = svc.live_link(db, token, authorization)
    if not is_published(workspace):
        raise svc.LinkError(400, "Only a published jam can be reported.")
    text = (reason or "").replace("\x00", "").strip()[:1000]
    if not text:
        raise svc.LinkError(400, "Say what is wrong with this jam.")
    reports = list(_share(workspace).get("reports") or [])
    reports.append({"at": datetime.now(timezone.utc).isoformat(), "by": reporter, "reason": text})
    svc._set_share_flag(db, workspace, reports=reports[-50:], reported_at=reports[-1]["at"])
    db.commit()
    logger.warning("jam report: workspace=%s slug=%s by=%s reason=%r", workspace.id, workspace.slug, reporter, text[:200])
    return {"reported": True}


# ── Reports, for the OpenAgents team ───────────────────────────────────────

def is_team(email: Optional[str]) -> bool:
    """One of the people who review reports (JAM_TEAM_EMAILS)."""
    import app.config as app_config  # read at call time: settings can be reloaded
    team = {e.strip() for e in (app_config.config.JAM_TEAM_EMAILS or "").lower().split(",") if e.strip()}
    return bool(email) and email.strip().lower() in team


def _reported(db, workspace) -> dict:
    share = _share(workspace)
    channel = svc.share_thread(db, workspace)
    links = svc.links_for(db, str(workspace.id), channel.name) if channel is not None else []
    live = next((l for l in links if l.revoked_at is None), None)
    reviewed = share.get("reports_reviewed_at")
    reports = list(reversed(share.get("reports") or []))
    return {
        "workspaceId": str(workspace.id), "title": (channel.title if channel is not None else None) or workspace.name,
        "owner": {"name": svc.owner_name_for(db, workspace, channel) if channel is not None else None, "email": workspace.creator_email},
        "url": svc.guest_url(live.token) if live is not None else None,
        "published": bool(share.get("published_at")), "publishedAt": share.get("published_at"),
        "deleted": workspace.status != "active",
        "reports": reports, "reportedAt": share.get("reported_at"), "reviewedAt": reviewed,
        # Waiting for the team: something was reported after the last review.
        "open": bool(reports) and (not reviewed or (share.get("reported_at") or "") > reviewed),
    }


def reported_jams(db) -> list:
    """Every jam somebody reported, the ones still waiting first, newest report first."""
    # A text match on the settings (works on every database); the page is opened rarely.
    from sqlalchemy import Text, cast
    rows = db.execute(select(Workspace).where(cast(Workspace.settings, Text).like('%"reported_at"%')).limit(500)).scalars().all()
    out = [_reported(db, w) for w in rows if _share(w).get("reports")]
    out.sort(key=lambda j: j["reportedAt"] or "", reverse=True)
    out.sort(key=lambda j: not j["open"])
    return out


def review_report(db, workspace_id: str, action: str, by: str) -> dict:
    """The team's decision on a reported jam: `unpublish` it, or `dismiss` the reports (it stays public)."""
    workspace = db.get(Workspace, workspace_id)
    if workspace is None or not _share(workspace).get("reports"):
        raise svc.LinkError(404, "No reported jam with that id.")
    if action not in ("unpublish", "dismiss"):
        raise svc.LinkError(400, "The action is `unpublish` or `dismiss`.")
    now = datetime.now(timezone.utc).isoformat()
    values = {"reports_reviewed_at": now, "reports_reviewed_by": by, "reports_decision": action}
    if action == "unpublish":
        values["published_at"] = None
    svc._set_share_flag(db, workspace, **values)
    if action == "unpublish":
        from app.services import jam_public
        channel = svc.share_thread(db, workspace)
        if channel is not None:
            jam_public.sync(db, workspace, channel, False)
    db.commit()
    logger.warning("jam report reviewed: workspace=%s action=%s by=%s", workspace.id, action, by)
    return _reported(db, workspace)
