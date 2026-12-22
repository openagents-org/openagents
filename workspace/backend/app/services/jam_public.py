"""Published jams as public pages (hosted): their addresses, the owner's profile, the feed.

A published jam gets a public name. Its address is `https://<JAM_HOST>/<owner>/<name>`, where
`<owner>` is the owner's profile handle (`/u/<handle>` on the website) or, before they chose
one, `~<public id>` of their profile. The same rows list a person's published jams on their
profile and all of them in the feed.

`jam_published` (services/jam_cloud/models) is an index: whether a jam is public stays in its
workspace's settings (services/jam_fork), and every listing checks that again.
"""
import logging
import re
import secrets
import unicodedata
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import func, select

from app.models import Channel, EventRecord, ProfileHandleHold, ProfileLink, PublicProfile, User, Workspace
from app.services import guest_links as svc
from app.services.jam_cloud.models import JamPublished, ensure_tables

logger = logging.getLogger(__name__)
NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
MAX_NAME = 60
MAX_OLD_NAMES = 5
MAX_LISTED = 60
# First parts of the Jam host's own addresses (app/main.py JamHostMiddleware): a person whose
# handle is one of these is addressed by their random profile address instead.
NOT_A_PERSON = frozenset({"own", "setup", "add", "agents", "jams", "mcp", "explore", "v1", "jam", "health", "ready"})
_PUBLIC_ID = re.compile(r"[a-z0-9]{10}")
_HANDLE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def slugify(title: str) -> str:
    """A name for the address from a title: "Bakery website" → "bakery-website". A title with no
    Latin letters or digits gets "jam-" and four random characters."""
    plain = unicodedata.normalize("NFKD", title or "").encode("ascii", "ignore").decode()
    name = re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", plain.lower())).strip("-")[:MAX_NAME].strip("-")
    return name or f"jam-{secrets.token_hex(2)}"


def clean_name(raw: Optional[str]) -> str:
    name = (raw or "").strip().lower()
    if not (1 <= len(name) <= MAX_NAME and NAME.fullmatch(name)):
        raise svc.LinkError(400, f"Use 1–{MAX_NAME} lowercase letters, numbers or hyphens for the jam's name.")
    return name


def _owner_user(db, workspace: Workspace) -> Optional[User]:
    email = (workspace.creator_email or "").strip().lower()
    if not email:
        return None
    return db.execute(select(User).where(func.lower(User.email) == email)).scalars().first()


def owner_key(db, user_id: str) -> str:
    """How a person appears in addresses: their handle, else `~<public id>` of their profile."""
    from app.routers.public_profiles import ensure_link
    profile = db.get(PublicProfile, user_id)
    if profile is not None and profile.handle not in NOT_A_PERSON:
        return profile.handle
    link = db.get(ProfileLink, user_id)
    if link is None:
        # The person's random address is made the first time it is needed, and kept at once:
        # a request that only reads would otherwise drop it and hand out a different one next time.
        link = ensure_link(db, user_id)
        db.commit()
    return f"~{link.public_id}"


def user_for_key(db, key: str) -> Optional[str]:
    """The account behind `<handle>` or `~<public id>`; a handle given up in a change still finds
    its account while it is held, so addresses handed out before the change keep working."""
    key = (key or "").strip().lower()
    if key.startswith("~"):
        return db.execute(select(ProfileLink.user_id).where(ProfileLink.public_id == key[1:])).scalar_one_or_none() \
            if _PUBLIC_ID.fullmatch(key[1:]) else None
    if not (3 <= len(key) <= 28 and _HANDLE.fullmatch(key)):
        return None
    found = db.execute(select(PublicProfile.user_id).where(PublicProfile.handle == key)).scalar_one_or_none()
    if found:
        return found
    return db.execute(select(ProfileHandleHold.user_id).where(ProfileHandleHold.handle == key)).scalar_one_or_none()


def is_handle(db, key: str) -> bool:
    """Whether a one-part address on the Jam host is somebody's profile (not a guest link)."""
    try:
        return user_for_key(db, key) is not None
    except Exception:
        db.rollback()
        return False


def _api_base() -> str:
    import app.config as app_config  # read at call time: settings can be reloaded
    return (app_config.config.PUBLIC_API_BASE or "").rstrip("/")


def public_url(key: str, slug: str) -> str:
    host = svc.jam_host()
    return f"https://{host}/{key}/{slug}" if host else f"{svc.frontend_base()}/jam/p/{key}/{slug}"


def profile_url(key: str) -> str:
    """The person's profile page on the website (the site the Jam page lives on)."""
    site = re.sub(r"/jam/?$", "", svc.jam_landing()) or svc.frontend_base()
    return f"{site}/u/{key}"


