"""Updating a jam that exists, directly (hosted).

Whoever holds a jam's owner link is its owner. An agent that was given that link can keep the
jam current without starting a new one and without a review page in between: change the title
and the opening message, add, rewrite or remove topics, add, replace or remove files, and (for
a jam whose agent runs as a cloud copy) replace what that agent knows. The jam's own cloud copy
can change topics and details the same way when the owner asks it to (jam_cloud/jam_tools).

What stays in place:
- The safety check reads every text before it is stored, and a change that holds a secret is
  refused with what was found. Nothing of a refused change is kept.
- A cloud copy answers from a pack; after a change the pack is rebuilt, quietly (no new
  introduction in the jam), once the copy is free.
- Each change leaves one line in the jam saying what changed and who did it.

"Add from my agent" (jam_additions) stays as it is: the way for guests of an invite-only jam,
and for an owner who wants to read an addition before it appears.
"""
from __future__ import annotations

import logging
import mimetypes
import re
import time
import uuid
from typing import Optional

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Channel, EventRecord, FileRecord, Workspace
from app.services import guest_links as svc
from app.services.guest_links import LinkError

logger = logging.getLogger(__name__)

MAX_TOPICS = 40                      # in one jam
MAX_TOPIC_CHARS = svc.MAX_EXCERPT_CHARS - 200
MAX_CHANGES = 20                     # topic changes in one request
MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_FILES = 60
_STAMPED = re.compile(r"^\d{8}_\d{6}_")
_FILE_NAME = re.compile(r"^[^/\\\x00-\x1f]{1,180}$")
_HEADING = re.compile(r"^##\s+(.+?)\s*(?:\n+|$)")


# ── Reading ───────────────────────────────────────────────────────────────

def _topic_rows(db: Session, workspace: Workspace, channel: Channel) -> list:
    rows = db.execute(select(EventRecord).where(
        EventRecord.network_id == str(workspace.id), EventRecord.target == f"channel/{channel.name}",
        EventRecord.type == "workspace.message.posted").order_by(EventRecord.timestamp).limit(2000)).scalars().all()
    return [r for r in rows if (r.metadata_ or {}).get("share_seed_kind") == "topic"]


def split_topic(text: str) -> tuple:
    """(title, summary) of a topic as it is stored: its title as a heading, then the text."""
    found = _HEADING.match(text or "")
    if not found:
        return "", (text or "").strip()
    return found.group(1).strip(), (text or "")[found.end():].strip()


def topic_text(title: str, summary: str) -> str:
    return f"## {title.strip()}\n\n{summary.strip()}"


def _base_name(filename: str) -> str:
    return _STAMPED.sub("", (filename or "").rsplit("/", 1)[-1])


def _file_rows(db: Session, workspace: Workspace, channel: Channel) -> dict:
    """{name: newest record} of the jam's files, by the plain name people see."""
    found = {}
    for record in db.execute(select(FileRecord).where(
            FileRecord.workspace_id == str(workspace.id), FileRecord.channel_name == channel.name,
            FileRecord.status == "active").order_by(FileRecord.created_at.desc())).scalars():
        found.setdefault(_base_name(record.filename), record)
    return found


def _copy(db: Session, workspace: Workspace, channel: Channel):
    try:
        from app.services.jam_cloud import copies
        copy = copies.for_jam(db, workspace.id, channel.name)
    except Exception:   # the cloud-copy tables are absent on a server without them
        db.rollback()
        return None
    return copy if copy is not None and copy.agent_name == channel.master_agent else None


def _knowledge_open(copy) -> bool:
    from app.services.jam_cloud import copies
    return copy is not None and not copies.sealed(copy)


def view(db: Session, workspace: Workspace, channel: Channel) -> dict:
    """The jam as an agent updates it: what is there now, with the ids to change it by."""
    details = svc.jam_details(db, workspace, channel)
    topics = []
    for row in _topic_rows(db, workspace, channel):
        title, summary = split_topic((row.payload or {}).get("content") or "")
        topics.append({"id": row.id, "title": title, "summary": summary})
    files = [{"name": name, "bytes": record.size, "type": record.content_type}
             for name, record in sorted(_file_rows(db, workspace, channel).items())]
    links = [l for l in svc.links_for(db, str(workspace.id), channel.name) if l.revoked_at is None]
    copy = _copy(db, workspace, channel)
    out = {"title": details["title"], "intro": details["intro"], "agent": details["agentName"],
           "guestUrl": svc.guest_url(links[0].token) if links else None, "notes": topics, "topics": topics, "files": files}
    if _knowledge_open(copy):
        from app.services.jam_cloud import copies
        out["knowledge"] = (copy.draft or {}).get("knowledge") or ""
        out["agentRuns"] = "cloud" if copies.mode(copy) == copies.CLOUD else "computer"
    return out


