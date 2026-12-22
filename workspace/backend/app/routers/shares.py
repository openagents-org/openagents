# -*- coding: utf-8 -*-
"""
Conversation sharing endpoints — public snapshot links.

POST   /v1/shares                  Create a share snapshot
GET    /v1/shares                  List the caller's visible shares (optionally one thread's)
GET    /v1/shares/public/{token}   View a shared snapshot (no auth)
DELETE /v1/shares/{share_id}       Stop sharing (soft-delete)

A snapshot stays public until someone stops sharing it, or until its thread or
workspace is deleted. Every route takes the full Authorization header: the
access check reads the person's identity from it.
"""

import logging
import re
import secrets
from typing import Optional

from fastapi import APIRouter, Depends, Header, Query
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Channel, EventRecord, ShareSnapshot, Workspace
from app.response import ResponseCode, json_response, success_response
from app.routers.network import (
    _resolve_workspace,
    _verify_workspace_access,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", tags=["Shares"])

# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------

class CreateShareRequest(BaseModel):
    network: str
    channel: str
    created_by: Optional[str] = "human:user"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _serialize_snapshot(s: ShareSnapshot) -> dict:
    return {
        "id": s.id,
        "workspace_id": str(s.workspace_id),
        "channel_name": s.channel_name,
        "title": s.title,
        "share_token": s.share_token,
        "message_count": s.message_count,
        "status": s.status,
        "created_at": s.created_at.isoformat() if s.created_at else None,
    }


def _may_publish(workspace: Workspace, viewer) -> bool:
    """Whether this caller may make a thread public or take it down again.

    A public snapshot is a person's decision, never an agent's. On a legacy
    workspace that does not enforce login the workspace token is the person's
    credential (as for approvals), so a caller not identified as an agent may
    still share there, as before.
    """
    signed_in = viewer.kind == "human" and bool(viewer.email)
    legacy_open = not workspace.require_login and not viewer.is_agent
    return signed_in or legacy_open


_ADDRESS_RE = re.compile(r"[^\s@:]+@[^\s@]+\.[^\s@]+")


def _public_sender_name(db: Session, workspace_id: str, event: EventRecord, names: dict) -> str:
    """The name shown on the public page. A person's email address never is:
    a message without a sender name used to fall back to its source,
    `human:<email>`, and some clients send the address as the name."""
    from app.services.people_notify import public_name

    def resolve(email: str) -> str:
        email = email.strip().lower()
        if email not in names:
            names[email] = public_name(db, workspace_id, email)
        return names[email]

    payload = event.payload or {}
    source = event.source or ""
    name = payload.get("sender_name")
    name = name.strip() if isinstance(name, str) else ""
    if name and not _ADDRESS_RE.search(name):
        return name
    address = source.split(":", 1)[1] if source.startswith("human:") else ""
    for candidate in (address, payload.get("sender_email"), name[len("human:"):] if name.startswith("human:") else name):
        if isinstance(candidate, str) and _ADDRESS_RE.fullmatch(candidate.strip()):
            return resolve(candidate)
    # No address to look up (an agent, or the legacy `human:user`).
    return _ADDRESS_RE.sub(lambda m: m.group(0).split("@", 1)[0], name or source)


# ---------------------------------------------------------------------------
# POST /v1/shares — create a snapshot
# ---------------------------------------------------------------------------

@router.post("/shares")
def create_share(
    body: CreateShareRequest,
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _resolve_workspace(db, body.network)
    if not workspace:
        return json_response(ResponseCode.NOT_FOUND, "Workspace not found")

    if not _verify_workspace_access(workspace, x_workspace_token, authorization):
        return json_response(ResponseCode.UNAUTHORIZED, "Unauthorized")

    # v1.1: only someone who can read the thread may snapshot it.
    from app.services.visibility import can_view_channel_name, resolve_viewer
    _viewer = resolve_viewer(db, workspace, x_workspace_token, authorization)
    signed_in = _viewer.kind == "human" and bool(_viewer.email)
    if not _may_publish(workspace, _viewer):
        return json_response(ResponseCode.FORBIDDEN, "Only a signed-in person can share a thread publicly")
    if _viewer.is_human and not can_view_channel_name(db, str(workspace.id), _viewer, body.channel):
        return json_response(ResponseCode.FORBIDDEN, "No access to this thread")

    from app.services.personal_assistant import require_shareable_channel
    channel = db.execute(select(Channel).where(
        Channel.workspace_id == str(workspace.id), Channel.name == body.channel,
    )).scalar_one_or_none()
    if channel is not None:
        require_shareable_channel(db, channel)

    channel_target = f"channel/{body.channel}"
    events = db.execute(
        select(EventRecord)
        .where(
            EventRecord.network_id == str(workspace.id),
            EventRecord.target == channel_target,
            EventRecord.type == "workspace.message.posted",
        )
        .order_by(EventRecord.timestamp.asc())
    ).scalars().all()

    # The snapshot is readable without signing in, so it carries no member's
    # email address: mentions (stored as `@<email>` tokens) and sender names
    # read as display names.
    from app.services.people_notify import _readable_mentions
    workspace_id = str(workspace.id)
    sender_names: dict = {}

    # Filter to chat messages only (exclude status, thinking, todos, loading)
    chat_messages = []
    for ev in events:
        payload = ev.payload or {}
        msg_type = payload.get("message_type", "chat")
        if msg_type != "chat":
            continue
        content = payload.get("content", "")
        chat_messages.append({
            "sender_name": _public_sender_name(db, workspace_id, ev, sender_names),
            "sender_type": "human" if ev.source.startswith("human:") else "agent",
            "content": _readable_mentions(db, workspace_id, content, hide_addresses=True) if isinstance(content, str) else content,
            "created_at": ev.created_at.isoformat() if ev.created_at else None,
        })

    if not chat_messages:
        return json_response(ResponseCode.BAD_REQUEST, "No chat messages found in this channel")

    # Resolve thread title
    channel = db.execute(
        select(Channel).where(
            Channel.workspace_id == str(workspace.id),
            Channel.name == body.channel,
        )
    ).scalar_one_or_none()
    title = _readable_mentions(
        db, workspace_id, channel.title if channel and channel.title else body.channel, hide_addresses=True)

    share_token = secrets.token_urlsafe(9)

    snapshot = ShareSnapshot(
        workspace_id=str(workspace.id),
        channel_name=body.channel,
        title=title,
        created_by=f"human:{_viewer.email}" if signed_in else (body.created_by or "human:user"),
        snapshot_data=chat_messages,
        share_token=share_token,
        message_count=len(chat_messages),
    )
    db.add(snapshot)
    db.commit()
    db.refresh(snapshot)

    result = _serialize_snapshot(snapshot)
    return success_response(result)


# ---------------------------------------------------------------------------
# GET /v1/shares/public/{share_token} — public, no auth
# ---------------------------------------------------------------------------

@router.get("/shares/public/{share_token}")
def get_public_share(
    share_token: str,
    db: Session = Depends(get_db),
):
    snapshot = db.execute(
        select(ShareSnapshot).where(
            ShareSnapshot.share_token == share_token,
            ShareSnapshot.status == "active",
        )
    ).scalar_one_or_none()

    if not snapshot:
        return json_response(ResponseCode.NOT_FOUND, "Share not found")

    # Deleting the workspace or the thread takes its snapshots down with it.
    # Both deletions are soft, so the snapshot row itself is still there.
    workspace = db.get(Workspace, snapshot.workspace_id)
    if workspace is None or workspace.status == "deleted":
        return json_response(ResponseCode.NOT_FOUND, "Share not found")
    from app.services.personal_assistant import is_personal_channel
    channel = db.execute(select(Channel).where(
        Channel.workspace_id == snapshot.workspace_id, Channel.name == snapshot.channel_name,
    )).scalar_one_or_none()
    if channel is not None and (channel.status == "deleted" or is_personal_channel(db, channel)):
        return json_response(ResponseCode.NOT_FOUND, "Share not found")

    return success_response({
        "id": snapshot.id,
        "title": snapshot.title,
        "messages": snapshot.snapshot_data,
        "message_count": snapshot.message_count,
        "created_at": snapshot.created_at.isoformat() if snapshot.created_at else None,
    })


# ---------------------------------------------------------------------------
# GET /v1/shares — list shares for workspace
# ---------------------------------------------------------------------------

@router.get("/shares")
def list_shares(
    network: str = Query(...),
    channel: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _resolve_workspace(db, network)
    if not workspace:
        return json_response(ResponseCode.NOT_FOUND, "Workspace not found")

    if not _verify_workspace_access(workspace, x_workspace_token, authorization):
        return json_response(ResponseCode.UNAUTHORIZED, "Unauthorized")

    query = select(ShareSnapshot).where(
        ShareSnapshot.workspace_id == str(workspace.id),
        ShareSnapshot.status == "active",
    )
    if channel:
        query = query.where(ShareSnapshot.channel_name == channel)
    snapshots = db.execute(query.order_by(ShareSnapshot.created_at.desc())).scalars().all()

    # Each entry carries the public token, so list only snapshots of threads
    # the caller can read. Snapshots of personal conversations are already
    # dead links (the public view refuses them); leave them out too.
    from app.services.personal_assistant import personal_channels
    from app.services.visibility import hidden_channel_names, resolve_viewer
    viewer = resolve_viewer(db, workspace, x_workspace_token, authorization)
    left_out = hidden_channel_names(db, str(workspace.id), viewer)
    left_out |= {c.name for c in personal_channels(db, str(workspace.id))}
    return success_response([_serialize_snapshot(s) for s in snapshots if s.channel_name not in left_out])


# ---------------------------------------------------------------------------
# DELETE /v1/shares/{share_id} — soft-delete
# ---------------------------------------------------------------------------

@router.delete("/shares/{share_id}")
def delete_share(
    share_id: str,
    network: str = Query(...),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _resolve_workspace(db, network)
    if not workspace:
        return json_response(ResponseCode.NOT_FOUND, "Workspace not found")

    if not _verify_workspace_access(workspace, x_workspace_token, authorization):
        return json_response(ResponseCode.UNAUTHORIZED, "Unauthorized")

    snapshot = db.execute(
        select(ShareSnapshot).where(
            ShareSnapshot.id == share_id,
            ShareSnapshot.workspace_id == str(workspace.id),
        )
    ).scalar_one_or_none()

    from app.services.visibility import can_view_channel_name, resolve_viewer
    viewer = resolve_viewer(db, workspace, x_workspace_token, authorization)
    # Whoever may publish a thread may take it down; a thread the caller cannot
    # read is answered as if the snapshot did not exist.
    if not snapshot or not can_view_channel_name(db, str(workspace.id), viewer, snapshot.channel_name):
        return json_response(ResponseCode.NOT_FOUND, "Share not found")
    if not _may_publish(workspace, viewer):
        return json_response(ResponseCode.FORBIDDEN, "Only a signed-in person can stop sharing a thread")

    snapshot.status = "deleted"
    db.commit()

    return success_response({"id": share_id, "status": "deleted"})
