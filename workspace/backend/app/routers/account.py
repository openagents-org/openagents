# -*- coding: utf-8 -*-
"""
Account-level endpoints for the signed-in end user (Google or Apple identity).

DELETE /v1/account    Permanently delete the calling user's account data.

This exists to satisfy App Store Review Guideline 5.1.1(v), which requires apps
that support account creation to let users initiate account deletion from inside
the app. Auth is the user's identity bearer token (Authorization: Bearer <id>)
— NOT a workspace token — because deletion spans every workspace the user
touched, so it can't be scoped to a single workspace's token.

Scope of deletion: the user is identified only by email (the app has no
app-managed credential; identity is delegated to Google / Apple). We purge every
row keyed to that email — workspace collaborator memberships, channel human
memberships, and registered device push tokens — across all workspaces. We do
NOT delete whole workspaces the user created, since those may hold other
collaborators' data; their `creator_email` is left intact.
"""

import logging
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, Header
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import exists, func, select
from sqlalchemy.orm import Session

from app.access import (
    default_workspace_name,
    memberships_need_backfill,
    provision_workspace,
    reconcile_memberships,
    resolve_current_user,
)
from app.database import get_db
from app.firebase_auth import verify_identity_token
from app.models import (
    Channel,
    ChannelHumanMember,
    EventRecord,
    DeviceToken,
    User,
    Workspace,
    WorkspaceCollaborator,
    WorkspaceMembership,
)
from app.response import ResponseCode, json_response, success_response
from app.routers.network import _extract_bearer

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", tags=["Account"])


def _authed_email(authorization: Optional[str]) -> Optional[str]:
    """Resolve the calling user's normalized email from the identity bearer,
    or None if absent/invalid."""
    bearer = _extract_bearer(authorization)
    if not bearer:
        return None
    email = verify_identity_token(bearer)
    return email.strip().lower() if email else None


# Shown by older front ends on the workspace list when the sign-in is refused.
SIGN_IN_AGAIN_MESSAGE = "Your sign-in is no longer valid. Please sign out (top right) and sign in again."

