"""Comments on a jam's artifacts (hosted): the guest link's routes and the owner page's."""
from typing import Optional

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database import get_db
from app.routers.guest_links import _fail, _ok
from app.services import guest_links as svc
from app.services import jam_analytics
from app.services import jam_comments as comments

router = APIRouter(prefix="/v1/guest-links", tags=["share"], dependencies=[Depends(jam_analytics.remember)])


class NewComment(BaseModel):
    artifact: str = Field(max_length=comments.MAX_NAME)
    body: str = Field(max_length=comments.MAX_BODY)
    quote: Optional[str] = Field(default=None, max_length=comments.MAX_QUOTE)


class EditComment(BaseModel):
    body: Optional[str] = Field(default=None, max_length=comments.MAX_BODY)
    resolved: Optional[bool] = None


class SentComments(BaseModel):
    ids: list[str] = Field(max_length=50)
    agent: str = Field(max_length=80)


def _guest(db, token, session, authorization, *, required=True):
    """(workspace, channel, author) for a guest link. Writing needs a signed-in guest who may post."""
    link, workspace, channel = svc.live_link(db, token, authorization)
    try:
        guest = svc.posting_guest(db, link, session, authorization)
    except svc.LinkError:
        if not required:
            return workspace, channel, None
        # Signed in but not a guest of this jam yet: commenting makes them one, like posting does.
        email = svc.viewer_email(db, authorization)
        if not email or not link.can_post:
            raise svc.LinkError(401, "Sign up or sign in to comment in this jam.")
        guest = svc.guest_for_user(db, link, email, svc.account_name(db, authorization), create=True)
        if guest.revoked_at is not None:
            raise svc.LinkError(403, "The owner removed you from this conversation. You can still read it.")
        db.commit()
    if required and not link.can_post:
        raise svc.LinkError(403, "This link is read-only")
    return workspace, channel, comments.Author(owner=False, guest_id=guest.id, name=guest.display_name)


def _owner(db, network, token, authorization):
    workspace, channel = svc.owner_room(db, network, token, authorization)
    return workspace, channel, comments.Author(owner=True, name=svc.owner_name_for(db, workspace, channel))


def _run(db, work):
    try:
        return _ok(work())
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
    except comments.CommentError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


def _change(db, place, comment_id, body: EditComment):
    workspace, channel, author = place
    out = None
    if body.body is not None:
        out = comments.edit(db, workspace, channel, author, comment_id, body.body)
    if body.resolved is not None:
        out = comments.resolve(db, workspace, channel, author, comment_id, body.resolved)
    if out is None:
        raise comments.CommentError(400, "Nothing to change.")
    return out


# ── Guest link ─────────────────────────────────────────────────────────────

