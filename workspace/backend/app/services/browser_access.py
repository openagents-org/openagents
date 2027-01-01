# -*- coding: utf-8 -*-
"""Who may see and use a browser tab.

A tab belongs to one person: the person who opened it, or the owner of the agent
that did. Saved sign-ins (browser contexts) follow the same rule.

- The owner and the owner's agents use the tab.
- A tab shown in a thread is also open to that thread: the people who can see the
  thread may use it, and other people's agents there may only watch (read the page,
  take screenshots). A saved sign-in is never opened by the thread alone.
- Tabs from before owners were recorded take the owner of the agent that created
  them. Ones opened by a person have no recorded owner and stay with the
  workspace's admins.
- A machine credential that names no agent keeps the full access it has everywhere
  else (legacy connections).
"""

from typing import Dict, Optional

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Channel, WorkspaceMember
from app.services import access_model
from app.services.access_model import Principal

USE = "use"
WATCH = "watch"


def principal_for(db: Session, workspace, token: Optional[str], authorization: Optional[str],
                  source: Optional[str] = None) -> Principal:
    """The caller; an agent may also name itself as ``source`` in the request."""
    return access_model.resolve_principal(db, workspace, token, authorization,
                                          agent_name=access_model.agent_name_from_source(source))


def person_of(principal: Principal) -> Optional[str]:
    """The person a caller acts for: themselves, or their agent's owner."""
    if principal.kind == "human":
        return principal.email
    if principal.kind == "agent":
        return principal.owner_email
    return None


def owner_of(db: Session, record, cache: Optional[Dict[str, Optional[str]]] = None) -> Optional[str]:
    """The owner of a tab or saved sign-in, lower-cased; None when nobody is recorded."""
    if record.owner_email:
        return record.owner_email.strip().lower()
    name = access_model.agent_name_from_source(record.created_by)
    if not name:
        return None
    if cache is not None and name in cache:
        return cache[name]
    member = db.execute(select(WorkspaceMember).where(
        WorkspaceMember.workspace_id == str(record.workspace_id), WorkspaceMember.agent_name == name,
    )).scalar_one_or_none()
    owner = (member.owner_email or "").strip().lower() or None if member is not None else None
    if cache is not None:
        cache[name] = owner
    return owner


def _owner_access(principal: Principal, owner: Optional[str]) -> Optional[str]:
    if principal.machine:
        return USE
    if owner is None:
        return USE if principal.kind == "human" and principal.email and principal.is_admin else None
    return USE if person_of(principal) == owner else None


def _in_conversation(db: Session, workspace_id: str, principal: Principal, name: str,
                     cache: Optional[dict] = None) -> bool:
    key = ("conv", name)
    if cache is not None and key in cache:
        return cache[key]
    if name.startswith("dm:"):
        seen = principal.label in name[3:].split(",")
    else:
        channel = db.execute(select(Channel).where(
            Channel.workspace_id == workspace_id, Channel.name == name, Channel.status != "deleted",
        )).scalar_one_or_none()
        seen = channel is not None and access_model.can_view_channel(db, workspace_id, principal, channel)
    if cache is not None:
        cache[key] = seen
    return seen


def tab_access(db: Session, principal: Principal, tab, cache: Optional[dict] = None) -> Optional[str]:
    """``"use"``, ``"watch"`` or None for this caller and tab."""
    own = _owner_access(principal, owner_of(db, tab, cache))
    if own:
        return own
    if principal.kind == "human" and not principal.email:
        return None  # a visitor nobody can name
    workspace_id = str(tab.workspace_id)
    for name in tab.artifact_channels or []:
        if isinstance(name, str) and _in_conversation(db, workspace_id, principal, name, cache):
            return USE if principal.kind == "human" else WATCH
    return None


def context_access(db: Session, principal: Principal, context, cache: Optional[dict] = None) -> Optional[str]:
    """A saved sign-in is its owner's alone."""
    return _owner_access(principal, owner_of(db, context, cache))
