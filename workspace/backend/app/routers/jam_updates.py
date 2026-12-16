"""Updating a jam with its owner link (hosted): what an agent calls to keep a jam current.

The credential is the owner link's token (`X-Jam-Owner`, or `?token=` as in the link itself), or
the signed-in account the jam belongs to. See services/jam_updates.
"""
import asyncio
from typing import Annotated, Optional

from fastapi import APIRouter, Depends, Header, Query, Request
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.orm import Session

from app.database import get_db
from app.routers.guest_links import _fail, _ok
from app.services import guest_links as svc
from app.services import jam_updates

router = APIRouter(prefix="/v1/jam/own", tags=["share"])

_Id = Annotated[str, Field(max_length=64)]


class NewTopic(BaseModel):
    title: str = Field(max_length=400)
    summary: str = Field(max_length=svc.MAX_EXCERPT_CHARS)


class TopicChange(BaseModel):
    id: _Id
    title: Optional[str] = Field(default=None, max_length=400)
    summary: Optional[str] = Field(default=None, max_length=svc.MAX_EXCERPT_CHARS)


class Changes(BaseModel):
    title: Optional[str] = Field(default=None, max_length=400)
    intro: Optional[str] = Field(default=None, max_length=svc.MAX_EXCERPT_CHARS)
    add_topics: list[NewTopic] = Field(default_factory=list, max_length=jam_updates.MAX_CHANGES)
    update_topics: list[TopicChange] = Field(default_factory=list, max_length=jam_updates.MAX_CHANGES)
    remove_topics: list[_Id] = Field(default_factory=list, max_length=jam_updates.MAX_CHANGES)
    knowledge: Optional[str] = Field(default=None, max_length=100_000)

    @model_validator(mode="before")
    @classmethod
    def _notes(cls, data):
        """Notes were called topics: `add_notes`, `update_notes` and `remove_notes` are the names now, the older ones still work."""
        if isinstance(data, dict):
            data = dict(data)
            for word in ("add", "update", "remove"):
                if f"{word}_notes" in data:
                    data[f"{word}_topics"] = list(data.get(f"{word}_topics") or []) + list(data.pop(f"{word}_notes") or [])
        return data


def _owner(db, slug: str, header: Optional[str], query: Optional[str], authorization: Optional[str]):
    workspace, channel = svc.owner_room(db, slug, (header or query or "").strip() or None, authorization)
    return workspace, channel


def _by(db, workspace, channel) -> str:
    name = svc.owner_name_for(db, workspace, channel)
    return f"{name}'s agent" if svc.owner_named(name) else "The owner's agent"


@router.get("/{slug}")
def read_jam(slug: str, db: Session = Depends(get_db), x_jam_owner: Optional[str] = Header(None),
             token: Optional[str] = Query(None), authorization: Optional[str] = Header(None)):
    """The jam as it is now: title, opening message, topics (with ids), files."""
    try:
        workspace, channel = _owner(db, slug, x_jam_owner, token, authorization)
        return _ok(jam_updates.view(db, workspace, channel))
    except svc.LinkError as e:
        return _fail(e)


@router.get("/{slug}/link")
def read_owner_link(slug: str, db: Session = Depends(get_db), x_jam_owner: Optional[str] = Header(None),
                    token: Optional[str] = Query(None), authorization: Optional[str] = Header(None)):
    """The owner link, for its owner (the owner page shows it in "Update with my agent"; an owner who
    opened the page from their account has no token in the browser)."""
    try:
        workspace, channel = _owner(db, slug, x_jam_owner, token, authorization)
        return _ok({"ownerUrl": svc.owner_url(workspace, channel.name), "title": channel.title or ""})
    except svc.LinkError as e:
        return _fail(e)


@router.get("/{slug}/instructions")
def read_instructions(slug: str, db: Session = Depends(get_db), x_jam_owner: Optional[str] = Header(None),
                      token: Optional[str] = Query(None), authorization: Optional[str] = Header(None)):
    """How an agent that holds the owner link updates this jam (markdown)."""
    try:
        workspace, channel = _owner(db, slug, x_jam_owner, token, authorization)
        return PlainTextResponse(jam_updates.instructions(db, workspace, channel), media_type="text/markdown; charset=utf-8",
                                 headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex"})
    except svc.LinkError as e:
        return PlainTextResponse(e.message + "\n", status_code=e.status, headers={"Cache-Control": "no-store"})


@router.post("/{slug}")
def update_jam(slug: str, body: Changes, db: Session = Depends(get_db), x_jam_owner: Optional[str] = Header(None),
               token: Optional[str] = Query(None), authorization: Optional[str] = Header(None)):
    """Change the title, the opening message, the topics or what the agent knows: together, or not at all."""
    try:
        workspace, channel = _owner(db, slug, x_jam_owner, token, authorization)
        changes = body.model_dump(exclude_unset=True)
        if not any(v is not None and v != [] for v in changes.values()):
            raise svc.LinkError(400, "Send at least one change: title, intro, add_notes, update_notes, remove_notes or knowledge.")
        from app.services import jam_show
        if jam_show.is_page(workspace) and changes.get("knowledge") is not None and not jam_updates._knowledge_open(jam_updates._copy(db, workspace, channel)):
            changes.pop("knowledge")   # this server runs no cloud agents: there is nothing to keep it for
            if not any(v is not None and v != [] for v in changes.values()):
                return _ok({"changed": [], "jam": jam_updates.view(db, workspace, channel)})
        result = jam_updates.apply(db, workspace, channel, changes, by=_by(db, workspace, channel))
        if (changes.get("add_topics") or changes.get("knowledge")) and jam_show.start_agent(db, workspace, channel):
            result = {**result, "jam": jam_updates.view(db, workspace, channel)}
        return _ok(result)
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


@router.put("/{slug}/files/{name}")
async def put_jam_file(slug: str, name: str, request: Request, db: Session = Depends(get_db), x_jam_owner: Optional[str] = Header(None),
                       token: Optional[str] = Query(None), authorization: Optional[str] = Header(None)):
    """Add a file to the jam, or replace the one with this name (raw body)."""
    if int(request.headers.get("content-length") or 0) > jam_updates.MAX_FILE_BYTES:
        return _fail(svc.LinkError(413, f"Files are limited to {jam_updates.MAX_FILE_BYTES // (1024 * 1024)} MB each."))
    data = await request.body()

    def store():
        workspace, channel = _owner(db, slug, x_jam_owner, token, authorization)
        return jam_updates.put_file(db, workspace, channel, name, data, request.headers.get("content-type"), by=_by(db, workspace, channel))
    try:
        return _ok(await asyncio.to_thread(store))
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


@router.delete("/{slug}/files/{name}")
def delete_jam_file(slug: str, name: str, db: Session = Depends(get_db), x_jam_owner: Optional[str] = Header(None),
                    token: Optional[str] = Query(None), authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = _owner(db, slug, x_jam_owner, token, authorization)
        return _ok(jam_updates.remove_file(db, workspace, channel, name, by=_by(db, workspace, channel)))
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
