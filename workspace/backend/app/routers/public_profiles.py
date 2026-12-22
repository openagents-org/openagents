"""Opt-in public account profiles, independent of workspace membership."""
import logging
import os
import re
import secrets
import time
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import APIRouter, Depends, Header, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.models import ProfileHandleHold, ProfileHandlePrompt, ProfileLink, PublicProfile, User
from app.response import ResponseCode, json_response, success_response
from app.services import profile_links

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/v1", tags=["Profiles"])
_HANDLE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
# Handles nobody can claim: site paths, roles, the platform's own names, and
# agent or vendor names someone could use to impersonate. Self-hosters and the
# team add more (for example staff handles) with PROFILE_RESERVED_HANDLES.
_BUILTIN_RESERVED = frozenset("""
    about account accounts admin administrator api app apps auth billing blog careers contact
    dashboard developer developers docs download downloads explore guest help home invite
    invites jam jams legal login logout me mod moderator mods news null official oauth
    openagents openagents-org owner pricing privacy profile profiles register reset-password
    root security settings share signin signup staff status support system team terms test
    u undefined user users verify-email webmaster workspace workspaces www
    anthropic claude claude-code openai chatgpt codex gpt cursor copilot github-copilot gemini
    google github microsoft opencode hermes nous openclaw workbuddy qwen deepseek kimi
""".split())
_IMAGE_DATA = re.compile(r"data:image/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+")
_GITHUB_AVATAR = re.compile(r"https://avatars\.githubusercontent\.com/u/(\d{1,12})(?:\?.*)?")
# Random page addresses: /u/~<public_id>. "~" can never appear in a handle.
_PUBLIC_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"  # no 0/1/i/l/o lookalikes
# Lookups accept any 10 lowercase letters/digits: addresses made by migration 106 are hex.
_PUBLIC_ID = re.compile(r"[a-z0-9]{10}")
CHANGE_WINDOW = timedelta(days=30)
HOLD_PERIOD = timedelta(days=90)
# One lock key for every claim or change, so the hold check and the write are
# atomic across accounts. Claims are rare; contention is not a concern.
_CLAIM_LOCK = 1040001


def _reserved() -> frozenset:
    extra = os.environ.get("PROFILE_RESERVED_HANDLES", "")
    return _BUILTIN_RESERVED | {h.strip().lower() for h in extra.split(",") if h.strip()}


def normalize_handle(value: str) -> str | None:
    value = value.strip().lower()
    if 3 <= len(value) <= 28 and _HANDLE.fullmatch(value) and value not in _reserved():
        return value
    return None


def _new_public_id() -> str:
    return "".join(secrets.choice(_PUBLIC_ID_ALPHABET) for _ in range(10))


def ensure_link(db: Session, user_id: str) -> ProfileLink:
    """The account's page address, created on first need (no backfill)."""
    link = db.get(ProfileLink, user_id)
    if link is not None:
        return link
    for _ in range(5):
        try:
            with db.begin_nested():
                link = ProfileLink(user_id=user_id, public_id=_new_public_id())
                db.add(link)
            return link
        except IntegrityError:
            existing = db.get(ProfileLink, user_id)  # created at the same moment elsewhere
            if existing is not None:
                return existing
    raise RuntimeError("could not allocate a profile address")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime | None) -> datetime | None:
    return value.replace(tzinfo=timezone.utc) if value is not None and value.tzinfo is None else value


def _change_deadline(profile: PublicProfile) -> datetime | None:
    """When the one allowed change stops being available, or None if it is gone."""
    if profile.handle_changed_at is not None or profile.claimed_at is None:
        return None
    deadline = _aware(profile.claimed_at) + CHANGE_WINDOW
    return deadline if deadline > _now() else None


def _available(db: Session, handle: str, user_id: str) -> bool:
    owner = db.execute(select(PublicProfile.user_id).where(PublicProfile.handle == handle)).scalar_one_or_none()
    if owner is not None and owner != user_id:
        return False
    hold = db.get(ProfileHandleHold, handle)
    return hold is None or hold.user_id == user_id or _aware(hold.held_until) <= _now()


_github_logins: dict[str, tuple[float, str | None]] = {}