@router.get("/account/workspaces")
def list_account_workspaces(
    db: Session = Depends(get_db),
    authorization: Optional[str] = Header(None),
    accept_language: Optional[str] = Header(None),
):
    """List the signed-in user's workspaces — the Membership Home (v1.0).

    Side effects (idempotent): resolves/creates the User row for the verified
    identity, reconciles any pre-v1.0 email-keyed access (creator_email +
    collaborator rows) into first-class WorkspaceMembership rows, and — for a
    brand-new user with no memberships — auto-provisions an empty workspace they
    own (Overleaf-style first run). This is why a GET writes.

    Each entry includes the workspace's shared access token (`token`) so the
    client can connect directly; the caller is a verified member, which is
    exactly who is entitled to that token.
    """
    user = resolve_current_user(db, authorization)
    if not user:
        # Front ends released before 2027-01-01 (still running in desktop apps that have not
        # restarted) print this message as it is, next to a Retry that cannot help. So it
        # says what to do. Newer front ends sign the person out on the 401 and never show it.
        return json_response(ResponseCode.UNAUTHORIZED, SIGN_IN_AGAIN_MESSAGE)

    # A returning, fully migrated user (the common case on every sign-in) has
    # nothing to reconcile or provision: skip the row lock and those writes.
    created = None
    if memberships_need_backfill(db, user):
        # One list request per user at a time past this point. The client
        # retries a request that is slow to answer, and two first-run requests
        # side by side could each see no membership and each provision a
        # workspace.
        db.execute(select(User.id).where(User.id == user.id).with_for_update()).first()

        # Migration bridge: pull legacy email-keyed access into memberships.
        reconcile_memberships(db, user)

        # Brand-new user (no access anywhere) → give them an empty workspace to own.
        has_membership = db.execute(
            select(WorkspaceMembership.workspace_id)
            .where(WorkspaceMembership.user_id == user.id)
            .limit(1)
        ).first()
        if not has_membership:
            created = provision_workspace(db, user, name=default_workspace_name(user, accept_language))

    db.commit()

    rows = db.execute(
        select(Workspace, WorkspaceMembership.role)
        .join(WorkspaceMembership, WorkspaceMembership.workspace_id == Workspace.id)
        .where(
            WorkspaceMembership.user_id == user.id,
            Workspace.status != "deleted",
        )
    ).all()

    # When each workspace was last used: its newest message in any thread.
    # `Workspace.last_activity_at` is only set when an agent joins, so a
    # workspace written in every day kept the date of its last agent restart,
    # and one nobody wrote in moved to the top when its agent reconnected.
    used_ms = dict(db.execute(
        select(Channel.workspace_id, func.max(Channel.last_event_at))
        .where(Channel.workspace_id.in_([ws.id for ws, _ in rows]))
        .group_by(Channel.workspace_id)
    ).all()) if rows else {}

    def last_used(ws):
        ms = used_ms.get(ws.id)
        if ms:
            return datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
        # Nothing written yet: it is as recent as its creation.
        at = ws.created_at or ws.last_activity_at
        return at.replace(tzinfo=timezone.utc) if at is not None and at.tzinfo is None else at

    used = {ws.id: last_used(ws) for ws, _ in rows}
    oldest = datetime.min.replace(tzinfo=timezone.utc)
    rows = sorted(rows, key=lambda row: used[row[0].id] or oldest, reverse=True)

    def listed(ws):
        # A database that once ran the hosted share-link feature can hold
        # workspaces it made (settings["openagents_share"]). They open by their
        # address as before, but are not shown among the person's workspaces
        # unless the owner kept one as a workspace (as in GET /v1/workspaces).
        share = (ws.settings or {}).get("openagents_share")
        return not (isinstance(share, dict) and not share.get("kept_as_workspace"))

    def auto_provisioned(ws, role):
        # Older first-run workspaces predate the marker but kept its name.
        return role == "owner" and (bool((ws.settings or {}).get("auto_provisioned")) or ws.name == "My Workspace")

    # Whether a first-run workspace has been used at all matters only next to a
    # workspace the user was invited to (which one to open), so only then ask.
    invited = any(role != "owner" for _, role in rows)

    def untouched(ws):
        return not db.execute(select(exists().where(
            EventRecord.network_id == ws.id,
            EventRecord.type == "workspace.message.posted",
            EventRecord.source.like("human:%"),
        ))).scalar()

    results = [
        {
            "workspaceId": str(ws.id),
            "name": ws.name,
            "slug": ws.slug,
            # Machine credentials bypass human role checks when used alone.
            # Members and viewers must use their own identity, never this token.
            "token": ws.password_hash if role in ("owner", "admin") else None,
            "role": role,
            "lastActivityAt": used[ws.id].isoformat() if used[ws.id] else None,
            # False while nothing has been written in it (the date is its creation).
            "hasMessages": bool(used_ms.get(ws.id)),
            # False: reachable, but left out of workspace lists (see `listed`).
            "listed": listed(ws),
            "autoProvisioned": auto_provisioned(ws, role),
            # Created by this very request: the user has just been given it.
            "justCreated": created is not None and str(ws.id) == str(created.id),
            "untouched": untouched(ws) if invited and auto_provisioned(ws, role) else None,
        }
        for ws, role in rows
    ]

    return success_response(results)


# ---------------------------------------------------------------------------
# Profile — the signed-in user's cross-workspace identity card
# ---------------------------------------------------------------------------

# Generous cap for a data:image/... avatar: a 256px JPEG is ~10-40KB; base64
# adds ~33%. Anything bigger means the client skipped its downscaling step.
MAX_AVATAR_URL_LENGTH = 200_000

# "skipped" is an answer too: the question is not asked again.
OCCUPATIONS = {
    "student", "developer", "product_design", "marketing_sales",
    "education_research", "founder_freelance", "other", "skipped",
}


class ProfileUpdateRequest(BaseModel):
    # Accept both the wire name ("welcomeSeen") and the field name.
    model_config = ConfigDict(populate_by_name=True)

    display_name: Optional[str] = Field(default=None, max_length=120)
    # "" clears the avatar; None leaves it untouched.
    avatar_url: Optional[str] = None
    # First-run welcome dismissed on this account; None leaves it untouched.
    welcome_seen: Optional[bool] = Field(default=None, alias="welcomeSeen")
    # One of OCCUPATIONS; None leaves it untouched.
    occupation: Optional[str] = None
    # Kept only with occupation "other".
    occupation_other: Optional[str] = Field(default=None, max_length=120, alias="occupationOther")


