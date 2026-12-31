# -*- coding: utf-8 -*-
"""
Personal settings — a signed-in person's own settings in a workspace, the
same on every device they use (web, desktop app, phone).

GET    /v1/personal-settings/{key}?network=   {value, updated_at} (value null when unset)
PUT    /v1/personal-settings/{key}            {network, value}
GET    /v1/personal-settings?network=         {items: {key: value}}, the study.* documents
DELETE /v1/personal-settings/{key}?network=   a study.* document

Only known keys are accepted:
  thread_projects   {projects: [{id, name, color}], assignments: {thread: project_id}}
  muted_threads     {threads: [thread name, ...]}   (see services/thread_mute)
  apps              {installed: [app id, ...]}, the App Center apps they added
  study.*           what the student apps keep, one document per course, deck,
                    quiz or pending request; the client owns their shape

A bare workspace token or an agent has no person to keep settings for: reads
come back empty and writes are refused.
"""

import json
import re
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Body, Depends, Header, Path, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import PersonalSetting
from app.response import ResponseCode, json_response, success_response
from app.routers.network import _resolve_workspace, _verify_workspace_access
from app.services import thread_mute
from app.services.read_state import person_email

# Synchronous SQLAlchemy sessions: keep handlers as `def` (threadpool).
router = APIRouter(prefix="/v1", tags=["Personal settings"])

KEYS = {"thread_projects", thread_mute.KEY, "apps"}
STUDY_PREFIX = "study."
_STUDY_KEY = re.compile(r"study\.(selection|(course|deck|quiz|job)\.[A-Za-z0-9-]{1,64})")
MAX_BYTES = 256 * 1024
MAX_STUDY_DOCUMENTS = 500


def _known(key: str) -> bool:
    return key in KEYS or bool(_STUDY_KEY.fullmatch(key))


def _authorize(db, network, x_workspace_token, authorization):
    workspace = _resolve_workspace(db, network)
    if not workspace:
        return None, None, json_response(ResponseCode.NOT_FOUND, "Network not found")
    if not _verify_workspace_access(workspace, x_workspace_token, authorization):
        return None, None, json_response(ResponseCode.UNAUTHORIZED, "Invalid credentials")
    from app.services.visibility import resolve_viewer
    viewer = resolve_viewer(db, workspace, x_workspace_token, authorization)
    return workspace, (person_email(viewer) if viewer.kind == "human" else None), None


def _valid_thread_projects(value: Any) -> bool:
    if not isinstance(value, dict) or not isinstance(value.get("projects"), list) or not isinstance(value.get("assignments", {}), dict):
        return False
    for p in value["projects"]:
        if not (isinstance(p, dict) and isinstance(p.get("id"), str) and isinstance(p.get("name"), str)
                and isinstance(p.get("color"), int) and not isinstance(p.get("color"), bool)):
            return False
    return all(isinstance(k, str) and isinstance(v, str) for k, v in value.get("assignments", {}).items())


def _valid_apps(value: Any) -> bool:
    return (isinstance(value, dict) and set(value) == {"installed"} and isinstance(value["installed"], list)
            and len(value["installed"]) <= 100
            and all(isinstance(a, str) and 0 < len(a) <= 64 for a in value["installed"]))


def _study_rows(workspace_id: str, email: str):
    return (PersonalSetting.workspace_id == workspace_id, PersonalSetting.user_email == email,
            PersonalSetting.key.startswith(STUDY_PREFIX, autoescape=True))


def _serialize(row: Optional[PersonalSetting]) -> dict:
    return {"value": row.value if row else None,
            "updated_at": row.updated_at.isoformat() if row and row.updated_at else None}


@router.get("/personal-settings")
def list_study_documents(
    network: str = Query(...),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    workspace, email, error = _authorize(db, network, x_workspace_token, authorization)
    if error is not None:
        return error
    rows = db.scalars(select(PersonalSetting).where(*_study_rows(str(workspace.id), email))) if email else ()
    return success_response({"items": {row.key: row.value for row in rows}, "persisted": bool(email)})


@router.get("/personal-settings/{key}")
def get_personal_setting(
    key: str = Path(...),
    network: str = Query(...),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    if not _known(key):
        return json_response(ResponseCode.NOT_FOUND, "Unknown setting")
    workspace, email, error = _authorize(db, network, x_workspace_token, authorization)
    if error is not None:
        return error
    row = db.get(PersonalSetting, (str(workspace.id), email, key)) if email else None
    return success_response({**_serialize(row), "persisted": bool(email)})


@router.put("/personal-settings/{key}")
def put_personal_setting(
    key: str = Path(...),
    network: str = Body(...),
    value: Any = Body(...),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    if not _known(key):
        return json_response(ResponseCode.NOT_FOUND, "Unknown setting")
    workspace, email, error = _authorize(db, network, x_workspace_token, authorization)
    if error is not None:
        return error
    if not email:
        return json_response(ResponseCode.FORBIDDEN, "Sign in to save personal settings")
    if len(json.dumps(value)) > MAX_BYTES:
        return json_response(ResponseCode.BAD_REQUEST, "Setting is too large")
    if key == "thread_projects" and not _valid_thread_projects(value):
        return json_response(ResponseCode.BAD_REQUEST, "Invalid thread projects")
    if key == thread_mute.KEY and not thread_mute.valid(value):
        return json_response(ResponseCode.BAD_REQUEST, "Invalid muted threads")
    if key == "apps" and not _valid_apps(value):
        return json_response(ResponseCode.BAD_REQUEST, "Invalid apps")
    if key.startswith(STUDY_PREFIX) and not isinstance(value, dict):
        return json_response(ResponseCode.BAD_REQUEST, "Invalid study document")
    row = db.get(PersonalSetting, (str(workspace.id), email, key))
    if row is None:
        if key.startswith(STUDY_PREFIX) and db.scalar(
                select(func.count()).select_from(PersonalSetting).where(*_study_rows(str(workspace.id), email))) >= MAX_STUDY_DOCUMENTS:
            return json_response(ResponseCode.BAD_REQUEST, "Too many study documents")
        row = PersonalSetting(workspace_id=str(workspace.id), user_email=email, key=key, value=value)
        db.add(row)
    else:
        row.value = value
        row.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(row)
    return success_response({**_serialize(row), "persisted": True})


@router.delete("/personal-settings/{key}")
def delete_study_document(
    key: str = Path(...),
    network: str = Query(...),
    db: Session = Depends(get_db),
    x_workspace_token: Optional[str] = Header(None),
    authorization: Optional[str] = Header(None),
):
    if not _STUDY_KEY.fullmatch(key):
        return json_response(ResponseCode.NOT_FOUND, "Unknown study document")
    workspace, email, error = _authorize(db, network, x_workspace_token, authorization)
    if error is not None:
        return error
    row = db.get(PersonalSetting, (str(workspace.id), email, key)) if email else None
    if row is not None:
        db.delete(row)
        db.commit()
    return success_response({"key": key, "deleted": row is not None})