def github_login(github_id: str) -> str | None:
    """The GitHub username for a numeric account id, via GitHub's public API.

    Cached per process (a day for answers, ten minutes for failures). Set
    GITHUB_API_TOKEN to raise GitHub's unauthenticated rate limit.
    """
    cached = _github_logins.get(github_id)
    if cached and cached[0] > time.monotonic():
        return cached[1]
    headers = {"Accept": "application/vnd.github+json"}
    if token := os.environ.get("GITHUB_API_TOKEN"):
        headers["Authorization"] = f"Bearer {token}"
    login = None
    try:
        reply = httpx.get(f"https://api.github.com/user/{github_id}", headers=headers, timeout=2.5)
        if reply.status_code == 200:
            login = (reply.json().get("login") or "").strip() or None
    except Exception as exc:  # suggestion only; never fail the request
        logger.info("public_profiles: GitHub login lookup failed: %s", exc)
    _github_logins[github_id] = (time.monotonic() + (86400 if login else 600), login)
    return login


def _slug(value: str) -> str:
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", value.lower())).strip("-")[:28].strip("-")


def suggest_handle(db: Session, user: User) -> str | None:
    """A free handle to pre-fill: the GitHub username for GitHub accounts, else
    one from the display name. Never derived from the email address."""
    candidates = []
    match = _GITHUB_AVATAR.fullmatch(user.avatar_url or "")
    if match and (login := github_login(match.group(1))):
        candidates.append(_slug(login))
    if user.display_name:
        candidates.append(_slug(user.display_name))
    for candidate in candidates:
        handle = normalize_handle(candidate)
        if handle and _available(db, handle, user.id):
            return handle
    return None


def _own_profile(db: Session, user: User, profile: PublicProfile | None) -> dict:
    deadline = _change_deadline(profile) if profile else None
    link = ensure_link(db, user.id)
    return {
        "publicId": link.public_id,
        "hidden": link.hidden,
        # Show the one-time "choose your handle" step: no handle yet and no "Not now".
        "promptHandle": profile is None and db.get(ProfileHandlePrompt, user.id) is None,
        "handle": profile.handle if profile else None,
        "bio": profile.bio if profile else "",
        "about": link.about or "",
        "links": profile_links.published(link.links),
        # Kept for older clients: pages are now shown unless hidden.
        "isPublic": not link.hidden,
        "suggestedHandle": None if profile else suggest_handle(db, user),
        "canChangeHandle": deadline is not None,
        "handleChangeDeadline": deadline.isoformat() if deadline else None,
    }


ABOUT_LIMIT = 1000


class ProfileUpdate(BaseModel):
    # Omit the handle to change only visibility (or the bio, once a handle exists).
    handle: str | None = Field(default=None, max_length=64)
    bio: str | None = Field(default=None, max_length=160)
    hidden: bool | None = None
    # A longer description and links to other accounts; neither needs a handle.
    # An empty string, or an empty link, removes it.
    about: str | None = Field(default=None, max_length=ABOUT_LIMIT)
    links: dict[str, str | None] | None = None
    # Ignored: older clients sent is_public=false by default, which would hide
    # pages that are now shown unless their owner hides them.
    is_public: bool | None = None


@router.get("/account/public-profile")
def get_own_profile(response: Response, db: Session = Depends(get_db), authorization: str | None = Header(None)):
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to manage your profile.")
    payload = _own_profile(db, user, db.get(PublicProfile, user.id))
    db.commit()
    response.headers["Cache-Control"] = "private, no-store"
    return success_response(payload)


def _checked_links(body: ProfileUpdate):
    """(links, None) when the links are acceptable or absent, else (None, error response)."""
    if body.links is None:
        return None, None
    try:
        return profile_links.normalize_all(body.links), None
    except profile_links.LinkError as problem:
        return None, json_response(ResponseCode.BAD_REQUEST, str(problem))


def _save_details(link: ProfileLink, body: ProfileUpdate, links: dict | None) -> None:
    if body.about is not None:
        link.about = body.about.strip() or None
    if links is not None:
        link.links = links or None


def _save_without_handle(db: Session, user: User, body: ProfileUpdate, links: dict | None):
    profile = db.get(PublicProfile, user.id)
    if body.bio is not None and body.bio.strip() and profile is None:
        return json_response(ResponseCode.BAD_REQUEST, "Claim a handle to add a bio.")
    link = ensure_link(db, user.id)
    if body.hidden is not None:
        link.hidden = body.hidden
    _save_details(link, body, links)
    if profile is not None:
        if body.bio is not None:
            profile.bio = body.bio.strip()
        profile.is_public = not link.hidden
    db.flush()
    payload = _own_profile(db, user, profile)
    db.commit()
    return success_response(payload)