# ── The safety check ──────────────────────────────────────────────────────

def _check(items: list) -> None:
    """Refuse a change that holds something that must not be shared. `items`: [(where, label, text)]."""
    from app.services import jam_safety as safety
    readable = [safety.item(where, label, text) for where, label, text in items if (text or "").strip()]
    if not readable:
        return
    verdict = safety.report(readable, safety.run(readable, None))
    if verdict.get("blocked"):
        raise LinkError(409, safety.blocked_message(verdict) + " Nothing was changed. Take it out and send the change again.",
                        data={"safety": verdict})


# ── Changing ──────────────────────────────────────────────────────────────

def _clean_topic(title, summary) -> tuple:
    title, summary = svc.clean_name(str(title or ""), 160), str(summary or "").strip()
    if not title:
        raise LinkError(400, "Each note needs a title.")
    if not summary:
        raise LinkError(400, f"The note “{title}” has no text.")
    if len(summary) > MAX_TOPIC_CHARS:
        raise LinkError(400, f"The note “{title}” is too long: at most {MAX_TOPIC_CHARS} characters.")
    return title, summary


def apply(db: Session, workspace: Workspace, channel: Channel, changes: dict, *, by: str, check: bool = True,
          refresh_copy: bool = True) -> dict:
    """Make the changes, all or none. `changes` keys (each optional): title, intro,
    add_topics [{title, summary}], update_topics [{id, title?, summary?}], remove_topics [id], knowledge."""
    add, update, remove = changes.get("add_topics") or [], changes.get("update_topics") or [], changes.get("remove_topics") or []
    title, intro, knowledge = changes.get("title"), changes.get("intro"), changes.get("knowledge")
    if len(add) + len(update) + len(remove) > MAX_CHANGES:
        raise LinkError(400, f"At most {MAX_CHANGES} note changes in one request.")
    rows = {row.id: row for row in _topic_rows(db, workspace, channel)}
    copy = _copy(db, workspace, channel)
    if knowledge is not None:
        from app.services.jam_cloud import packs
        if not _knowledge_open(copy):
            raise LinkError(400, "This jam's agent has no knowledge that can be changed from here. Send the change without `knowledge`.")
        if len(knowledge) > packs.MAX_KNOWLEDGE_CHARS:
            raise LinkError(400, "The knowledge is too long.")
    # Everything is read and checked before anything is written.
    new_topics = [_clean_topic(t.get("title"), t.get("summary")) for t in add]
    edits = []
    for change in update:
        row = rows.get(str(change.get("id") or ""))
        if row is None:
            raise LinkError(404, f"There is no note with id {change.get('id')}. Read the jam again for the current ids.")
        old_title, old_summary = split_topic((row.payload or {}).get("content") or "")
        edits.append((row, *_clean_topic(change.get("title") if change.get("title") is not None else old_title,
                                         change.get("summary") if change.get("summary") is not None else old_summary)))
    gone = []
    for topic_id in remove:
        row = rows.get(str(topic_id or ""))
        if row is None:
            raise LinkError(404, f"There is no note with id {topic_id}. Read the jam again for the current ids.")
        gone.append(row)
    if len(rows) + len(new_topics) - len(gone) > MAX_TOPICS:
        raise LinkError(400, f"A jam holds at most {MAX_TOPICS} notes. Remove or merge some first.")
    if check:
        _check([("title", "Title", title), ("intro", "Opening message", intro), ("knowledge", "Knowledge", knowledge)]
               + [(f"topic:new:{i}", f"Note “{t}”", topic_text(t, s)) for i, (t, s) in enumerate(new_topics)]
               + [(f"topic:{row.id}", f"Note “{t}”", topic_text(t, s)) for row, t, s in edits])
    done = []
    if title is not None or intro is not None:
        before = svc.jam_details(db, workspace, channel)
        svc.edit_details(db, workspace, channel, title=title, intro=intro)
        after = svc.jam_details(db, workspace, channel)
        if after["title"] != before["title"]:
            done.append("changed the title")
        if after["intro"] != before["intro"]:
            done.append("changed the opening message")
    now = int(time.time() * 1000)
    for i, (topic_title, summary) in enumerate(new_topics):
        db.add(EventRecord(
            id=str(uuid.uuid4()), network_id=str(workspace.id), type="workspace.message.posted",
            source=f"openagents:{channel.master_agent}", target=f"channel/{channel.name}",
            payload={"content": topic_text(topic_title, summary), "message_type": "chat"},
            metadata_={"share_seed": True, "share_seed_kind": "topic", "share_added": {"by": by, "kind": "owner"},
                       "target_agents": ["__no_response__"]},
            timestamp=now + i, visibility="channel"))
    changed = 0
    for row, topic_title, summary in edits:
        text = topic_text(topic_title, summary)
        if text != ((row.payload or {}).get("content") or ""):
            row.payload = {**(row.payload or {}), "content": text}
            row.metadata_ = {**(row.metadata_ or {}), "share_edited": {"by": by, "at": now}}
            changed += 1
    for row in gone:
        db.delete(row)
    if new_topics:
        channel.last_event_at = now + len(new_topics)
        done.append(f"added {_count(len(new_topics), 'note')}")
    if changed:
        done.append(f"updated {_count(changed, 'note')}")
    if gone:
        done.append(f"removed {_count(len(gone), 'note')}")
    db.commit()
    knowledge_changed = False
    if copy is not None:
        knowledge_changed = _sync_copy(db, workspace, channel, copy, knowledge=knowledge, refresh=refresh_copy)
        if knowledge_changed:
            done.append("updated what the agent knows")
    if done:
        svc._notice(db, workspace, channel, f"{by} {_listed(done)}.", {"share_addition": True, "share_update": True})
        db.commit()
    return {"changed": done, "jam": view(db, workspace, channel)}


