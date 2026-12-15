"""Agents from other apps: the workspace side of services/external_agents.py.

GET    /v1/external-agents?network=                 List them, with link and delivery status
POST   /v1/external-agents                          Add one; returns the link code and setup message
POST   /v1/external-agents/{name}/link-code         Issue a new link code (to connect or reconnect)
PATCH  /v1/external-agents/{name}                   Set or clear the wake-up webhook
POST   /v1/external-agents/{name}/test-webhook      Send a sample call to the webhook

Removing one uses the ordinary agent removal. The other app's side is the MCP
endpoint (routers/mcp.py).
"""
import re
from typing import Optional

from fastapi import APIRouter, Depends, Header, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import naming
from app.access import resolve_current_user
from app.database import get_db
from app.models import ExternalAgent, WorkspaceMember
from app.response import ResponseCode, json_response, success_response
from app.routers.network import _resolve_workspace, _verify_workspace_access
from app.services import external_agents
from app.services.access_model import workspace_human_roles
from app.services.agent_hub import HubError

router = APIRouter(prefix="/v1", tags=["Agents from other apps"])

_ADD_ROLES = ("member", "admin", "owner")
_AGENT_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,62}[a-zA-Z0-9]$")


def _iso(value):
    return external_agents._iso(value)


def _format(db, row: ExternalAgent, member: Optional[WorkspaceMember], mine: bool) -> dict:
    data = {
        "agentName": row.agent_name,
        "displayName": (member.display_name if member else None) or row.agent_name,
        "app": row.app,
        "appLabel": external_agents.APPS.get(row.app, row.app),
        "ownerEmail": row.owner_email,
        "mine": mine,
        "linked": row.linked_user_id is not None,
        "linkedAt": _iso(row.linked_at),
        # webhook | events | check_in — how a mention reaches the agent.
        "delivery": external_agents.delivery_mode(db, row),
        "lastSeenAt": _iso(row.last_seen_at),
        "createdAt": _iso(row.created_at),
    }
    if mine:
        # Only the owner sees where it is connected and what is waiting.
        data.update({
            "linkedClientName": row.linked_client_name,
            "webhookUrl": row.webhook_url,
            "hasWebhookKey": bool(row.webhook_key),
            "lastDeliveryAt": _iso(row.last_delivery_at),
            "lastDeliveryError": row.last_delivery_error,
            "pending": external_agents.pending_count(db, row) if row.linked_user_id else 0,
            "linkCodePending": bool(row.link_code_hash and row.link_code_expires_at
                                    and external_agents._aware(row.link_code_expires_at) > external_agents._now()),
        })
    return data


def _member_user(db, workspace, authorization):
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return None, json_response(ResponseCode.UNAUTHORIZED, "Sign in to connect an agent from another app")
    if workspace_human_roles(db, workspace).get(user.email.strip().lower()) not in _ADD_ROLES:
        return None, json_response(ResponseCode.FORBIDDEN, "Only workspace members can add agents")
    return user, None


def _owned(db, network, agent_name, authorization):
    """(workspace, row, member, user) for the signed-in owner of an external agent, else an error response."""
    workspace = _resolve_workspace(db, network)
    if not workspace:
        return None, json_response(ResponseCode.NOT_FOUND, "Network not found")
    user, error = _member_user(db, workspace, authorization)
    if error is not None:
        return None, error
    row = external_agents._row(db, workspace.id, agent_name)
    member = db.get(WorkspaceMember, (str(workspace.id), agent_name))
    if row is None or member is None or member.status == "removed":
        return None, json_response(ResponseCode.NOT_FOUND, "Agent not found")
    if user.email.strip().lower() != (row.owner_email or "").strip().lower():
        return None, json_response(ResponseCode.FORBIDDEN, "Only the agent's owner can manage it")
    return (workspace, row, member, user), None


def _setup(db, workspace, row, member, code: str) -> dict:
    return {
        **_format(db, row, member, mine=True),
        "linkCode": code,
        "linkCodeExpiresAt": _iso(row.link_code_expires_at),
        "mcpUrl": external_agents.mcp_url(),
        "setupMessage": external_agents.setup_message(row, workspace, member, code),
    }