@router.put("/account/public-profile")
def save_own_profile(body: ProfileUpdate, db: Session = Depends(get_db), authorization: str | None = Header(None)):
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to manage your profile.")
    if body.bio is not None and "\x00" in body.bio:
        return json_response(ResponseCode.BAD_REQUEST, "Remove invalid characters from your bio.")
    if body.about is not None and "\x00" in body.about:
        return json_response(ResponseCode.BAD_REQUEST, "Remove invalid characters from your description.")
    links, refused = _checked_links(body)
    if refused is not None:
        return refused
    if body.handle is None:
        return _save_without_handle(db, user, body, links)
    handle = normalize_handle(body.handle)
    if not handle:
        return json_response(ResponseCode.BAD_REQUEST, "Choose 3–28 letters, numbers or hyphens. This handle may be reserved.")

    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": _CLAIM_LOCK})
    # Serialize writes by the same account (and claims in databases without advisory locks).
    db.execute(select(User.id).where(User.id == user.id).with_for_update()).scalar_one()
    profile = db.get(PublicProfile, user.id)
    if profile is None or profile.handle != handle:
        if profile is not None and _change_deadline(profile) is None:
            return json_response(ResponseCode.CONFLICT, "Your handle can no longer be changed.")
        if not _available(db, handle, user.id):
            return json_response(ResponseCode.CONFLICT, "This handle is already taken.")
        now = _now()
        db.execute(delete(ProfileHandleHold).where(
            (ProfileHandleHold.handle == handle) | (ProfileHandleHold.held_until <= now)))
        if profile is None:
            profile = PublicProfile(user_id=user.id, handle=handle, claimed_at=now)
            db.add(profile)
        else:
            db.add(ProfileHandleHold(handle=profile.handle, user_id=user.id, held_until=now + HOLD_PERIOD))
            profile.handle = handle
            profile.handle_changed_at = now

    if body.bio is not None:
        profile.bio = body.bio.strip()
    link = ensure_link(db, user.id)
    if body.hidden is not None:
        link.hidden = body.hidden
    _save_details(link, body, links)
    profile.is_public = not link.hidden
    try:
        db.flush()
        payload = _own_profile(db, user, profile)
        db.commit()
    except IntegrityError:
        db.rollback()
        return json_response(ResponseCode.CONFLICT, "This handle is already taken.")
    return success_response(payload)


@router.post("/account/public-profile/prompt-dismissed")
def dismiss_handle_prompt(db: Session = Depends(get_db), authorization: str | None = Header(None)):
    """Not now: stop offering the choose-a-handle step to this account on every device."""
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to manage your profile.")
    if db.get(ProfileHandlePrompt, user.id) is None:
        db.add(ProfileHandlePrompt(user_id=user.id))
        try:
            db.commit()
        except IntegrityError:  # dismissed at the same moment on another device
            db.rollback()
    else:
        db.commit()
    return success_response({"promptHandle": False})


@router.get("/profiles/{handle}")
def read_public_profile(handle: str, response: Response, db: Session = Depends(get_db)):
    """A profile by handle, or by random address when the path is ~<public_id>.

    Every account's page is shown unless its owner hid it; unknown and hidden
    pages both return 404.
    """
    row = None
    if handle.startswith("~"):
        public_id = handle[1:].lower()
        if _PUBLIC_ID.fullmatch(public_id):
            row = db.execute(
                select(ProfileLink, PublicProfile, User.display_name, User.avatar_url)
                .select_from(ProfileLink)
                .join(User, ProfileLink.user_id == User.id)
                .outerjoin(PublicProfile, PublicProfile.user_id == User.id)
                .where(ProfileLink.public_id == public_id)
            ).one_or_none()
    elif normalized := normalize_handle(handle):
        row = db.execute(
            select(ProfileLink, PublicProfile, User.display_name, User.avatar_url)
            .select_from(PublicProfile)
            .join(User, PublicProfile.user_id == User.id)
            .outerjoin(ProfileLink, ProfileLink.user_id == User.id)
            .where(PublicProfile.handle == normalized)
        ).one_or_none()
    if row is not None and row[0] is not None and row[0].hidden:
        row = None
    if row is None:
        error = json_response(ResponseCode.NOT_FOUND, "Profile unavailable.")
        error.headers["Cache-Control"] = "no-store"
        return error
    link, profile, display_name, avatar = row
    if link is None:  # a handle claimed before random addresses existed
        link = ensure_link(db, profile.user_id)
        db.commit()
    # Uploaded raster photos can be published. Existing external avatars can
    # contain signed or private URLs, so use the profile initials for those.
    safe_avatar = avatar if avatar and _IMAGE_DATA.fullmatch(avatar) else None
    response.headers["Cache-Control"] = "no-store"
    return success_response({
        "publicId": link.public_id,
        "handle": profile.handle if profile else None,
        "displayName": display_name or (profile.handle if profile else "") or "OpenAgents member",
        "bio": profile.bio if profile else "",
        "about": link.about or "",
        "links": profile_links.published(link.links),
        "avatarUrl": safe_avatar,
    })
