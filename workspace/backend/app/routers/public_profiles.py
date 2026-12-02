"""Opt-in public account profiles, independent of workspace membership."""
import logging
import os
import re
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
from app.models import ProfileHandleHold, ProfileHandlePrompt, PublicProfile, User
from app.response import ResponseCode, json_response, success_response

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
    return {
        # Show the one-time "choose your handle" step: no handle yet and no "Not now".
        "promptHandle": profile is None and db.get(ProfileHandlePrompt, user.id) is None,
        "handle": profile.handle if profile else None,
        "bio": profile.bio if profile else "",
        "isPublic": bool(profile and profile.is_public),
        "suggestedHandle": None if profile else suggest_handle(db, user),
        "canChangeHandle": deadline is not None,
        "handleChangeDeadline": deadline.isoformat() if deadline else None,
    }


class ProfileUpdate(BaseModel):
    handle: str = Field(max_length=64)
    bio: str = Field(default="", max_length=160)
    is_public: bool = False


@router.get("/account/public-profile")
def get_own_profile(response: Response, db: Session = Depends(get_db), authorization: str | None = Header(None)):
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to manage your profile.")
    payload = _own_profile(db, user, db.get(PublicProfile, user.id))
    db.commit()
    response.headers["Cache-Control"] = "private, no-store"
    return success_response(payload)


@router.put("/account/public-profile")
def save_own_profile(body: ProfileUpdate, db: Session = Depends(get_db), authorization: str | None = Header(None)):
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to manage your profile.")
    if "\x00" in body.bio:
        return json_response(ResponseCode.BAD_REQUEST, "Remove invalid characters from your bio.")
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

    profile.bio = body.bio.strip()
    profile.is_public = body.is_public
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
    handle = normalize_handle(handle)
    row = db.execute(
        select(PublicProfile, User.display_name, User.avatar_url)
        .join(User, PublicProfile.user_id == User.id)
        .where(PublicProfile.handle == handle, PublicProfile.is_public.is_(True))
    ).one_or_none() if handle else None
    if not row:
        error = json_response(ResponseCode.NOT_FOUND, "Profile unavailable.")
        error.headers["Cache-Control"] = "no-store"
        return error
    profile, display_name, avatar = row
    # Uploaded raster photos can be published. Existing external avatars can
    # contain signed or private URLs, so use the profile initials for those.
    safe_avatar = avatar if avatar and _IMAGE_DATA.fullmatch(avatar) else None
    response.headers["Cache-Control"] = "no-store"
    return success_response({
        "handle": profile.handle,
        "displayName": display_name or profile.handle,
        "bio": profile.bio,
        "avatarUrl": safe_avatar,
    })
