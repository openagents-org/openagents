"""Views and likes of published jams (hosted).

A view is counted when a visitor's browser opens a published jam's page: once per visitor per
day, and never for the jam's owner. A like is one signed-in person's; they can take it back.
Forks are counted where forking happens (services/jam_public.forked).

Both live in their own tables (`jam_likes`, `jam_view_counts`), read with a guard: a server
without the tables shows zeros and refuses a like, and published jams keep working.
"""
import hashlib
import logging
import time
from typing import Iterable, Optional

from sqlalchemy import func, select, update

from app.models import User
from app.services import guest_links as svc
from app.services.jam_cloud.models import JamLike, JamPublished, JamViewCount, ensure_tables

logger = logging.getLogger(__name__)
VIEW_EVERY_SECONDS = 24 * 3600
_MAX_SEEN = 50_000
# (jam, visitor) pairs counted lately, per process. Enough to stop a reload or a script from
# running the number up; the page itself also asks only once a day per browser.
_seen: dict = {}


def _published(db, token: str):
    """(workspace, channel) of the published jam behind a guest link, or a 404."""
    from app.services import jam_fork
    _link, workspace, channel = svc.live_link(db, token)
    if not jam_fork.is_published(workspace):
        raise svc.LinkError(404, "Only a published jam has views and likes.")
    return workspace, channel


def _user(db, authorization: Optional[str]) -> Optional[User]:
    if not authorization:
        return None
    from app.access import resolve_current_user
    try:
        return resolve_current_user(db, authorization)
    except Exception:
        db.rollback()
        return None


def _is_owner(workspace, user: Optional[User]) -> bool:
    return bool(user is not None and (workspace.creator_email or "").strip().lower() == (user.email or "").strip().lower())


def counts(db, workspace_ids: Iterable[str]) -> dict:
    """{workspace id: {"views", "likes"}} for cards and pages. Zeros where nothing is recorded,
    and for every jam when the tables can't be read."""
    ids = [str(i) for i in workspace_ids]
    out = {i: {"views": 0, "likes": 0} for i in ids}
    if not ids:
        return out
    try:
        with db.begin_nested():
            if not ensure_tables(db):
                return out
            for wid, views in db.execute(select(JamViewCount.workspace_id, JamViewCount.views).where(JamViewCount.workspace_id.in_(ids))).all():
                out[wid]["views"] = int(views or 0)
            for wid, likes in db.execute(select(JamLike.workspace_id, func.count()).where(JamLike.workspace_id.in_(ids))
                                         .group_by(JamLike.workspace_id)).all():
                out[wid]["likes"] = int(likes or 0)
    except Exception:
        logger.exception("jam social: could not read views and likes")
    return out


def _forks(db, workspace) -> int:
    try:
        with db.begin_nested():
            row = db.get(JamPublished, str(workspace.id))
            if row is not None:
                return int(row.forks or 0)
    except Exception:
        logger.exception("jam social: could not read forks of %s", workspace.id)
    from app.services import jam_public
    return len(jam_public._share(workspace).get("forks") or [])


def view(db, workspace, user: Optional[User]) -> dict:
    """What the page shows: {"views", "likes", "forks", "liked"}."""
    wid = str(workspace.id)
    numbers = counts(db, [wid])[wid]
    liked = False
    if user is not None and numbers["likes"]:
        try:
            with db.begin_nested():
                liked = db.get(JamLike, (wid, user.id)) is not None
        except Exception:
            logger.exception("jam social: could not read a like")
    return {**numbers, "forks": _forks(db, workspace), "liked": liked}


def state(db, token: str, authorization: Optional[str] = None) -> dict:
    workspace, _channel = _published(db, token)
    return view(db, workspace, _user(db, authorization))


def _visitor(workspace_id: str, user: Optional[User], address: Optional[str], agent: Optional[str]) -> str:
    who = f"u:{user.id}" if user is not None else f"a:{address or ''}|{(agent or '')[:200]}"
    return hashlib.sha256(f"{workspace_id}|{who}".encode()).hexdigest()[:24]


def _first_today(key: str) -> bool:
    now = time.time()
    if len(_seen) > _MAX_SEEN:
        for k in [k for k, at in _seen.items() if now - at > VIEW_EVERY_SECONDS]:
            _seen.pop(k, None)
        if len(_seen) > _MAX_SEEN:
            _seen.clear()
    if now - _seen.get(key, 0) < VIEW_EVERY_SECONDS:
        return False
    _seen[key] = now
    return True


def count_view(db, token: str, authorization: Optional[str] = None, address: Optional[str] = None, agent: Optional[str] = None) -> dict:
    """A visitor's browser opened the published jam. Counts once per visitor per day; the owner
    looking at their own jam is never counted."""
    workspace, _channel = _published(db, token)
    user = _user(db, authorization)
    wid = str(workspace.id)
    if not _is_owner(workspace, user) and _first_today(_visitor(wid, user, address, agent)):
        try:
            with db.begin_nested():
                if ensure_tables(db):
                    done = db.execute(update(JamViewCount).where(JamViewCount.workspace_id == wid)
                                      .values(views=JamViewCount.views + 1)).rowcount
                    if not done:
                        db.add(JamViewCount(workspace_id=wid, views=1))
                        db.flush()
            db.commit()
        except Exception:   # two first views at once, or no table: the page still opens
            db.rollback()
            logger.info("jam social: a view of %s was not counted", wid)
    return view(db, workspace, user)


def like(db, token: str, authorization: Optional[str], on: bool) -> dict:
    """The signed-in person likes the published jam, or takes the like back."""
    workspace, _channel = _published(db, token)
    user = _user(db, authorization)
    if user is None:
        raise svc.LinkError(401, "Sign in to like this jam.")
    wid = str(workspace.id)
    try:
        if not ensure_tables(db):
            raise svc.LinkError(503, "Likes aren't available on this server.")
        with db.begin_nested():
            row = db.get(JamLike, (wid, user.id))
            if on and row is None:
                db.add(JamLike(workspace_id=wid, user_id=user.id))
                db.flush()
            elif not on and row is not None:
                db.delete(row)
                db.flush()
        db.commit()
    except svc.LinkError:
        raise
    except Exception:
        db.rollback()
        logger.exception("jam social: could not record a like of %s", wid)
        raise svc.LinkError(503, "Likes aren't available right now. Try again shortly.")
    return view(db, workspace, user)