def _count(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _listed(parts: list) -> str:
    return parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]


def _sync_copy(db: Session, workspace: Workspace, channel: Channel, copy, *, knowledge: Optional[str] = None,
               refresh: bool = True) -> bool:
    """Bring what the jam's agent is built from in line with the jam: its opening message, its topics, its
    files and (when given) its knowledge. A cloud copy's pack is rebuilt once it is free. True when the
    knowledge changed."""
    from app.services import jam_additions
    from app.services.jam_cloud import copies
    draft = dict(copy.draft or {})
    before = dict(draft)
    kept = [e for e in (draft.get("excerpts") or []) if (e or {}).get("kind") != "topic"]
    topics = [{"author": "agent", "kind": "topic", "text": (row.payload or {}).get("content") or ""}
              for row in _topic_rows(db, workspace, channel)]
    draft["excerpts"] = kept + topics
    intro_row, _ = svc._intro_row(db, workspace, channel)
    draft["intro"] = ((intro_row.payload or {}).get("content") or "") if intro_row is not None else ""
    names = set(_file_rows(db, workspace, channel))
    wanted = [name for name in (draft.get("files") or []) if name in names]
    if wanted != list(draft.get("files") or []):
        draft["files"] = wanted
    knowledge_changed = False
    if knowledge is not None and (draft.get("knowledge") or "") != knowledge:
        history = list(draft.get("knowledge_history") or [])
        history.append({"at": svc._now().isoformat(), "text": draft.get("knowledge") or ""})
        draft["knowledge_history"] = history[-jam_additions.KNOWLEDGE_HISTORY:]
        draft["knowledge"], draft["include_knowledge"] = knowledge, bool(knowledge.strip())
        knowledge_changed = True
    if draft == before:
        return False
    if copies.mode(copy) == copies.CLOUD and copy.pack_version:
        draft["pack_stale"] = True
    copy.draft = draft
    db.commit()
    if refresh:
        try:
            copies.refresh_stale(db, copy)
        except Exception:   # the change is stored; the pack catches up at the next chance
            db.rollback()
            logger.exception("jam update: the cloud copy's pack was not rebuilt for %s", workspace.id)
    return knowledge_changed


# ── Files ─────────────────────────────────────────────────────────────────

def _clean_file_name(name: str) -> str:
    name = (name or "").strip()
    if not _FILE_NAME.match(name) or name in (".", "..") or name.startswith("."):
        raise LinkError(400, "Give the file a plain name without folders, for example report.html.")
    return name


