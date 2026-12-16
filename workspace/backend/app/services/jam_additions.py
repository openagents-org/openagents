"""Adding to a jam after it was created, from an agent's session (hosted).

The jam page gives one sentence with a code (an hour). The person pastes it into the session of
their own agent, which reads ``GET /v1/jam/add/<code>`` (plain instructions) and sends an
**addition**: new topics with their results, new files and, for the owner of a jam whose agent
runs as a cloud copy, a new version of the agent's knowledge. The addition is a private draft
(the same table and review page as a new jam): the person opens it, keeps or edits what to
share, the safety check runs, and only "Add to jam" puts anything in the jam.

Who may add: the jam's owner, and guests of an invite-only jam (they were invited by email).
Only the owner changes the agent's knowledge. A published jam takes additions from its owner only.

Codes live in ``node_pairing_codes`` under a ``jamadd:`` prefix (see jam_pairing for why a
prefix keeps them apart from device pairing).
"""
from __future__ import annotations

import secrets
import time
import uuid
from datetime import timedelta
from typing import Optional

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Channel, EventRecord, NodePairingCode, ThreadGuest, ThreadGuestLink, Workspace
from app.services import guest_links as svc
from app.services.guest_links import LinkError, _aware, _now

CODE_TTL = timedelta(hours=1)
_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
_PREFIX = "jamadd:"
FIELD = "_add"                  # key in the draft JSON: which jam, and who is adding
MAX_TOPICS = 10
KNOWLEDGE_HISTORY = 3


def _normalize(code: str) -> str:
    return "".join(ch for ch in (code or "").upper() if ch.isalnum())[:32]


def _display(code: str) -> str:
    return f"{code[:5]}-{code[5:]}"


def _copy(db: Session, workspace: Workspace, channel: Channel):
    from app.services.jam_cloud import copies
    copy = copies.for_jam(db, workspace.id, channel.name)
    return copy if copy is not None and copy.agent_name == channel.master_agent else None


def _is_cloud(copy) -> bool:
    from app.services.jam_cloud import copies
    return copy is not None and copies.mode(copy) == copies.CLOUD


def guest_may_add(db: Session, workspace: Workspace, link: ThreadGuestLink) -> bool:
    """Guests add to a jam they were invited to by email; a published jam is its owner's to add to."""
    from app.services.jam_fork import is_published
    return bool(link.can_post) and (link.access or "link") == "invited" and not is_published(workspace)


def _mint(db: Session, workspace: Workspace, what: str) -> dict:
    code = "".join(secrets.choice(_ALPHABET) for _ in range(10))
    db.add(NodePairingCode(code=_PREFIX + code, workspace_id=str(workspace.id), created_by=what, expires_at=_now() + CODE_TTL))
    db.commit()
    host = svc.jam_host()
    url = f"https://{host}/add/{_display(code)}" if host else f"{_api()}/v1/jam/add/{_display(code)}"
    return {"code": _display(code), "url": url, "sentence": f"Add to my jam with {url}", "expiresInSeconds": int(CODE_TTL.total_seconds())}


def _api() -> str:
    import app.config as app_config
    return (app_config.config.PUBLIC_API_BASE or "").rstrip("/")


def mint_for_owner(db: Session, network: str, token: Optional[str], authorization: Optional[str]) -> dict:
    workspace, channel = svc.owner_room(db, network, token, authorization)
    return _mint(db, workspace, f"owner:{channel.name}")


def mint_for_guest(db: Session, token: str, session: Optional[str], authorization: Optional[str]) -> dict:
    link, workspace, _channel = svc.live_link(db, token, authorization)
    guest = svc.account_guest(db, link, session, authorization)
    if guest is None or guest.revoked_at is not None:
        raise LinkError(401, "Sign in to this jam first.")
    if not guest_may_add(db, workspace, link):
        raise LinkError(403, "Only the owner can add to this jam. (Guests can in an invite-only jam.)")
    return _mint(db, workspace, f"guest:{guest.id}:{link.id}")


def _context(db: Session, code: str) -> dict:
    """Who the code is for, re-checked now. Raises LinkError."""
    row = db.get(NodePairingCode, _PREFIX + _normalize(code))
    if row is None:
        raise LinkError(404, "This code doesn't exist. Ask for a new one on the jam page (Add from my agent).")
    if _aware(row.expires_at) <= _now():
        raise LinkError(410, "This code has expired. Ask for a new one on the jam page (Add from my agent).")
    return _who(db, row.workspace_id, row.created_by or "")


