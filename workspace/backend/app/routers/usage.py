# -*- coding: utf-8 -*-
"""Token usage page.

GET /v1/usage?network=&days=7|30|90&scope=workspace|mine&agent=<name>

What agents reported spending on their replies (services/token_usage), summed
by day, agent, model, thread and person.

Who sees what:
- An admin or owner sees the whole workspace (``scope=workspace``, their
  default) or only their own part (``scope=mine``).
- Everyone else sees their own part: replies they asked for, and every reply
  of an agent they own, since that agent spends their account.
- A thread the viewer cannot open is counted, but not named.
- Agents in view that were connected in the period but reported nothing are
  listed with the reason (``not_reporting``).
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, Header, Query
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Channel, TokenUsage, User, WorkspaceMember
from app.response import ResponseCode, json_response, success_response
from app.routers.network import _resolve_workspace, _verify_workspace_access
from app.services.access_model import can_view_channel, resolve_principal
from app.services.token_usage import MAX_ROWS, RANGES_DAYS, REPORTING_AGENT_TYPES, summarize

router = APIRouter(prefix="/v1", tags=["Usage"])


@router.get("/usage")
def token_usage(
    network: str = Query(..., description="Workspace ID or slug"),
    days: int = Query(30),
    scope: Optional[str] = Query(None),
    agent: Optional[str] = Query(None, description="Only this agent's replies"),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _resolve_workspace(db, network)
    if not workspace:
        return json_response(ResponseCode.NOT_FOUND, "Network not found")
    if not _verify_workspace_access(workspace, x_workspace_token, authorization):
        return json_response(ResponseCode.UNAUTHORIZED, "Invalid workspace credentials")
    if days not in RANGES_DAYS:
        days = 30
    workspace_id = str(workspace.id)
    principal = resolve_principal(db, workspace, x_workspace_token, authorization)
    email = principal.owner_email if principal.is_agent else principal.email
    whole = principal.is_admin and scope != "mine"
    if not whole and not email:
        return json_response(ResponseCode.FORBIDDEN, "Sign in to see your usage")

    members = db.execute(
        select(WorkspaceMember).where(WorkspaceMember.workspace_id == workspace_id)
    ).scalars().all()
    conditions = []
    if not whole:
        own_agents = [m.agent_name for m in members if (m.owner_email or "").strip().lower() == email]
        mine = TokenUsage.requester_email == email
        conditions.append(or_(mine, TokenUsage.agent_name.in_(own_agents)) if own_agents else mine)

    agent = (agent or "").strip() or None
    if agent:
        conditions.append(TokenUsage.agent_name == agent)

    data = summarize(db, workspace_id, days=days, conditions=conditions)

    by_name = {m.agent_name: m for m in members}
    for row in data["agents"]:
        member = by_name.get(row["agent"])
        row["display_name"] = member.display_name if member else None
        row["agent_type"] = member.agent_type if member else None
        row["owner_email"] = member.owner_email if member else None

    names = [row["channel"] for row in data["threads"]]
    channels = {}
    if names:
        for channel in db.execute(
            select(Channel).where(Channel.workspace_id == workspace_id, Channel.name.in_(names))
        ).scalars().all():
            channels[channel.name] = channel
    for row in data["threads"]:
        channel = channels.get(row["channel"])
        visible = channel is not None and can_view_channel(db, workspace_id, principal, channel)
        row["title"] = channel.title if visible else None
        row["deleted"] = channel is None
        row["private"] = channel is not None and not visible
        if not visible:
            row["channel"] = None

    emails = [row["email"] for row in data["people"] if row["email"]]
    display = {}
    if emails:
        for user in db.execute(select(User).where(User.email.in_(emails))).scalars().all():
            display[(user.email or "").lower()] = user.display_name
    for row in data["people"]:
        row["display_name"] = display.get((row["email"] or "").lower())

    # Agents in view that were connected in the period but have no counts, and
    # why: the page says so instead of leaving them out silently.
    counted = {row["agent"] for row in data["agents"]}
    since = datetime.now(timezone.utc) - timedelta(days=days)
    missing = []
    for member in ([] if agent else members):
        if member.agent_name in counted:
            continue
        if not whole and (member.owner_email or "").strip().lower() != email:
            continue
        seen = member.last_heartbeat
        if seen is not None and seen.tzinfo is None:
            seen = seen.replace(tzinfo=timezone.utc)
        if member.status != "online" and (seen is None or seen < since):
            continue
        agent_type = (member.agent_type or "").strip().lower()
        missing.append({
            "agent": member.agent_name,
            "display_name": member.display_name,
            "agent_type": member.agent_type,
            "reason": "no_counts" if agent_type in REPORTING_AGENT_TYPES else "unsupported",
        })
    missing.sort(key=lambda row: (row["reason"], row["agent"]))
    data["not_reporting"] = missing[:MAX_ROWS]

    data["agent"] = agent
    data["scope"] = "workspace" if whole else "mine"
    data["can_see_workspace"] = bool(principal.is_admin)
    data["reporting_agent_types"] = sorted(REPORTING_AGENT_TYPES)
    return success_response(data)
