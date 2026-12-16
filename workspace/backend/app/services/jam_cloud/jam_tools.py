"""The jam itself, for its cloud copy (hosted).

When the jam's owner asks the cloud copy to change the jam ("add what we just worked out as a
topic", "fix the pricing topic", "rename the jam"), the copy can do it with these tools. Like the
shared browser (browser_tools), they are a small tool server (MCP over HTTP) reached with a pass
made for one run: `POST /v1/jam/copy-runs/<run id>/jam`.

Limits, on purpose:
- The tools are connected only for a run the jam's owner asked for (the signed-in account the jam
  belongs to). Anybody else's request runs without them.
- The pass is derived from the run and works only while that run is in progress.
- Every text goes through the same safety check as any update, and a text that carries a copy of
  what the agent was set up with is refused (guard).
- Files are not here: a file the copy writes or changes in its working folder already becomes the
  jam's file when the run ends (copies._publish_artifacts).
"""
import hashlib
import hmac
from typing import Optional

from app.config import config
from app.models import Workspace
from app.services.jam_cloud.models import JamCopy, JamCopyRun

SERVER_INFO = {"name": "openagents-jam", "title": "This jam", "version": "1.0.0"}
INSTRUCTIONS = ("The jam you are answering in. Its owner is the one asking in this run, so you may change the jam when they "
                "ask you to: its notes (what the jam says the agent knows), its title and its opening message. Change only "
                "what they asked for, then say in a line what you changed. Read the notes first to get their ids. To add or "
                "change a file in the jam, just write it in your working folder: it appears in the jam when you finish.")
IN_PROGRESS = ("starting", "queued", "running")

_ID = {"type": "string", "description": "The note's id, from the notes tool."}
_TITLE = {"type": "string", "description": "A few words that name the note."}
_SUMMARY = {"type": "string", "description": "The note's whole text, in markdown: one or two sentences on what was asked, then the "
                                             "result itself (tables, lists, links and code included). A line that holds only "
                                             "![a caption](file name), naming a file of the jam, shows that file at that place."}