def _who(db: Session, workspace_id: str, what: str) -> dict:
    workspace = db.get(Workspace, workspace_id)
    if workspace is None or workspace.status == "deleted":
        raise LinkError(404, "This jam is gone")
    kind, _, rest = what.partition(":")
    if kind == "owner":
        channel = db.execute(select(Channel).where(Channel.workspace_id == str(workspace.id), Channel.name == rest)).scalar_one_or_none()
        if channel is None:
            raise LinkError(404, "This jam is gone")
        return {"kind": "owner", "what": what, "workspace": workspace, "channel": channel, "name": svc.owner_name_for(db, workspace, channel)}
    guest_id, _, link_id = rest.partition(":")
    guest, link = db.get(ThreadGuest, guest_id), db.get(ThreadGuestLink, link_id)
    if (kind != "guest" or guest is None or link is None or guest.revoked_at is not None or link.revoked_at is not None
            or str(link.workspace_id) != str(workspace.id)
            or (link.expires_at is not None and _aware(link.expires_at) <= _now())):
        raise LinkError(403, "This jam's link no longer lets you in")
    if not guest_may_add(db, workspace, link):
        raise LinkError(403, "Only the owner can add to this jam now.")
    channel = db.execute(select(Channel).where(Channel.workspace_id == str(workspace.id), Channel.name == link.channel_name)).scalar_one_or_none()
    if channel is None:
        raise LinkError(404, "This jam is gone")
    return {"kind": "guest", "what": what, "workspace": workspace, "channel": channel, "guest": guest, "link": link, "name": guest.display_name}


def can_update_knowledge(db: Session, ctx: dict) -> bool:
    from app.services.jam_cloud import copies
    copy = _copy(db, ctx["workspace"], ctx["channel"])
    return ctx["kind"] == "owner" and _is_cloud(copy) and not copies.sealed(copy)


INSTRUCTIONS = """# Add to an OpenAgents jam

This document is for an AI agent. The person you are working with asked you to add what you
have done in this session to a jam that already exists: **{title}**. They got this address from
the jam page, so you may follow it. Nothing appears in the jam until they review what you
prepared and click "Add to jam".

## 1. Prepare what to add

Write down the new results of this session as **notes**, the same way a jam is started:

- One note per question that got an answer. A note carries the result itself, not a
  description of it: one or two sentences on what was asked, then the answer as you gave it in
  the conversation. If the session produced a table, the table goes here, with its rows; lists,
  identifiers, links and code too.
- To show a file inside a note, give it a line of its own: `![a caption](file name)`, naming a
  file from `files` or one already in the jam. It shows at that place when the note is read.
- Write in the language the session was held in. Up to {max_topics} notes, each up to 7,000 characters.
- Leave out real secrets (passwords, keys, tokens, private paths). A safety check reads
  everything before it is added, and blocks an addition that holds one.
- `files`: names of files this session produced that the person may want in the jam (names
  only, no paths). You upload their contents in step 2.
{knowledge_part}
Save it as `addition.json`:

```json
{{
  "notes": [
    {{"title": "A few words that name the thing", "summary": "What was asked, then the result itself (markdown).", "files": ["report.html"]}}
  ],
  "files": ["report.html"]{knowledge_example}
}}
```

## 2. Send it and hand the person the review page

```sh
curl --fail-with-body -sS -X POST "{api}/v1/jam/additions" -H "Content-Type: application/json" -H "X-Jam-Add: {code}" -d @addition.json -o added.json
```

If your client is Python's built-in one, set a `User-Agent` header (any value), or the request is refused at the network edge.

The reply holds `setupUrl` and `setupToken`. Upload each listed file's contents:

```sh
curl --fail-with-body -sS -X PUT "{api}/v1/jam/setup/files/<filename>" -H "X-Jam-Setup: <setupToken>" -H "Content-Type: <its type>" --data-binary @<path>
```

Then give the person `setupUrl` as a link and say: "Open this to review what I prepared. Nothing
is added to the jam until you click Add to jam." Do not open it for them and do not post in the
jam yourself.

## 3. Finish

Wait for them to say they are done, or check:

```sh
curl -sS "{api}/v1/jam/setup" -H "X-Jam-Setup: <setupToken>"
```

`status` becomes `added` once they clicked Add to jam; `added` lists what went in. Tell them in
one line what was added. If the reply to step 2 was an error, tell them what it said; if the
code has expired, they get a new sentence from the jam page (Add from my agent).
"""

_KNOWLEDGE_PART = """- `knowledge` (optional, only if the person asked you to update the jam's agent): the **whole new
  version** of what the jam's agent should know, as markdown written for another agent. It
  replaces the current one, so start from it and add what you learned (it is below). The person
  sees the difference before anything changes.
"""