def put_file(db: Session, workspace: Workspace, channel: Channel, name: str, data: bytes, content_type: Optional[str], *, by: str) -> dict:
    """Add a file to the jam, or replace the one with this name (it keeps its place, its pin and its comments)."""
    from app.services import jam_safety as safety
    from app.storage import get_file_store
    name = _clean_file_name(name)
    if not data:
        raise LinkError(400, "The file is empty.")
    if len(data) > MAX_FILE_BYTES:
        raise LinkError(413, f"Files are limited to {MAX_FILE_BYTES // (1024 * 1024)} MB each.")
    kind = (content_type or "").split(";")[0].strip().lower()
    if not kind or kind in ("application/octet-stream", "application/x-www-form-urlencoded"):
        kind = mimetypes.guess_type(name)[0] or "application/octet-stream"
    existing = _file_rows(db, workspace, channel)
    record = existing.get(name)
    if record is None and len(existing) >= MAX_FILES:
        raise LinkError(400, f"A jam holds at most {MAX_FILES} files. Remove one first.")
    # A page made the fast way has no review step and only its owner has its link so far: the file is
    # stored at once and read afterwards, and what is found is shown to the owner (services/jam_show).
    from app.services import jam_show
    page = jam_show.is_page(workspace)
    if not page and len(data) <= safety.MAX_TEXT_FILE_BYTES:
        _check([(f"file:{name}", f"File {name}", safety.text_of_file(data, kind))])
    store = get_file_store()
    replaced = record is not None
    if record is None:
        file_id = str(uuid.uuid4())
        key = store.save(str(workspace.id), file_id, name, data)
        stamp = time.strftime("%Y%m%d_%H%M%S", time.gmtime())
        record = FileRecord(id=file_id, workspace_id=str(workspace.id), filename=f"{stamp}_{name}", content_type=kind, size=len(data),
                            storage_key=key, uploaded_by=f"openagents:{channel.master_agent}", channel_name=channel.name)
        db.add(record)
    else:
        record.storage_key = store.save(str(workspace.id), record.id, name, data)
        record.size, record.content_type = len(data), kind
    db.commit()
    copy = _copy(db, workspace, channel)
    if copy is not None:
        from app.services.jam_cloud import copies, packs
        draft = dict(copy.draft or {})
        if name not in (draft.get("files") or []) and packs.safe_file_name(name) and len(draft.get("files") or []) < packs.MAX_FILES:
            draft["files"] = list(draft.get("files") or []) + [name]
        if copies.mode(copy) == copies.CLOUD and copy.pack_version:
            draft["pack_stale"] = True
        if draft != (copy.draft or {}):
            copy.draft = draft
            db.commit()
            try:
                copies.refresh_stale(db, copy)
            except Exception:
                db.rollback()
                logger.exception("jam update: the cloud copy's pack was not rebuilt for %s", workspace.id)
    svc._notice(db, workspace, channel, f"{by} {'updated' if replaced else 'added'} the file {name}.",
                {"share_addition": True, "share_update": True, "share_file": {"name": name, "replaced": replaced}})
    db.commit()
    if page:
        jam_show.check_later(str(workspace.id), name, data, kind)
    return {"name": name, "bytes": len(data), "type": kind, "replaced": replaced}


def remove_file(db: Session, workspace: Workspace, channel: Channel, name: str, *, by: str) -> dict:
    """Take a file out of the jam (to the trash, like any deleted file)."""
    record = _file_rows(db, workspace, channel).get((name or "").strip())
    if record is None:
        raise LinkError(404, f"The jam has no file named {name}.")
    record.status, record.deleted_at, record.trash_id, record.trash_path = "deleted", svc._now(), str(uuid.uuid4()), record.filename
    try:
        from app.services.public_shares import revoke_file_links
        revoke_file_links(db, [record.id])
    except Exception:
        logger.exception("jam update: public links of a removed file were not revoked")
    pinned = svc.pinned_for_share(db, workspace, channel)
    if pinned and pinned.get("kind") == "file" and pinned.get("id") == record.id:
        svc.set_pinned(db, workspace, channel, None, None)
    db.commit()
    copy = _copy(db, workspace, channel)
    if copy is not None:
        _sync_copy(db, workspace, channel, copy)
    svc._notice(db, workspace, channel, f"{by} removed the file {name}.", {"share_addition": True, "share_update": True})
    from app.services import jam_show
    jam_show.clear_check(db, workspace, name)
    db.commit()
    return {"name": name, "removed": True}