def _free_name(db, user_id: str, wanted: str, workspace_id: str) -> str:
    taken = {s for (s,) in db.execute(select(JamPublished.slug).where(
        JamPublished.owner_user_id == user_id, JamPublished.workspace_id != workspace_id)).all()}
    name, n = wanted, 2
    while name in taken:
        suffix = f"-{n}"
        name, n = wanted[:MAX_NAME - len(suffix)].rstrip("-") + suffix, n + 1
    return name


def _summary(db, workspace, channel) -> str:
    from app.services.jam_fork import _topics_and_intro
    topics, intro = _topics_and_intro(db, workspace, channel)
    lines = (topics[0]["text"] if topics else intro or "").splitlines()
    while lines and (not lines[0].strip() or lines[0].lstrip().startswith("#")):   # the topic's own heading
        lines.pop(0)
    text = " ".join(" ".join(lines).split())
    text = re.sub(r"[#*_`>|]+", "", text).strip()
    return text[:237].rstrip() + "…" if len(text) > 240 else text


def _agent_name(db, workspace, channel) -> str:
    from app.models import WorkspaceMember
    member = db.execute(select(WorkspaceMember).where(
        WorkspaceMember.workspace_id == workspace.id, WorkspaceMember.agent_name == channel.master_agent)).scalars().first()
    return (member.display_name if member is not None and member.display_name else channel.master_agent) or ""


def _live_token(db, workspace, channel) -> Optional[str]:
    now = _now()
    live = next((l for l in svc.links_for(db, str(workspace.id), channel.name)
                 if l.revoked_at is None and (l.expires_at is None or svc._aware(l.expires_at) > now)), None)
    return live.token if live is not None else None


def sync(db, workspace: Workspace, channel: Channel, on: bool) -> Optional[JamPublished]:
    """Record that the jam was published (giving it a name the first time) or unpublished.
    Never keeps publishing itself from working: a jam without a signed-in owner, or a server
    without the table, just has no public name."""
    try:
        if not ensure_tables(db):
            return None
        if on:
            owner = _owner_user(db, workspace)
            if owner is not None:
                owner_key(db, owner.id)   # the owner's address exists before the jam's does
        with db.begin_nested():
            row = db.get(JamPublished, str(workspace.id))
            if not on:
                if row is not None:
                    row.published_at = None
                return row
            user, token = _owner_user(db, workspace), _live_token(db, workspace, channel)
            if user is None or token is None:
                return None
            title = (channel.title or "").strip() or "Jam"
            if row is None:
                row = JamPublished(workspace_id=str(workspace.id), channel_name=channel.name, owner_user_id=user.id,
                                   slug=_free_name(db, user.id, slugify(title), str(workspace.id)), old_slugs=[], token=token, forks=0)
                db.add(row)
            row.owner_user_id, row.channel_name, row.token = user.id, channel.name, token
            row.title, row.agent, row.summary = title[:200], _agent_name(db, workspace, channel)[:120], _summary(db, workspace, channel)
            row.forks = max(row.forks or 0, len(_share(workspace).get("forks") or []))
            row.published_at = row.published_at or _now()
            db.flush()
            return row
    except Exception:
        logger.exception("jam public: could not record publish state for %s", workspace.id)
        return None


def _share(workspace) -> dict:
    return ((workspace.settings or {}).get("openagents_share") or {}) if workspace is not None else {}


def forked(db, workspace: Workspace) -> None:
    """One more fork of this jam (shown on its card)."""
    try:
        if not ensure_tables(db):
            return
        with db.begin_nested():
            row = db.get(JamPublished, str(workspace.id))
            if row is not None:
                row.forks = (row.forks or 0) + 1
    except Exception:
        logger.exception("jam public: could not count a fork of %s", workspace.id)


def state(db, workspace: Workspace, channel: Optional[Channel] = None) -> dict:
    """What the jam's own pages show of its public address: {"publicUrl", "publicName", "ownerKey",
    "hasHandle"} while it is published, nothing otherwise. Keeps the listed title current."""
    try:
        if not _share(workspace).get("published_at") or not ensure_tables(db):
            return {}
        row = db.get(JamPublished, str(workspace.id))
        if row is None or row.published_at is None:
            if channel is None:
                return {}
            row = sync(db, workspace, channel, True)   # published before public names existed
            if row is None:
                return {}
            db.commit()
        title = ((channel.title if channel is not None else None) or "").strip()
        if title and title[:200] != row.title:
            row.title = title[:200]
            db.commit()
        key, slug = owner_key(db, row.owner_user_id), row.slug
        return {"publicUrl": public_url(key, slug), "publicName": slug, "ownerKey": key, "hasHandle": not key.startswith("~")}
    except Exception:
        db.rollback()
        logger.exception("jam public: no public address for %s", workspace.id)
        return {}