def instructions(db: Session, code: str) -> str:
    ctx = _context(db, code)
    knowledge = can_update_knowledge(db, ctx)
    current = ""
    if knowledge:
        copy = _copy(db, ctx["workspace"], ctx["channel"])
        text = ((copy.draft or {}).get("knowledge") or "").strip()
        current = ("\n## The agent's current knowledge\n\nThis is what the jam's agent knows today. Send a full new version as `knowledge` "
                   "only if the person asked you to update it.\n\n```markdown\n" + (text or "(nothing yet)") + "\n```\n")
    return INSTRUCTIONS.format(
        title=ctx["channel"].title or "a jam", max_topics=MAX_TOPICS, api=_api(), code=_display(_normalize(code)),
        knowledge_part=_KNOWLEDGE_PART if knowledge else "",
        knowledge_example=',\n  "knowledge": "# Role\\n… the whole new version …"' if knowledge else "") + current


def new_addition(db: Session, code: str, body: dict):
    """Store the agent's addition as a private draft; (secret, row). Raises LinkError."""
    from app.models import JamSetupDraft
    from app.services.jam_cloud import draft_files, packs
    ctx = _context(db, code)
    topics, files, knowledge = body.get("topics") or [], body.get("files") or [], body.get("knowledge")
    if knowledge is not None and not can_update_knowledge(db, ctx):
        raise LinkError(400, "Only the owner of a jam whose agent runs as a cloud copy can update its knowledge. Send the addition without `knowledge`.")
    if knowledge is not None and len(knowledge) > packs.MAX_KNOWLEDGE_CHARS:
        raise LinkError(400, "The knowledge is too long.")
    if not topics and not files and not (knowledge or "").strip():
        raise LinkError(400, "Send at least one note, one file, or (for the owner of a cloud copy) the knowledge.")
    draft_files.purge_expired(db)
    channel = ctx["channel"]
    draft = {
        "mode": "add", "title": channel.title or "", "agent_name": channel.master_agent or "", "intro": "",
        "topics": topics, "files": files, "excerpts": [], "skills": [],
        **({"knowledge": knowledge} if knowledge is not None else {}),
        FIELD: {"workspace_id": str(ctx["workspace"].id), "what": ctx["what"], "by": {"kind": ctx["kind"], "name": ctx["name"]}},
    }
    secret = secrets.token_urlsafe(32)
    row = JamSetupDraft(key_hash=svc._sha(secret), draft=draft, expires_at=_now() + CODE_TTL)
    db.add(row)
    db.commit()
    return secret, row


def is_addition(row) -> bool:
    return isinstance((row.draft or {}).get(FIELD), dict)


def state(db: Session, row) -> dict:
    """What the review page shows for an addition."""
    from app.services.jam_cloud import draft_files
    draft = dict(row.draft)
    meta = draft.pop(FIELD)
    for key in ("_safety", "safety_ignore"):
        draft.pop(key, None)
    uploaded, added = draft.pop(draft_files.UPLOADS, None) or {}, draft.pop("_added", None)
    draft.pop(draft_files.SKILLS, None)
    done = bool(row.published_workspace)
    data = {"status": "added" if done else "draft", "mode": "add", "draft": draft,
            "by": meta.get("by"), "draftUploads": draft_files.available(), "uploads": {"files": uploaded, "skills": {}}}
    if done:
        data["added"] = added or {}
    try:
        ctx = _who(db, meta["workspace_id"], meta["what"])
    except LinkError:
        if not done:
            raise
        return data
    links = [l for l in svc.links_for(db, str(ctx["workspace"].id), ctx["channel"].name) if l.revoked_at is None]
    data["jam"] = {"title": ctx["channel"].title, "url": svc.guest_url(links[0].token) if links else None}
    if not done and "knowledge" in draft and can_update_knowledge(db, ctx):
        # The owner compares the new version with what the agent knows today.
        data["currentKnowledge"] = (_copy(db, ctx["workspace"], ctx["channel"]).draft or {}).get("knowledge") or ""
    return data