def _profile_row(user) -> dict:
    return {
        "email": user.email,
        "displayName": user.display_name,
        "avatarUrl": user.avatar_url,
        "welcomeSeen": bool(user.welcome_seen),
        "occupation": user.occupation,
        "occupationOther": user.occupation_other,
    }


@router.get("/account/profile")
def get_profile(
    db: Session = Depends(get_db),
    authorization: Optional[str] = Header(None),
):
    """The signed-in user's profile (name + avatar), shared across workspaces."""
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Invalid identity token")
    db.commit()  # persist the lazily created/refreshed User row
    return success_response(_profile_row(user))


@router.patch("/account/profile")
def update_profile(
    body: ProfileUpdateRequest,
    db: Session = Depends(get_db),
    authorization: Optional[str] = Header(None),
):
    """Update display name and/or avatar. Omitted fields are left untouched;
    an empty-string avatar_url clears the picture."""
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Invalid identity token")

    if body.display_name is not None:
        name = body.display_name.strip()
        if not name:
            return json_response(ResponseCode.BAD_REQUEST, "Display name cannot be empty")
        user.display_name = name

    if body.avatar_url is not None:
        avatar = body.avatar_url.strip()
        if not avatar:
            user.avatar_url = None
        else:
            if not (avatar.startswith("https://") or avatar.startswith("data:image/")):
                return json_response(
                    ResponseCode.BAD_REQUEST,
                    "Avatar must be an https:// URL or a data:image/... URL",
                )
            if len(avatar) > MAX_AVATAR_URL_LENGTH:
                return json_response(ResponseCode.BAD_REQUEST, "Avatar image is too large")
            user.avatar_url = avatar

    if body.welcome_seen is not None:
        user.welcome_seen = body.welcome_seen

    if body.occupation is not None:
        if body.occupation not in OCCUPATIONS:
            return json_response(ResponseCode.BAD_REQUEST, "Unknown occupation")
        user.occupation = body.occupation
        other = (body.occupation_other or "").strip()
        user.occupation_other = (other or None) if body.occupation == "other" else None

    db.commit()
    return success_response(_profile_row(user))


@router.delete("/account")
def delete_account(
    db: Session = Depends(get_db),
    authorization: Optional[str] = Header(None),
):
    """Delete all data belonging to the calling user.

    Identifies the user from the verified identity token's email, then removes
    every email-keyed row across all workspaces. Idempotent: a second call (or a
    user with no stored data) succeeds with zero deletions.
    """
    bearer = _extract_bearer(authorization)
    if not bearer:
        return json_response(ResponseCode.UNAUTHORIZED, "Missing identity token")

    email = verify_identity_token(bearer)
    if not email:
        return json_response(ResponseCode.UNAUTHORIZED, "Invalid identity token")

    email_lower = email.strip().lower()

    collaborators_deleted = db.query(WorkspaceCollaborator).filter(
        WorkspaceCollaborator.email == email_lower
    ).delete(synchronize_session=False)

    channel_memberships_deleted = db.query(ChannelHumanMember).filter(
        ChannelHumanMember.user_email == email_lower
    ).delete(synchronize_session=False)

    devices_deleted = db.query(DeviceToken).filter(
        DeviceToken.user_email == email_lower
    ).delete(synchronize_session=False)

    db.query(User).filter(User.email == email_lower).update(
        {User.occupation: None, User.occupation_other: None}, synchronize_session=False
    )

    db.commit()

    logger.info(
        "account: deleted account for %s (collaborators=%s channel_members=%s devices=%s)",
        email_lower, collaborators_deleted, channel_memberships_deleted, devices_deleted,
    )

    return success_response({
        "email": email_lower,
        "deleted": {
            "collaborators": collaborators_deleted,
            "channel_memberships": channel_memberships_deleted,
            "devices": devices_deleted,
        },
    })
