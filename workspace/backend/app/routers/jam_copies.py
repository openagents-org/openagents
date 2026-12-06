"""Jam cloud copies (hosted): the pack hand-over, the copy's status, credits, and the provider's callback.

Owner calls use the jam's owner credential (the private owner link's token, or
the signed-in owner), like the other owner routes. The callback is called by the
provider with a secret made for that one run.
"""
from typing import Optional

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.routers.guest_links import _fail, _ok
from app.services import guest_links as svc
from app.services.jam_cloud import copies, provider

router = APIRouter(prefix="/v1/jam", tags=["share"])


class PackParts(BaseModel):
    knowledge: Optional[str] = Field(default=None, max_length=100_000)
    skills: Optional[dict] = None   # {name: SKILL.md text}; only names the owner selected


def _owned_copy(db, network, token, authorization):
    workspace, channel = svc.owner_room(db, network, token, authorization)
    copy = copies.for_jam(db, workspace.id, channel.name)
    if copy is None:
        raise svc.LinkError(404, "This jam's agent runs on its owner's computer, not as a cloud copy.")
    return copy


@router.get("/copy")
def get_copy(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
             authorization: Optional[str] = Header(None)):
    try:
        return _ok({"copy": copies.describe(db, _owned_copy(db, network, x_workspace_token, authorization)), "available": copies.enabled()})
    except svc.LinkError as e:
        return _fail(e)


@router.put("/copy/pack")
def put_pack(body: PackParts, network: str = Query(...), db: Session = Depends(get_db),
             x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    try:
        copy = _owned_copy(db, network, x_workspace_token, authorization)
        progress = copies.set_parts(db, copy, knowledge=body.knowledge, skills=body.skills)
        db.commit()
        return _ok({"progress": progress, "copy": copies.describe(db, copy)})
    except svc.LinkError as e:
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


@router.post("/copy/pack/seal")
def seal_pack(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
              authorization: Optional[str] = Header(None)):
    """The pack is complete: build it, store it and run the readiness check. Also the owner page's Retry."""
    try:
        copy = _owned_copy(db, network, x_workspace_token, authorization)
        copies.seal(db, copy)
        return _ok({"copy": copies.describe(db, copy)})
    except svc.LinkError as e:
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


@router.get("/credits")
def credits(db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """The signed-in person's credits for cloud copies (free trial + balance)."""
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return _fail(svc.LinkError(401, "Sign in to see your credits."))
    if not copies.enabled():
        return _ok({"available": False})
    try:
        return _ok({"available": True, **copies.credits_for(db, user)})
    except provider.ProviderError as e:
        return _fail(svc.LinkError(503, str(e)))


@router.post("/copy-runs/{run_id}/events")
async def run_events(run_id: str, request: Request, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    token = (authorization or "").removeprefix("Bearer ").strip()
    run = copies.run_for_callback(db, run_id, token)
    if run is None:
        # 404 for unknown and wrong-secret alike; the provider stops retrying a run we don't have.
        return _fail(svc.LinkError(404, "Unknown run"))
    try:
        body = await request.json()
    except ValueError:
        return _fail(svc.LinkError(400, "Invalid body"))
    if not isinstance(body, dict):
        return _fail(svc.LinkError(400, "Invalid body"))
    return _ok(await copies.on_event(db, run, body))