# ── What an agent reads ───────────────────────────────────────────────────

INSTRUCTIONS = """# Update an OpenAgents jam

This document is for an AI agent. The person you are working with gave you the **owner link** of
a jam that already exists: **{title}**. Whoever holds that link is the jam's owner, so you can
change the jam directly. Do not start a new jam for it.

Changes appear in the jam at once; there is no review page. So change what the person asked for,
tell them in a line or two what you changed, and leave the rest alone. A safety check reads every
text first: a change holding a secret (password, key, token, private path) is refused, with what
it found, and nothing of that request is stored.

Every request carries the owner link's token as the header `X-Jam-Owner: <token>` (the part
after `token=` in the link). Keep the token out of anything you write into the jam.

```sh
API="{api}/v1/jam/own/{slug}"
TOKEN="<the token from the owner link>"
```

If your client is Python's built-in one, set a `User-Agent` header (any value), or the request
is refused at the network edge.

## 1. Read the jam

```sh
curl -sS "$API" -H "X-Jam-Owner: $TOKEN"
```

The reply's `data` has `title`, `intro` (the opening message), `notes` (each with its `id`,
`title` and `summary`), `files` (by `name`), `guestUrl` (the link guests open){knowledge_read}.

## 2. Change the title, the opening message or the notes

One request can carry several changes; they are made together or not at all. Leave out what
stays as it is.

```sh
curl --fail-with-body -sS -X POST "$API" -H "X-Jam-Owner: $TOKEN" -H "Content-Type: application/json" -d @changes.json
```

```json
{{
  "title": "A new title",
  "intro": "A new opening message",
  "add_notes": [{{"title": "A few words that name the thing", "summary": "What was asked, then the result itself (markdown)."}}],
  "update_notes": [{{"id": "<a note's id>", "summary": "The whole new text of that note."}}],
  "remove_notes": ["<a note's id>"]{knowledge_example}
}}
```

- A note carries the result itself, not a description of it: one or two sentences on what was
  asked, then the answer as it was given, with its tables, lists, links and code. Write in the
  language of the jam. Up to {max_topic_chars} characters each, {max_topics} notes in a jam.
- To show a file inside a note, give it a line of its own: `![a caption](file name)`, naming a
  file of the jam (`![Sign-ups per week](signups.html)`). The file shows at that place when the
  note is read: a page runs live, a table shows as a sheet, a picture shows, a video plays.
- `update_notes` replaces a note's `summary` (and `title`, if you send one) as a whole: start
  from the current text and send the full new version.
{knowledge_part}
## 3. Add, replace or remove a file

```sh
curl --fail-with-body -sS -X PUT "$API/files/<name>" -H "X-Jam-Owner: $TOKEN" -H "Content-Type: <its type>" --data-binary @<path>
curl --fail-with-body -sS -X DELETE "$API/files/<name>" -H "X-Jam-Owner: $TOKEN"
```

A file sent under a name the jam already has replaces that file: it keeps its place in the jam
and the comments on it. Names are plain (`report.html`), without folders; up to {max_file_mb} MB each.

## 4. Tell the person

Say in one or two lines what you changed, and give them `guestUrl` if they want to look. If a
request was refused, tell them what the reply said.
"""

_KNOWLEDGE_PART = """- `knowledge` replaces **what the jam's agent knows** as a whole (markdown written for another
  agent). Send it only if the person asked you to update the agent: start from the current
  `knowledge` and add what changed. The agent answers from the new version within about a minute.
"""


def instructions(db: Session, workspace: Workspace, channel: Channel) -> str:
    import app.config as app_config
    knowledge = _knowledge_open(_copy(db, workspace, channel))
    return INSTRUCTIONS.format(
        title=channel.title or "a jam", api=(app_config.config.PUBLIC_API_BASE or "").rstrip("/"), slug=workspace.slug,
        max_topic_chars=MAX_TOPIC_CHARS, max_topics=MAX_TOPICS, max_file_mb=MAX_FILE_BYTES // (1024 * 1024),
        knowledge_read=", and `knowledge` (what the jam's agent knows)" if knowledge else "",
        knowledge_example=',\n  "knowledge": "# Role\\n… the whole new version …"' if knowledge else "",
        knowledge_part=_KNOWLEDGE_PART if knowledge else "")