@router.get("/external-agents")
def list_external_agents(
    network: str = Query(..., description="Workspace ID or slug"),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace = _resolve_workspace(db, network)
    if not workspace:
        return json_response(ResponseCode.NOT_FOUND, "Network not found")
    if not _verify_workspace_access(workspace, x_workspace_token, authorization):
        return json_response(ResponseCode.UNAUTHORIZED, "Invalid workspace credentials")
    user = resolve_current_user(db, authorization) if authorization else None
    email = user.email.strip().lower() if user else None
    members = {m.agent_name: m for m in db.execute(
        select(WorkspaceMember).where(WorkspaceMember.workspace_id == workspace.id)).scalars()}
    from app.services.access_model import hidden_agent_names, resolve_principal
    viewer = resolve_principal(db, workspace, x_workspace_token, authorization)
    hidden = hidden_agent_names(db, str(workspace.id), viewer, list(members.values()))
    rows = db.execute(select(ExternalAgent).where(ExternalAgent.workspace_id == str(workspace.id))
                      .order_by(ExternalAgent.created_at.asc())).scalars().all()
    visible = []
    for row in rows:
        member = members.get(row.agent_name)
        if member is None or member.status == "removed" or row.agent_name in hidden:
            continue
        visible.append(_format(db, row, member, mine=bool(email) and email == (row.owner_email or "").strip().lower()))
    return success_response({"external_agents": visible, "apps": external_agents.APPS,
                             "mcp_url": external_agents.mcp_url()})


class AddExternalAgentRequest(BaseModel):
    network: str
    agent_name: str
    app: str = "other"
    display_name: Optional[str] = Field(None, max_length=naming.MAX_DISPLAY_NAME_LENGTH)
    description: Optional[str] = Field(None, max_length=500)


@router.post("/external-agents")
def add_external_agent(body: AddExternalAgentRequest, db: Session = Depends(get_db),
                       authorization: Optional[str] = Header(None)):
    workspace = _resolve_workspace(db, body.network)
    if not workspace:
        return json_response(ResponseCode.NOT_FOUND, "Network not found")
    user, error = _member_user(db, workspace, authorization)
    if error is not None:
        return error
    if body.app not in external_agents.APPS:
        return json_response(ResponseCode.BAD_REQUEST, f"Unknown app '{body.app}'")
    name = body.agent_name.strip()
    if not _AGENT_NAME_RE.match(name) or naming.agent_name_problem(name):
        return json_response(ResponseCode.BAD_REQUEST,
                             "The name must be 3-64 letters, digits, hyphens or underscores")
    display_name = (body.display_name or "").strip() or None
    if display_name and naming.has_unsafe_chars(display_name):
        return json_response(ResponseCode.BAD_REQUEST, "The display name contains characters that are not allowed")

    naming.lock_member_namespace(db, workspace.id)
    existing = db.get(WorkspaceMember, (str(workspace.id), name))
    if existing is not None and existing.status != "removed":
        return json_response(ResponseCode.CONFLICT, f"This workspace already has an agent named “{name}”")
    for candidate in (name, display_name):
        clash = candidate and naming.find_alias_clash(db, workspace.id, candidate, exclude_agent=name)
        if clash:
            return json_response(ResponseCode.CONFLICT,
                                 f"“{candidate}” is already used by the agent “{clash}” in this workspace")
    stale = external_agents._row(db, workspace.id, name)
    if stale is not None:  # left behind by a removal that predates the cleanup hook
        external_agents.release(db, workspace.id, name)
        db.flush()
    row, code = external_agents.create(db, workspace, user.email.strip().lower(), name, body.app,
                                       display_name=display_name, description=body.description)
    db.commit()
    member = db.get(WorkspaceMember, (str(workspace.id), name))
    return success_response(_setup(db, workspace, row, member, code))


@router.post("/external-agents/{agent_name}/link-code")
def new_link_code(agent_name: str, network: str = Query(...), db: Session = Depends(get_db),
                  authorization: Optional[str] = Header(None)):
    """A fresh code and setup message. The current connection keeps working until the code is used."""
    found, error = _owned(db, network, agent_name, authorization)
    if error is not None:
        return error
    workspace, row, member, _user = found
    code = external_agents.new_link_code(row)
    db.commit()
    return success_response(_setup(db, workspace, row, member, code))


class UpdateExternalAgentRequest(BaseModel):
    # An empty address clears the webhook. Omit the key to keep the saved one.
    webhook_url: Optional[str] = Field(None, max_length=2000)
    webhook_key: Optional[str] = Field(None, max_length=2000)


@router.patch("/external-agents/{agent_name}")
def update_external_agent(agent_name: str, body: UpdateExternalAgentRequest, network: str = Query(...),
                          db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    found, error = _owned(db, network, agent_name, authorization)
    if error is not None:
        return error
    _workspace, row, member, _user = found
    if body.webhook_url is not None:
        url = body.webhook_url.strip()
        if not url:
            row.webhook_url, row.webhook_key = None, None
        else:
            problem = external_agents.webhook_problem(url)
            if problem:
                return json_response(ResponseCode.BAD_REQUEST, problem)
            if url != row.webhook_url and body.webhook_key is None:
                row.webhook_key = None  # a key never follows the address it was saved for
            row.webhook_url = url
        row.last_delivery_error = None
    if body.webhook_key is not None and row.webhook_url:
        key = body.webhook_key.strip()
        if key.lower().startswith("bearer "):
            key = key[7:].strip()
        row.webhook_key = key or None
    db.commit()
    return success_response(_format(db, row, member, mine=True))


@router.post("/external-agents/{agent_name}/test-webhook")
def test_webhook(agent_name: str, network: str = Query(...), db: Session = Depends(get_db),
                 authorization: Optional[str] = Header(None)):
    found, error = _owned(db, network, agent_name, authorization)
    if error is not None:
        return error
    workspace, row, _member, _user = found
    try:
        return success_response(external_agents.send_test_webhook(db, row, workspace))
    except HubError as e:
        return json_response(ResponseCode.BAD_REQUEST, e.message)