@router.get("/public/{token}/comments")
def guest_comments(token: str, artifact: Optional[str] = Query(None), db: Session = Depends(get_db),
                   x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """Everyone who can open the jam reads its comments."""
    def work():
        workspace, channel, author = _guest(db, token, x_guest_session, authorization, required=False)
        return comments.listing(db, workspace, channel, author, artifact)
    return _run(db, work)


@router.post("/public/{token}/comments")
def guest_add_comment(token: str, body: NewComment, db: Session = Depends(get_db),
                      x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: comments.add(db, *_guest(db, token, x_guest_session, authorization), body.artifact, body.body, body.quote))


@router.patch("/public/{token}/comments/{comment_id}")
def guest_change_comment(token: str, comment_id: str, body: EditComment, db: Session = Depends(get_db),
                         x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: _change(db, _guest(db, token, x_guest_session, authorization), comment_id, body))


@router.delete("/public/{token}/comments/{comment_id}")
def guest_delete_comment(token: str, comment_id: str, db: Session = Depends(get_db),
                         x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: comments.delete(db, *_guest(db, token, x_guest_session, authorization), comment_id))


@router.post("/public/{token}/comments/sent")
def guest_sent_comments(token: str, body: SentComments, db: Session = Depends(get_db),
                        x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: comments.mark_sent(db, *_guest(db, token, x_guest_session, authorization), body.ids, body.agent))


# ── Owner page ─────────────────────────────────────────────────────────────

@router.get("/jam/comments")
def owner_comments(network: str, artifact: Optional[str] = Query(None), db: Session = Depends(get_db),
                   x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    def work():
        workspace, channel, author = _owner(db, network, x_workspace_token, authorization)
        return comments.listing(db, workspace, channel, author, artifact)
    return _run(db, work)


@router.post("/jam/comments")
def owner_add_comment(network: str, body: NewComment, db: Session = Depends(get_db),
                      x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: comments.add(db, *_owner(db, network, x_workspace_token, authorization), body.artifact, body.body, body.quote))


@router.patch("/jam/comments/{comment_id}")
def owner_change_comment(network: str, comment_id: str, body: EditComment, db: Session = Depends(get_db),
                         x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: _change(db, _owner(db, network, x_workspace_token, authorization), comment_id, body))


@router.delete("/jam/comments/{comment_id}")
def owner_delete_comment(network: str, comment_id: str, db: Session = Depends(get_db),
                         x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: comments.delete(db, *_owner(db, network, x_workspace_token, authorization), comment_id))


@router.post("/jam/comments/sent")
def owner_sent_comments(network: str, body: SentComments, db: Session = Depends(get_db),
                        x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return _run(db, lambda: comments.mark_sent(db, *_owner(db, network, x_workspace_token, authorization), body.ids, body.agent))


# ── Forking and reporting a jam from its guest link (services/jam_fork) ────

class ReportBody(BaseModel):
    reason: str = Field(max_length=1000)


@router.post("/public/{token}/fork-jam")
def fork_jam(token: str, request: Request, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """A guest makes a jam of their own from this one, with a sealed copy of its agent. Without an
    account it is an unclaimed jam whose agent answers the free questions."""
    from app.access import resolve_current_user
    from app.services import jam_fork, workspace_limits
    from app.services.jam_cloud import copies as cloud

    def work():
        user = resolve_current_user(db, authorization) if authorization else None
        if authorization and user is None:
            raise svc.LinkError(401, "Your sign-in expired. Sign in again.")
        if user is None and jam_fork.guest_forks_on() and workspace_limits.anonymous_limit_reached(workspace_limits.client_ip(request)):
            raise svc.LinkError(429, "Too many copies were made from this network in the last hour. Sign up or sign in to ask.")
        try:
            result = jam_fork.fork(db, token, user, authorization)
            from app.services import jam_analytics
            jam_analytics.forked(db, svc.live_link(db, token, authorization)[1], authorization, kind="agent")
            return result
        except cloud.CopyError as e:
            raise svc.LinkError(e.status, e.message)
    return _run(db, work)


@router.get("/public/{token}/card")
def jam_card(token: str, avatar: bool = False, db: Session = Depends(get_db)):
    """Title, agent and owner of a published jam, for its link preview. 404 for any other jam."""
    from app.services import jam_fork
    return _run(db, lambda: jam_fork.card(db, token, avatar))


@router.post("/public/{token}/report")
def report_jam(token: str, body: ReportBody, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """Flag a published jam for the OpenAgents team."""
    from app.services import jam_fork
    return _run(db, lambda: jam_fork.report(db, token, body.reason, svc.viewer_email(db, authorization), authorization))


@router.post("/public/{token}/add-code")
def guest_add_code(token: str, db: Session = Depends(get_db), x_guest_session: Optional[str] = Header(None),
                   authorization: Optional[str] = Header(None)):
    """An invited guest's sentence for their own agent: "Add to my jam with <address>" (services/jam_additions)."""
    from app.services import jam_additions
    return _run(db, lambda: jam_additions.mint_for_guest(db, token, x_guest_session, authorization))
