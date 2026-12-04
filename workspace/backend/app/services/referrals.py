# -*- coding: utf-8 -*-
"""Personal invite links: openagents.org/i/<code> (hosted openagents.org only).

An account's invite code is its profile handle, or ~<public id> until it claims
one: the same two addresses as its profile page (app/routers/public_profiles.py),
so nothing new has to be generated or kept in sync.

openagents.org/i/<code> stores the code in an `oa_invite` cookie on
.openagents.org and sends the visitor to sign up. Once they are signed in, the
Workspace web app claims the code here and clears the cookie.

A claim records who invited whom. It counts only for a newly created account,
never for the inviter's own code, and at most once per account. No reward is
attached to it.
"""

import os
import re
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import ProfileHandleHold, ProfileLink, PublicProfile, Referral, User
from app.routers.public_profiles import ensure_link, normalize_handle

# The Workspace app claims right after the first sign-in. A week leaves room for
# a sign-up finished later (or a claim retried after a network error) without
# letting accounts that existed long before the link was opened count.
NEW_ACCOUNT_WINDOW = timedelta(days=7)
DEFAULT_LINK_BASE = "https://openagents.org/i/"
_PUBLIC_ID = re.compile(r"[a-z0-9]{10}")

CLAIMED = "claimed"
ALREADY_CLAIMED = "already_claimed"
OWN_CODE = "own_code"
UNKNOWN_CODE = "unknown_code"
NOT_NEW_ACCOUNT = "not_new_account"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: Optional[datetime]) -> Optional[datetime]:
    return value.replace(tzinfo=timezone.utc) if value is not None and value.tzinfo is None else value


def link_base() -> str:
    """Where invite links point. REFERRAL_LINK_BASE overrides it (a staging site)."""
    base = os.environ.get("REFERRAL_LINK_BASE", "").strip() or DEFAULT_LINK_BASE
    return base if base.endswith("/") else base + "/"


def _joined_at(user: User) -> Optional[datetime]:
    """When the person behind the row started using the product, as near as the
    row can tell. created_at, unless the row was made before they ever signed in
    (a teammate added them by email): their first verified sign-in then stamps
    email_verified_at, which is later. None means the row was inserted by this
    very request."""
    created = _aware(user.created_at)
    verified = _aware(user.email_verified_at)
    if created is None or verified is None:
        return created
    return max(created, verified)


def own_code(db: Session, user: User) -> str:
    profile = db.get(PublicProfile, user.id)
    if profile is not None:
        return profile.handle
    return "~" + ensure_link(db, user.id).public_id


def resolve_inviter(db: Session, code: str) -> Optional[str]:
    """The id of the account a code belongs to, or None.

    Hidden profile pages still resolve: the code only credits its owner and
    reveals nothing to the person who uses it.
    """
    code = (code or "").strip().lower()
    if code.startswith("~"):
        public_id = code[1:]
        if not _PUBLIC_ID.fullmatch(public_id):
            return None
        return db.execute(
            select(ProfileLink.user_id).where(ProfileLink.public_id == public_id)
        ).scalar_one_or_none()
    handle = normalize_handle(code)
    if not handle:
        return None
    owner = db.execute(
        select(PublicProfile.user_id).where(PublicProfile.handle == handle)
    ).scalar_one_or_none()
    if owner is not None:
        return owner
    # A link shared before its owner used the one allowed handle change keeps
    # working while the old handle is held for them.
    hold = db.get(ProfileHandleHold, handle)
    if hold is not None and _aware(hold.held_until) > _now():
        return hold.user_id
    return None


def invited_count(db: Session, user: User) -> int:
    return db.execute(
        select(func.count()).select_from(Referral).where(Referral.inviter_user_id == user.id)
    ).scalar_one()


def summary(db: Session, user: User) -> dict:
    code = own_code(db, user)
    return {
        "code": code,
        "link": link_base() + code,
        "invitedCount": invited_count(db, user),
    }


def claim(db: Session, user: User, code: str) -> str:
    """Credit the code's owner with this account. Returns one of the statuses above;
    only CLAIMED writes anything. Does not commit."""
    if db.get(Referral, user.id) is not None:
        return ALREADY_CLAIMED
    inviter_id = resolve_inviter(db, code)
    if inviter_id is None:
        return UNKNOWN_CODE
    if inviter_id == user.id:
        return OWN_CODE
    joined = _joined_at(user)
    if joined is not None and _now() - joined > NEW_ACCOUNT_WINDOW:
        return NOT_NEW_ACCOUNT
    try:
        with db.begin_nested():
            db.add(Referral(invitee_user_id=user.id, inviter_user_id=inviter_id, code=code.strip().lower()))
    except IntegrityError:  # claimed at the same moment from another tab or device
        return ALREADY_CLAIMED
    return CLAIMED