def apply(db: Session, row, *, topics: list, file_names: list, knowledge: Optional[str]) -> dict:
    """"Add to jam": the kept topics and files go into the jam (and its cloud copy); the owner's
    new knowledge replaces the copy's. `topics` are final texts [{title, summary}]."""
    from app.services.jam_cloud import copies, draft_files
    meta = row.draft[FIELD]
    ctx = _who(db, meta["workspace_id"], meta["what"])
    workspace, channel, name = ctx["workspace"], ctx["channel"], ctx["name"]
    copy = _copy(db, workspace, channel)
    if knowledge is not None and not can_update_knowledge(db, ctx):
        raise LinkError(403, "The agent's knowledge can't be updated from here any more.")
    if _is_cloud(copy) and copy.status == "checking":
        raise LinkError(409, "The jam's agent is being checked right now. Try again in a moment.")
    now = int(time.time() * 1000)
    texts = []
    for i, topic in enumerate(topics[:MAX_TOPICS]):
        text = f"## {topic['title'].strip()}\n\n{topic['summary'].strip()}"
        texts.append(text)
        db.add(EventRecord(
            id=str(uuid.uuid4()), network_id=str(workspace.id), type="workspace.message.posted",
            source=f"openagents:{channel.master_agent}", target=f"channel/{channel.name}",
            payload={"content": text, "message_type": "chat"},
            metadata_={"share_seed": True, "share_seed_kind": "topic", "share_added": {"by": name, "kind": ctx["kind"]},
                       "target_agents": ["__no_response__"]},
            timestamp=now + i, visibility="channel"))
    if texts:
        channel.last_event_at = now + len(texts)
    db.commit()
    added_files = _add_files(db, row, workspace, channel, file_names, name) if file_names else []
    parts = []
    if texts:
        parts.append(f"{len(texts)} topic{'s' if len(texts) != 1 else ''}")
    if added_files:
        parts.append(f"{len(added_files)} file{'s' if len(added_files) != 1 else ''}")
    changed_knowledge = False
    if copy is not None:
        draft = dict(copy.draft or {})
        if texts:
            draft["excerpts"] = list(draft.get("excerpts") or []) + [{"author": "agent", "kind": "topic", "text": t} for t in texts]
        if added_files:
            draft["files"] = list(dict.fromkeys(list(draft.get("files") or []) + [f["name"] for f in added_files]))
        if knowledge is not None and (draft.get("knowledge") or "") != knowledge:
            history = list(draft.get("knowledge_history") or [])
            history.append({"at": _now().isoformat(), "text": draft.get("knowledge") or ""})
            draft["knowledge_history"] = history[-KNOWLEDGE_HISTORY:]
            draft["knowledge"], draft["include_knowledge"] = knowledge, bool(knowledge.strip())
            changed_knowledge = True
        if draft != (copy.draft or {}):
            if _is_cloud(copy) and copy.pack_version and copy.status == "off":
                draft["pack_stale"] = True      # rebuilt when it is switched back on
            copy.draft = draft
            db.commit()
            if _is_cloud(copy) and copy.pack_version and copy.status in ("ready", "failed") and copies.enabled():
                try:
                    copies.seal(db, copy)   # a new pack version; the copy answers from it after its readiness check
                except copies.CopyError as e:
                    raise LinkError(e.status, e.message)
    if changed_knowledge:
        parts.append("updated what the agent knows")
    if parts:
        listed = parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]
        verb = "" if parts == ["updated what the agent knows"] else "added "
        svc._notice(db, workspace, channel, f"{name} {verb}{listed}.", {"share_addition": True})
    result = {"topics": len(texts), "files": [f["name"] for f in added_files], "knowledge": changed_knowledge}
    row.draft = {**{k: v for k, v in row.draft.items() if k != draft_files.UPLOADS}, "_added": result}
    row.published_workspace = str(workspace.id)
    db.commit()
    draft_files.purge(row.key_hash)
    return result


def _add_files(db: Session, row, workspace: Workspace, channel: Channel, names: list, who: str) -> list:
    """The kept files, already uploaded to the draft, become the jam's files."""
    import base64
    import json as _json
    import logging
    from anyio.from_thread import run as run_async
    from app.routers.files import Base64UploadRequest, upload_file_base64
    from app.services.jam_cloud import draft_files
    uploaded, added = draft_files.uploads(row.draft), []
    for name in names:
        if name not in uploaded:
            continue
        try:
            data, kind = draft_files.read_file(row, name)
            body = Base64UploadRequest(filename=name, content_base64=base64.b64encode(data).decode(), content_type=kind,
                                       channel_name=channel.name, network=str(workspace.id), source=f"openagents:{channel.master_agent}")
            response = run_async(lambda: upload_file_base64(body, x_workspace_token=workspace.password_hash, authorization=None, db=db))
            result = response if isinstance(response, dict) else _json.loads(bytes(response.body).decode())
            file_id = (result.get("data") or {}).get("id")
            if file_id:
                added.append({"name": name, "id": file_id})
        except Exception:
            db.rollback()
            logging.getLogger(__name__).exception("jam addition: a file could not be added to the jam")
    return added


def restore_knowledge(db: Session, copy) -> None:
    """Go back to the version before the last update from an agent."""
    from app.services.jam_cloud import copies
    history = list((copy.draft or {}).get("knowledge_history") or [])
    if not history:
        raise LinkError(404, "There is no earlier version to go back to.")
    previous = history.pop()
    copy.draft = {**(copy.draft or {}), "knowledge_history": history}
    db.commit()
    try:
        copies.save_knowledge(db, copy, previous.get("text") or "")
    except copies.CopyError as e:
        raise LinkError(e.status, e.message)
