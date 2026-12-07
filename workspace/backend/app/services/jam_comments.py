"""Comments on a jam's artifacts (hosted).

A comment belongs to an artifact and stays there for everyone in the jam: who wrote it, what
it says, and optionally the part of the artifact it is about. Its author can edit or delete
it; the owner can delete anyone's. Sending comments to the agent is a separate step: anyone
who may ask the agent posts a normal request that quotes them, and the comments are marked as
sent so nobody sends them twice. Reading needs only the link; writing needs the owner or a
signed-in guest.
"""
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import select

from app.services.jam_cloud.models import JamComment, ensure_tables

MAX_BODY, MAX_QUOTE, MAX_NAME, MAX_PER_ARTIFACT = 4000, 600, 240, 300


class CommentError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


class Author:
    """Who is acting: the jam's owner, or a guest (by id)."""
    def __init__(self, *, owner: bool, guest_id: Optional[str] = None, name: str = ""):
        self.owner, self.guest_id, self.name = owner, guest_id, name or ("Owner" if owner else "Guest")

    def wrote(self, row: JamComment) -> bool:
        return row.author_kind == "owner" if self.owner else (row.author_kind == "guest" and row.guest_id == self.guest_id)


def _now():
    return datetime.now(timezone.utc)


def _ready(db) -> None:
    if not ensure_tables(db):
        raise CommentError(404, "Comments aren't available on this server.")


def serialize(row: JamComment, viewer: Optional[Author] = None) -> dict:
    return {
        "id": row.id, "artifact": row.artifact, "body": row.body, "quote": row.quote,
        "author": {"kind": row.author_kind, "guestId": row.guest_id, "name": row.author_name},
        "mine": bool(viewer and viewer.wrote(row)),
        "canDelete": bool(viewer and (viewer.owner or viewer.wrote(row))),
        "resolved": row.resolved_at is not None, "resolvedBy": row.resolved_by,
        "sentTo": row.sent_to, "sentBy": row.sent_by,
        "createdAt": row.created_at.isoformat() if row.created_at else None,
        "edited": bool(row.updated_at and row.created_at and (row.updated_at - row.created_at).total_seconds() > 2
                       and not row.resolved_at and not row.sent_at),
    }


def _rows(db, workspace, channel, artifact: Optional[str] = None):
    query = select(JamComment).where(JamComment.workspace_id == str(workspace.id), JamComment.channel_name == channel.name)
    if artifact:
        query = query.where(JamComment.artifact == artifact)
    return db.execute(query.order_by(JamComment.created_at, JamComment.id)).scalars().all()


def listing(db, workspace, channel, viewer: Optional[Author], artifact: Optional[str] = None) -> dict:
    try:
        _ready(db)
    except CommentError:
        return {"comments": [], "counts": {}, "available": False}
    try:
        rows = _rows(db, workspace, channel)
    except Exception:   # the table isn't there (it is created by hand on the hosted database): read as "no comments"
        db.rollback()
        return {"comments": [], "counts": {}, "available": False}
    counts = {}
    for row in rows:
        if row.resolved_at is None:
            counts[row.artifact] = counts.get(row.artifact, 0) + 1
    shown = [r for r in rows if not artifact or r.artifact == artifact]
    return {"comments": [serialize(r, viewer) for r in shown], "counts": counts, "available": True}


def _text(value, limit: int, what: str, required: bool = True) -> Optional[str]:
    text = (value or "").replace("\x00", "").strip()
    if not text:
        if required:
            raise CommentError(400, f"Write {what}.")
        return None
    if len(text) > limit:
        raise CommentError(400, f"That is over {limit} characters.")
    return text


def add(db, workspace, channel, author: Author, artifact: str, body: str, quote: Optional[str] = None) -> dict:
    _ready(db)
    artifact = _text(artifact, MAX_NAME, "which artifact this is about")
    if len(_rows(db, workspace, channel, artifact)) >= MAX_PER_ARTIFACT:
        raise CommentError(429, "This artifact has reached its number of comments.")
    row = JamComment(workspace_id=str(workspace.id), channel_name=channel.name, artifact=artifact,
                     author_kind="owner" if author.owner else "guest", guest_id=None if author.owner else author.guest_id,
                     author_name=author.name[:80], body=_text(body, MAX_BODY, "a comment"), quote=_text(quote, MAX_QUOTE, "", required=False))
    db.add(row)
    db.commit()
    return serialize(row, author)


def _own(db, workspace, channel, comment_id: str) -> JamComment:
    _ready(db)
    row = db.get(JamComment, comment_id)
    if row is None or row.workspace_id != str(workspace.id) or row.channel_name != channel.name:
        raise CommentError(404, "That comment isn't here any more.")
    return row


def edit(db, workspace, channel, author: Author, comment_id: str, body: str) -> dict:
    row = _own(db, workspace, channel, comment_id)
    if not author.wrote(row):
        raise CommentError(403, "Only the person who wrote a comment can edit it.")
    row.body = _text(body, MAX_BODY, "a comment")
    db.commit()
    return serialize(row, author)


def delete(db, workspace, channel, author: Author, comment_id: str) -> dict:
    row = _own(db, workspace, channel, comment_id)
    if not (author.owner or author.wrote(row)):
        raise CommentError(403, "Only the person who wrote a comment, or the jam's owner, can delete it.")
    db.delete(row)
    db.commit()
    return {"id": comment_id, "deleted": True}


def resolve(db, workspace, channel, author: Author, comment_id: str, resolved: bool) -> dict:
    row = _own(db, workspace, channel, comment_id)
    row.resolved_at, row.resolved_by = (_now(), author.name[:80]) if resolved else (None, None)
    db.commit()
    return serialize(row, author)


def mark_sent(db, workspace, channel, author: Author, ids: list, agent: str) -> dict:
    """The sender posted a request that quotes these comments: record it on each."""
    _ready(db)
    agent = _text(agent, 80, "which agent")
    out = []
    for comment_id in list(dict.fromkeys(ids))[:50]:
        row = _own(db, workspace, channel, str(comment_id))
        row.sent_to, row.sent_by, row.sent_at = agent, author.name[:80], _now()
        out.append(row)
    db.commit()
    return {"comments": [serialize(r, author) for r in out]}