def rename(db, workspace: Workspace, raw: str) -> dict:
    """The owner picks the last part of the public address. The old one keeps forwarding."""
    name = clean_name(raw)
    row = db.get(JamPublished, str(workspace.id)) if ensure_tables(db) else None
    if row is None:
        raise svc.LinkError(409, "Publish the jam first: only a published jam has a public address.")
    if name != row.slug:
        clash = db.execute(select(JamPublished.workspace_id).where(
            JamPublished.owner_user_id == row.owner_user_id, JamPublished.slug == name,
            JamPublished.workspace_id != row.workspace_id)).first()
        if clash:
            raise svc.LinkError(409, "Another of your jams already uses that name.")
        old = [s for s in (row.old_slugs or []) if s != name]
        row.old_slugs = ([row.slug] + old)[:MAX_OLD_NAMES]
        row.slug = name
    db.commit()
    return state(db, workspace)


def _published_workspace(db, row: JamPublished) -> Optional[Workspace]:
    workspace = db.get(Workspace, row.workspace_id)
    if workspace is None or workspace.status != "active" or not _share(workspace).get("published_at"):
        return None
    return workspace


def resolve(db, key: str, name: str) -> dict:
    """The published jam at `/<key>/<name>`: its guest link, and its address as it is now (the
    page forwards there when it was opened under an earlier handle or name)."""
    missing = svc.LinkError(404, "No published jam at this address.")
    if not ensure_tables(db):
        raise missing
    user_id = user_for_key(db, key)
    name = (name or "").strip().lower()
    if not user_id or not NAME.fullmatch(name) or len(name) > MAX_NAME:
        raise missing
    rows = db.execute(select(JamPublished).where(JamPublished.owner_user_id == user_id, JamPublished.published_at.isnot(None))).scalars().all()
    row = next((r for r in rows if r.slug == name), None) or next((r for r in rows if name in (r.old_slugs or [])), None)
    if row is None or _published_workspace(db, row) is None:
        raise missing
    now_key = owner_key(db, user_id)
    db.commit()   # owner_key may have created the person's random address
    return {"token": row.token, "owner": now_key, "name": row.slug, "url": public_url(now_key, row.slug),
            "moved": now_key != (key or "").strip().lower() or row.slug != name,
            "appUrl": f"{svc.frontend_base()}/jam/{row.token}", **_card(db, [row])[0]}


def last_changes(db, rows: list) -> dict:
    """{workspace id: when the jam's own side last posted in it}: the newest message from the
    owner or an agent in the published thread. A guest's question is not a change to the jam."""
    from sqlalchemy import tuple_
    pairs = [(str(r.workspace_id), f"channel/{r.channel_name}") for r in rows if r.channel_name]
    if not pairs:
        return {}
    found = db.execute(select(EventRecord.network_id, func.max(EventRecord.timestamp)).where(
        tuple_(EventRecord.network_id, EventRecord.target).in_(pairs), EventRecord.type == "workspace.message.posted",
        ~EventRecord.source.ilike(f"human:%@{svc.GUEST_DOMAIN}")).group_by(EventRecord.network_id)).all()
    return {str(network): datetime.fromtimestamp(ms / 1000, tz=timezone.utc) for network, ms in found if ms}