# Named without a prefix: the sandbox puts the server's name in front (jam_notes, jam_add_note, …).
TOOLS = [
    {"name": "notes", "title": "Read the jam's notes",
     "description": "The jam's title, opening message and notes, each note with its id, title and text.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "add_note", "title": "Add a note to the jam",
     "description": "Add a new note. People in the jam see it on the page of notes at once.",
     "inputSchema": {"type": "object", "properties": {"title": _TITLE, "summary": _SUMMARY}, "required": ["title", "summary"]}},
    {"name": "update_note", "title": "Rewrite a note",
     "description": "Replace a note's text (and its title, if given) with a new version. Send the whole new text, not only the change.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "title": _TITLE, "summary": _SUMMARY}, "required": ["id"]}},
    {"name": "remove_note", "title": "Remove a note",
     "description": "Take a note out of the jam.",
     "inputSchema": {"type": "object", "properties": {"id": _ID}, "required": ["id"]}},
    {"name": "set_details", "title": "Change the jam's title or opening message",
     "description": "Change the jam's title, its opening message, or both. Leave out what stays as it is.",
     "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}, "intro": {"type": "string", "description": "The opening message guests read first."}}}},
]


class JamToolError(Exception):
    """Said to the agent as the tool's result."""


def enabled() -> bool:
    return bool(config.WORKSPACE_SESSION_SECRET and config.PUBLIC_API_BASE)


def run_pass(run_id: str) -> str:
    """The pass a run's sandbox presents. Derived, never stored; useless once the run has ended."""
    return hmac.new((config.WORKSPACE_SESSION_SECRET or "").encode(), f"jam-tools:{run_id}".encode(), hashlib.sha256).hexdigest()


def url_for(run_id: str) -> str:
    return f"{config.PUBLIC_API_BASE.rstrip('/')}/v1/jam/copy-runs/{run_id}/jam"


def asked_by_owner(db, workspace: Optional[Workspace], run: JamCopyRun) -> bool:
    """The run answers the jam's owner: the message came through the owner page (posted with the
    owner link, which this server marks), or its payer is the account the jam belongs to."""
    from app.models import EventRecord
    event = db.get(EventRecord, run.trigger_event_id) if run.trigger_event_id else None
    if event is not None and event.source == "human:owner" and (event.metadata_ or {}).get("share_owner") is True:
        return True
    owner = ((workspace.creator_email if workspace is not None else "") or "").strip().lower()
    # A free question of an account carries the free count as its payer; the account is beside it.
    payer = (((run.job or {}).get("payer") or {}).get("account_email") or run.payer_email or "").strip().lower()
    return bool(owner) and payer == owner


def offered(db, workspace: Optional[Workspace], run: JamCopyRun) -> bool:
    return enabled() and run.kind == "request" and asked_by_owner(db, workspace, run)


def authorize(db, run_id: str, authorization: Optional[str]) -> Optional[tuple]:
    """(run, copy, workspace) for a request carrying this run's pass while the owner's run is in progress."""
    token = (authorization or "").removeprefix("Bearer ").strip()
    if not enabled() or not token or not hmac.compare_digest(token, run_pass(run_id)):
        return None
    run = db.get(JamCopyRun, run_id)
    if run is None or run.state not in IN_PROGRESS:
        return None
    copy = db.get(JamCopy, run.copy_id)
    workspace = db.get(Workspace, copy.workspace_id) if copy is not None else None
    if workspace is None or (workspace.status or "active") != "active" or not offered(db, workspace, run):
        return None
    return run, copy, workspace


# A run that started before the rename still calls the tools by their older names.
OLD_NAMES = {"topics": "notes", "add_topic": "add_note", "update_topic": "update_note", "remove_topic": "remove_note"}


def call(db, copy: JamCopy, workspace: Workspace, name: str, args: dict):
    from app.services import guest_links as svc
    from app.services import jam_updates
    from app.services.jam_cloud import copies, guard
    channel = copies._channel(db, copy)
    if channel is None:
        raise JamToolError("This jam doesn't exist any more.")
    name = OLD_NAMES.get(name, name)
    if name == "notes":
        seen = jam_updates.view(db, workspace, channel)
        return {"title": seen["title"], "intro": seen["intro"], "notes": seen["topics"]}
    if name == "add_note":
        changes = {"add_topics": [{"title": args.get("title"), "summary": args.get("summary")}]}
    elif name == "update_note":
        changes = {"update_topics": [{"id": args.get("id"), **{k: args[k] for k in ("title", "summary") if isinstance(args.get(k), str)}}]}
    elif name == "remove_note":
        changes = {"remove_topics": [args.get("id")]}
    elif name == "set_details":
        changes = {k: args[k] for k in ("title", "intro") if isinstance(args.get(k), str)}
        if not changes:
            raise JamToolError("Give a title, an intro, or both.")
    else:
        raise JamToolError(f"Unknown tool: {name}")
    # What the copy was set up with stays out of the jam, as it stays out of its answers.
    protected = guard.protected_for(copy)
    written = " \n".join(str(v) for part in changes.values() for item in (part if isinstance(part, list) else [part])
                         for v in (item.values() if isinstance(item, dict) else [item]) if isinstance(v, str))
    if protected and protected.copied_in(written):
        raise JamToolError("That text repeats what you were set up with, which stays private. Write it in your own words for the people in the jam.")
    try:
        # The pack is rebuilt when this run ends (copies.on_event), not in the middle of it.
        result = jam_updates.apply(db, workspace, channel, changes, by=copy.agent_name, refresh_copy=False)
    except svc.LinkError as e:
        db.rollback()
        raise JamToolError(e.message) from None
    seen = result["jam"]
    return {"changed": result["changed"], "notes": [{"id": t["id"], "title": t["title"]} for t in seen["topics"]], "title": seen["title"]}
