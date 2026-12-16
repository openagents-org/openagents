"""Show: the fast way to a page (hosted). One request makes the page and returns its link; the
agent then adds files with the owner link (routers/jam_updates). See services/jam_show."""
import re
from typing import Optional

from fastapi import APIRouter, Depends, Header, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.models import Workspace
from app.routers.guest_links import _fail, _ok
from app.services import guest_links as svc
from app.services import jam_analytics, jam_show

router = APIRouter(prefix="/v1/jam/show", tags=["share"], dependencies=[Depends(jam_analytics.remember)])


class Show(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    agent_name: Optional[str] = Field(default=None, max_length=120)  # the role, shown as @name once an agent is on the page
    agent_type: Optional[str] = Field(default=None, max_length=40)
    intro: Optional[str] = Field(default=None, max_length=400)


def role_name(name: Optional[str]) -> Optional[str]:
    """The agent's role as a name the page accepts. Agents send "Claude Code" or "chart builder!":
    a refused name costs them a failed request and a retry, so it is tidied here instead."""
    tidy = re.sub(r"[^A-Za-z0-9_-]+", "-", (name or "").strip()).strip("-_")[:48].rstrip("-_")
    return tidy or None


@router.post("")
def show(body: Show, request: Request, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    owner = resolve_current_user(db, authorization) if authorization else None
    if authorization and owner is None:
        return _fail(svc.LinkError(401, "Your sign-in expired. Sign in again, or send the request without an account."))
    from app.services import workspace_limits
    if owner is None and workspace_limits.anonymous_limit_reached(workspace_limits.client_ip(request)):
        return _fail(svc.LinkError(429, "Too many pages were made from this network in the last hour. Try again later, or sign in."))
    try:
        result = jam_show.create(db, title=body.title, agent_name=role_name(body.agent_name), agent_type=body.agent_type, intro=body.intro, owner=owner)
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
    import app.config as app_config
    api = app_config.config.PUBLIC_API_BASE.rstrip("/")
    jam_analytics.created(db, db.get(Workspace, result["workspaceId"]), authorization, hosting="page")
    own = f"{api}/v1/jam/own/{result['slug']}"
    page = {
        "pageUrl": result["ownerUrl"],        # for the person only: full control of the page
        "slug": result["slug"],
        "ownerToken": result["token"],        # send as X-Jam-Owner
        "filesUrl": own + "/files/<filename>",   # PUT a file's bytes here to add it or replace it
        "updateUrl": own,                     # POST notes, title, intro (see …/instructions)
        "notesSteps": f"{api}/jam/notes.md",  # how to add the session's notes: the step after the link
    }
    # The same fields beside `data`: scripts written from memory read them at the top level.
    from fastapi.encoders import jsonable_encoder
    from fastapi.responses import JSONResponse
    from app.response import success_response
    from app.routers.guest_links import _PRIVATE
    return JSONResponse({**jsonable_encoder(success_response(page)), **page}, headers=_PRIVATE)