def _card(db, rows: list) -> list:
    """Rows as cards: title, agent, summary, forks, address, and who published each."""
    ids = {r.owner_user_id for r in rows}
    if not ids:
        return []
    users = {u.id: u for u in db.execute(select(User).where(User.id.in_(ids))).scalars().all()}
    handles = dict(db.execute(select(PublicProfile.user_id, PublicProfile.handle).where(PublicProfile.user_id.in_(ids))).all())
    links = {l.user_id: l for l in db.execute(select(ProfileLink).where(ProfileLink.user_id.in_(ids))).scalars().all()}
    # Live jams (services/jam_live): which post by themselves, and when each last did.
    from app.services import jam_live
    jam_ids = [r.workspace_id for r in rows]
    try:
        with db.begin_nested():
            live, posted = jam_live.live_ids(db, jam_ids), jam_live.last_posts(db, jam_ids)
    except Exception:   # a card without its live mark is better than no card
        logger.exception("jam public: could not read which jams are live")
        live, posted = set(), {}
    from app.services import jam_cover, jam_social
    social = jam_social.counts(db, jam_ids)
    try:
        with db.begin_nested():
            changed = last_changes(db, rows)
    except Exception:   # a card dated by its publishing is better than no card
        logger.exception("jam public: could not read when jams last changed")
        changed = {}
    out = []
    for r in rows:
        # Last updated: the newest of its publishing, its own side's last message and its last
        # scheduled post. Never before it was published.
        dates = [svc._aware(d) for d in (r.published_at, changed.get(str(r.workspace_id)), posted.get(r.workspace_id)) if d]
        user, link = users.get(r.owner_user_id), links.get(r.owner_user_id)
        key = handles.get(r.owner_user_id) or (f"~{link.public_id}" if link is not None else owner_key(db, r.owner_user_id))
        shown = link is None or not link.hidden
        avatar = bool(user is not None and (user.avatar_url or "").startswith("data:image/"))
        out.append({
            "title": r.title or "Jam", "agent": r.agent or "", "summary": r.summary or "", "forks": int(r.forks or 0),
            "views": social[str(r.workspace_id)]["views"], "likes": social[str(r.workspace_id)]["likes"],
            "publishedAt": svc._aware(r.published_at).isoformat() if r.published_at else None, "featured": r.featured_at is not None,
            "url": public_url(key, r.slug),
            # The owner's cover image, when they set one (services/jam_cover).
            "cover": jam_cover.url(db.get(Workspace, r.workspace_id), r.token),
            "live": str(r.workspace_id) in live,
            "updatedAt": svc._aware(posted[r.workspace_id]).isoformat() if posted.get(r.workspace_id) else None,
            "lastUpdatedAt": max(dates).isoformat() if dates else None,
            "by": {"name": (user.display_name if user is not None else None) or handles.get(r.owner_user_id) or "OpenAgents member",
                   "key": key, "handle": handles.get(r.owner_user_id),
                   # A hidden profile has no page to link to; its jams are still public.
                   "profileUrl": profile_url(key) if shown else None,
                   "avatarUrl": f"{_api_base()}/v1/jam/public/avatar/{key}" if avatar and shown else None},
        })
    return out


def listing(db, key: Optional[str] = None, limit: int = 30, offset: int = 0) -> dict:
    """Published jams: one person's (`key`) newest first, or everyone's for the feed with the
    team's picks first and the most forked after them."""
    if not ensure_tables(db):
        return {"jams": [], "more": False}
    limit, offset = max(1, min(int(limit or 30), MAX_LISTED)), max(0, int(offset or 0))
    query = select(JamPublished).where(JamPublished.published_at.isnot(None))
    if key is not None:
        user_id = user_for_key(db, key)
        if not user_id:
            return {"jams": [], "more": False}
        query = query.where(JamPublished.owner_user_id == user_id).order_by(JamPublished.published_at.desc())
    else:
        # A jam that posted by itself this week comes before the rest, newest post first.
        from sqlalchemy import case
        from app.services import jam_live
        from app.services.jam_cloud.models import JamCopyRun
        posted = (select(func.max(JamCopyRun.finished_at)).where(
            JamCopyRun.workspace_id == JamPublished.workspace_id, JamCopyRun.trigger_event_id.like(f"{jam_live.RUN_MARK}%"),
            JamCopyRun.state == "done", JamCopyRun.finished_at >= jam_live.fresh_since()).correlate(JamPublished).scalar_subquery())
        query = query.order_by(JamPublished.featured_at.is_(None), JamPublished.featured_at.desc(),
                               case((posted.is_(None), 1), else_=0), posted.desc(),
                               JamPublished.forks.desc(), JamPublished.published_at.desc())
    rows = db.execute(query.offset(offset).limit(limit + 1)).scalars().all()
    more, rows = len(rows) > limit, rows[:limit]
    rows = [r for r in rows if _published_workspace(db, r) is not None]
    cards = _card(db, rows)
    db.commit()
    return {"jams": cards, "more": more}


def avatar(db, key: str) -> Optional[tuple]:
    """(content type, bytes) of the picture a person uploaded, for cards. None when their profile
    is hidden or the picture isn't an uploaded one."""
    import base64
    user_id = user_for_key(db, key)
    if not user_id:
        return None
    link = db.get(ProfileLink, user_id)
    if link is not None and link.hidden:
        return None
    url = db.execute(select(User.avatar_url).where(User.id == user_id)).scalar_one_or_none() or ""
    match = re.fullmatch(r"data:(image/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)", url)
    if not match:
        return None
    try:
        return match.group(1), base64.b64decode(match.group(2))
    except Exception:
        return None


def feature(db, workspace_id: str, on: bool) -> dict:
    """The team puts a published jam first in the feed, or takes it back out of the picks."""
    row = db.get(JamPublished, workspace_id) if ensure_tables(db) else None
    if row is None or _published_workspace(db, row) is None:
        raise svc.LinkError(404, "No published jam with that id.")
    row.featured_at = _now() if on else None
    db.commit()
    return _card(db, [row])[0]
