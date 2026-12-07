"""Files and skills handed to a private jam draft before the person approves it.

The agent uploads each file it listed, and the skills it offered, to the draft. Only the person
with the setup link can open them: the setup page previews them, and Create jam has nothing left
to wait for. What they untick is never added to the jam. Everything here is deleted when the jam
is created and when a draft runs out (an hour) without one.

Bytes live in the jam bucket under `drafts/<draft key hash>/`; the draft's JSON keeps the list
(`_uploads`) and the skills' text (`_skills`). Without a bucket nothing is accepted and the agent
uploads after Create jam, as before.
"""
import hashlib
import logging
from typing import Optional

from sqlalchemy import select

from app.models import JamSetupDraft
from app.services.jam_cloud import packs, storage

logger = logging.getLogger(__name__)

UPLOADS, SKILLS = "_uploads", "_skills"      # keys in the draft JSON; never part of what is published
PRIVATE = (UPLOADS, SKILLS, "_added")
MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_TOTAL_BYTES = 100 * 1024 * 1024
MAX_SKILL_FILES = 40                          # files in one skill's folder, SKILL.md included
MAX_SKILL_FOLDER_CHARS = 300_000


class DraftFileError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


def available() -> bool:
    return storage.configured()


def _prefix(key_hash: str) -> str:
    return f"drafts/{key_hash}/"


def _key(key_hash: str, name: str) -> str:
    # The name is the person's file name; the object is named by its hash.
    return _prefix(key_hash) + hashlib.sha256(name.encode("utf-8")).hexdigest()


def uploads(draft: dict) -> dict:
    """{file name: {"bytes", "contentType"}} for what has arrived."""
    return dict((draft or {}).get(UPLOADS) or {})


def skills(draft: dict) -> dict:
    """{skill name: {relative path: text}} for the skills that have arrived."""
    return dict((draft or {}).get(SKILLS) or {})


def put_file(db, row: JamSetupDraft, name: str, data: bytes, content_type: Optional[str]) -> dict:
    """Store one listed file's bytes on the draft (the row is locked by the caller)."""
    if not available():
        raise DraftFileError(503, "This server keeps files on the computer until the jam is created. Upload them after Create jam.")
    if row.published_workspace:
        raise DraftFileError(409, "The jam is already created. Add files to the jam itself.")
    if name not in (row.draft.get("files") or []):
        raise DraftFileError(400, "Only files listed in the draft can be uploaded.")
    if not data:
        raise DraftFileError(400, "That file is empty.")
    if len(data) > MAX_FILE_BYTES:
        raise DraftFileError(413, f"Files are limited to {MAX_FILE_BYTES // (1024 * 1024)} MB each.")
    have = uploads(row.draft)
    total = sum(v.get("bytes", 0) for k, v in have.items() if k != name) + len(data)
    if total > MAX_TOTAL_BYTES:
        raise DraftFileError(413, f"A draft holds at most {MAX_TOTAL_BYTES // (1024 * 1024)} MB of files.")
    kind = (content_type or "application/octet-stream").split(";")[0].strip()[:120] or "application/octet-stream"
    storage.bucket().put(_key(row.key_hash, name), data, kind)
    have[name] = {"bytes": len(data), "contentType": kind}
    row.draft = {**row.draft, UPLOADS: have}
    db.commit()
    return have[name]


def read_file(row: JamSetupDraft, name: str) -> tuple:
    """(bytes, content type) of an uploaded file, or DraftFileError(404)."""
    entry = uploads(row.draft).get(name)
    if entry is None or not available():
        raise DraftFileError(404, "That file hasn't been uploaded to this draft.")
    return storage.bucket().open(_key(row.key_hash, name)).read(), entry.get("contentType") or "application/octet-stream"


def clean_skill_folder(files) -> dict:
    """{relative path: text} of one skill's folder, validated. `SKILL.md` is required."""
    if not isinstance(files, dict) or not isinstance(files.get("SKILL.md"), str) or not files["SKILL.md"].strip():
        raise DraftFileError(400, "Send the skill's files as an object of relative path → text, with SKILL.md.")
    if len(files) > MAX_SKILL_FILES:
        raise DraftFileError(400, f"A skill carries at most {MAX_SKILL_FILES} files.")
    out, size = {}, 0
    for path, text in files.items():
        if not isinstance(path, str) or not isinstance(text, str) or not packs.safe_skill_path(path):
            raise DraftFileError(400, "Skill files are text files named by a relative path inside the skill's folder.")
        size += len(text)
        out[path] = text
    if len(out["SKILL.md"]) > packs.MAX_SKILL_CHARS or size > MAX_SKILL_FOLDER_CHARS:
        raise DraftFileError(400, "That skill is too long.")
    return out


def put_skill(db, row: JamSetupDraft, name: str, files) -> dict:
    """Store one offered skill's folder (text files) on the draft (the row is locked by the caller)."""
    if row.published_workspace:
        raise DraftFileError(409, "The jam is already created. Hand the skill to the copy itself.")
    if name not in (row.draft.get("skills") or []):
        raise DraftFileError(400, "Only skills listed in the draft can be uploaded.")
    folder = clean_skill_folder(files)
    have = skills(row.draft)
    have[name] = folder
    if sum(len(text) for one in have.values() for text in one.values()) > packs.MAX_DRAFT_CHARS:
        raise DraftFileError(400, "The skills together are too long.")
    row.draft = {**row.draft, SKILLS: have}
    db.commit()
    return {"name": name, "files": sorted(folder)}


def purge(key_hash: str) -> None:
    """Delete a draft's uploaded bytes. Never raises: a leftover is removed by the next sweep."""
    if not available():
        return
    try:
        storage.bucket().delete_prefix(_prefix(key_hash))
    except Exception:
        logger.exception("jam drafts: could not delete the files of a draft")


def purge_expired(db) -> int:
    """Drafts that ran out: the row and everything uploaded to it go. Returns how many."""
    from app.services import guest_links as svc
    rows = db.execute(select(JamSetupDraft).where(JamSetupDraft.expires_at <= svc._now())).scalars().all()
    for row in rows:
        if uploads(row.draft):
            purge(row.key_hash)
        db.delete(row)
    if rows:
        db.commit()
    return len(rows)


def purge_expired_blocking() -> int:
    from app.database import SessionLocal
    db = SessionLocal()
    try:
        return purge_expired(db)
    except Exception:
        db.rollback()
        logger.exception("jam drafts: sweep failed")
        return 0
    finally:
        db.close()
