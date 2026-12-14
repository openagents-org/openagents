"""Published jams as public pages (hosted): the address of one, a person's, and the feed."""
from typing import Optional

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database import get_db
from app.routers.guest_links import _fail, _ok
from app.services import guest_links as svc
from app.services import jam_analytics
from app.services import jam_public as public

router = APIRouter(prefix="/v1/jam/public", tags=["share"], dependencies=[Depends(jam_analytics.remember)])


def _run(db, work, cache: Optional[Response] = None):
    try:
        out = _ok(work())
        if cache is not None:
            cache.headers["Cache-Control"] = "public, max-age=30"
        return out
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


@router.get("/explore")
def explore(response: Response, limit: int = Query(30, ge=1, le=60), offset: int = Query(0, ge=0), db: Session = Depends(get_db)):
    """The feed: every published jam, the team's picks first, then the most forked."""
    return _run(db, lambda: public.listing(db, None, limit, offset), response)


@router.get("/by/{key}")
def by_person(key: str, response: Response, limit: int = Query(30, ge=1, le=60), offset: int = Query(0, ge=0), db: Session = Depends(get_db)):
    """One person's published jams, for their profile. `key` is a handle or `~<public id>`."""
    return _run(db, lambda: public.listing(db, key, limit, offset), response)


@router.get("/at/{key}/{name}")
def at_address(key: str, name: str, db: Session = Depends(get_db)):
    """The published jam at /<key>/<name>: its guest link and what its preview shows."""
    return _run(db, lambda: public.resolve(db, key, name))


@router.get("/avatar/{key}")
def avatar(key: str, db: Session = Depends(get_db)):
    """The picture a person uploaded to their profile, as an image (for cards)."""
    found = public.avatar(db, key)
    if found is None:
        return Response(status_code=404, headers={"Cache-Control": "public, max-age=300"})
    return Response(content=found[1], media_type=found[0], headers={"Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff"})


# ── Cover image (services/jam_cover) ───────────────────────────────────────
class Cover(BaseModel):
    image: str = Field(max_length=12_000_000)   # a data URL; the service checks the picture's own size


@router.get("/cover/{token}")
def cover(token: str, db: Session = Depends(get_db)):
    """The jam's cover image (for its link preview and its cards)."""
    from app.services import jam_cover
    found = jam_cover.read(db, token)
    if found is None:
        return Response(status_code=404, headers={"Cache-Control": "public, max-age=60"})
    # The address carries the cover's version, so one address always means one picture.
    return Response(content=found, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff"})


@router.put("/cover")
def set_cover(body: Cover, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
              authorization: Optional[str] = Header(None)):
    """The owner sets or replaces the jam's cover image, before or after publishing."""
    def work():
        from app.services import jam_cover, jam_fork
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        jam_cover.set_cover(db, workspace, body.image)
        return jam_fork.owner_view(db, workspace, channel)
    return _run(db, work)


@router.delete("/cover")
def remove_cover(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
                 authorization: Optional[str] = Header(None)):
    """The owner removes the cover: the jam goes back to the card drawn for it."""
    def work():
        from app.services import jam_cover, jam_fork
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        jam_cover.clear_cover(db, workspace)
        return jam_fork.owner_view(db, workspace, channel)
    return _run(db, work)


# ── Views and likes (services/jam_social) ──────────────────────────────────
class Like(BaseModel):
    on: bool


def _address(request: Request) -> str:
    forwarded = (request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    return forwarded or (request.client.host if request.client else "")


@router.get("/social/{token}")
def social(token: str, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """A published jam's views, likes and forks, and whether the signed-in person liked it."""
    from app.services import jam_social
    return _run(db, lambda: jam_social.state(db, token, authorization))


@router.post("/social/{token}/view")
def count_view(token: str, request: Request, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """A visitor's browser opened the published jam: counted once per visitor per day."""
    from app.services import jam_social
    return _run(db, lambda: jam_social.count_view(db, token, authorization, _address(request), request.headers.get("user-agent")))


@router.put("/social/{token}/like")
def set_like(token: str, body: Like, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """The signed-in person likes the published jam, or takes the like back."""
    from app.services import jam_social
    def work():
        result = jam_social.like(db, token, authorization, body.on)
        jam_analytics.liked(db, jam_social._published(db, token)[0], authorization, body.on)
        return result
    return _run(db, work)


class Name(BaseModel):
    name: str = Field(max_length=80)


@router.put("/name")
def set_name(body: Name, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
             authorization: Optional[str] = Header(None)):
    """The owner picks the last part of the jam's public address."""
    def work():
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        public.rename(db, workspace, body.name)
        from app.services import jam_fork
        return jam_fork.owner_view(db, workspace, channel)
    return _run(db, work)


class Feature(BaseModel):
    workspace_id: str = Field(max_length=64)
    on: bool


@router.post("/feature")
def feature(body: Feature, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """The team (JAM_TEAM_EMAILS) puts a published jam first in the feed, or takes it back out."""
    from app.services import jam_fork
    if not jam_fork.is_team(svc.viewer_email(db, authorization)):
        return _fail(svc.LinkError(404, "Not found"))
    return _run(db, lambda: {"jam": public.feature(db, body.workspace_id, body.on)})
