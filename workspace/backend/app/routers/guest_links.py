# -*- coding: utf-8 -*-
"""OpenAgents Share — guest links into one thread (app/services/guest_links.py).

  GET    /v1/share/instructions                         the markdown an agent follows to share itself
  POST   /v1/share/publish                              an agent publishes, on its person's say-so
  GET    /v1/guest-links?network=&channel=             owner: the links of a workspace / thread
  POST   /v1/guest-links  {network, channel, expires_at}  owner: a new link for a shared thread
  GET    /v1/guest-links/workspace?network=             is this a Share workspace, and is it kept yet
  POST   /v1/guest-links/claim  {network}               owner link token + sign-in: keep the workspace
  GET    /v1/guest-links/jam?network=                  the owner's light jam (owner link token)
  GET    /v1/guest-links/jam/messages?network=         ?after= | ?before= — its messages
  POST   /v1/guest-links/jam/messages?network=         {content, idempotency_key} — post as the owner
  POST   /v1/guest-links/import  {network, target}      owner token + sign-in: move it into one of their workspaces
  POST   /v1/guest-links/relocation/accept              the launcher collects its new connection, once
  POST   /v1/guest-links/public/{token}/fork  {target?}  signed-in guest: a private copy in their workspace
  GET    /v1/guest-links/jam/requests?network=         guests' requests waiting for the owner
  POST   /v1/guest-links/jam/requests/{id}?network=    {decision: approve|decline}
  GET    /v1/guest-links/requests?network=&channel=     the same, from the full workspace (owner/admin)
  GET    /v1/guest-links/{jam|guests?network=&channel=}/guests     the thread's guests (owner)
  DELETE .../guests/{id}                                        remove a guest: read-only from then on
  GET    /v1/guest-links/{public/{token}|jam}/resources               the thread's artifacts and routines
  GET    /v1/guest-links/{public/{token}|jam}/files/{id}              a file the thread shows (artifact or attachment)
  GET    /v1/guest-links/{public/{token}|jam}/browsers/{id}/screenshot  a browser session the thread shows
  POST   /v1/guest-links/requests/{id}?network=&channel={decision}
  PATCH  /v1/guest-links/{id}?network=  {expires_at}   owner: change expiry (null = never)
  DELETE /v1/guest-links/{id}?network=                 owner: turn a link off for good

  GET    /v1/guest-links/public/{token}                thread, agents, owner name; no auth
  POST   /v1/guest-links/public/{token}/guests         {name} → a guest session
  GET    /v1/guest-links/public/{token}/messages       ?after= | ?before= &limit= — the thread's messages
  POST   /v1/guest-links/public/{token}/messages       X-Guest-Session; {content, idempotency_key}

Publishing needs no account. With a signed-in bearer the new workspace belongs
to that account; without one it is anonymous and the returned workspace token
is the creator's credential, as for any CLI-created workspace.

Every public response carries no-referrer so the token in the page URL never
leaks through a Referer header.
"""

import logging
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, Header, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, PlainTextResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import resolve_current_user, verify_workspace_access
from app.database import get_db
from app.response import ResponseCode, json_response, success_response
from app.routers.network import _emit_event_blocking, _resolve_workspace
from app.services import guest_links as svc
from app.services import jam_analytics
from openagents.core.onm_events import Event

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", tags=["share"], dependencies=[Depends(jam_analytics.remember)])


def _stamp_payer(event, email) -> None:
    from app.services.jam_cloud import copies
    copies.stamp_payer(event, email)

_PRIVATE = {"Referrer-Policy": "no-referrer", "Cache-Control": "no-store"}


def _ok(data):
    return JSONResponse(jsonable_encoder(success_response(data)), headers=_PRIVATE)


def _fail(err: svc.LinkError):
    resp = json_response(err.status, err.message, data=getattr(err, "data", None))
    for k, v in _PRIVATE.items():
        resp.headers[k] = v
    return resp


# ---------------------------------------------------------------------------
# Instructions an agent follows to share itself (the copy-paste entry point)
# ---------------------------------------------------------------------------

_INSTRUCTIONS = Path(__file__).resolve().parent.parent / "services" / "share_instructions.md"


_SKILL = Path(__file__).resolve().parent.parent / "services" / "share_skill.md"

_LLMS = Path(__file__).resolve().parent.parent / "services" / "share_llms.md"

_NOTES = Path(__file__).resolve().parent.parent / "services" / "share_notes.md"


def add_to_claude_url(jam: str) -> str:
    """Claude's install link for a connector that isn't in its directory: it opens the
    "Add custom connector" dialog with the name and this server's Jam MCP address filled in
    (claude.com/docs/connectors/building/directory-vs-custom)."""
    from urllib.parse import quote
    return ("https://claude.ai/customize/connectors?modal=add-custom-connector"
            f"&connectorName=OpenAgents%20Jam&connectorUrl={quote(jam + '/mcp', safe='')}")


def add_to_cursor_url(jam: str) -> str:
    """Cursor's install link for an MCP server (cursor.com/docs/mcp/install-links): the config
    is base64 of the server's JSON. Cursor asks before it installs, then runs the sign-in."""
    import base64
    import json
    from urllib.parse import quote
    config = base64.b64encode(json.dumps({"url": jam + "/mcp"}, separators=(",", ":")).encode()).decode()
    return f"https://cursor.com/install-mcp?name=openagents-jam&config={quote(config, safe='')}"


def add_to_vscode_url(jam: str) -> str:
    """VS Code's install link for an MCP server (code.visualstudio.com, MCP developer guide):
    vscode.dev redirects to the `vscode:mcp/install` handler with the server's JSON."""
    import json
    from urllib.parse import quote
    config = json.dumps({"type": "http", "url": jam + "/mcp"}, separators=(",", ":"))
    return f"https://vscode.dev/redirect/mcp/install?name=openagents-jam&config={quote(config, safe='')}"


def _fill_markdown(text: str) -> str:
    """Markdown with this server's own URLs filled in.

    URLs come from this server's settings, so a self-hosted workspace hands out
    its own endpoints.
    """
    import app.config as app_config  # read at request time: settings can be reloaded
    import os
    # SHARE_LAUNCHER_PACKAGE: what `npx` installs (a test build's tarball URL on
    # a private preview); defaults to the published launcher.
    launcher = os.environ.get("SHARE_LAUNCHER_PACKAGE") or "@openagents-org/agent-launcher@latest"
    api = (app_config.config.PUBLIC_API_BASE or "").rstrip("/")
    jam = f"https://{svc.jam_host()}" if svc.jam_host() else f"{api}/jam"
    # {START}: the address a person pastes ("Start a jam with <START>"). On the jam host it
    # is /skill.md; without one, {API}/jam/skill.md stays the installable skill (launchers
    # fetch it), so the instructions keep their own address.
    start = f"{jam}/skill.md" if svc.jam_host() else f"{jam}/start.md"
    skill = f"{jam}/skill-install.md" if svc.jam_host() else f"{jam}/skill.md"
    if "{CLOUD_" in text:
        # Hosted: the instructions offer a cloud copy only where this server can run one.
        from app.services.jam_cloud import agent_instructions, copies, draft_files
        text = agent_instructions.fill(text, copies.enabled(), draft_files.available())
    return (text.replace("{START}", start).replace("{SKILL}", skill)
            .replace("{JAM}", jam).replace("{API}", api)
            .replace("{APP}", svc.frontend_base()).replace("{LAUNCHER}", launcher)
            .replace("{LANDING}", svc.jam_landing())
            .replace("{ADD_TO_CLAUDE}", add_to_claude_url(jam))
            .replace("{ADD_TO_CURSOR}", add_to_cursor_url(jam))
            .replace("{ADD_TO_VSCODE}", add_to_vscode_url(jam)))


# The instructions are Markdown, served as plain text: chat apps (ChatGPT) read an address with a real
# browser, which shows plain text but downloads a `text/markdown` file, and the download is blocked there.
_TEXT = "text/plain; charset=utf-8"


def _markdown_response(text: str, media_type: str = _TEXT) -> PlainTextResponse:
    return PlainTextResponse(text, media_type=media_type,
                             headers={"Cache-Control": "public, max-age=300"})


def _render_markdown(path: Path, media_type: str = _TEXT) -> PlainTextResponse:
    return _markdown_response(_fill_markdown(path.read_text(encoding="utf-8")), media_type)


@router.get("/share/instructions")
@router.get("/jam")
def share_instructions():
    """Markdown an agent reads when its person says "share this agent" / "start a jam".

    The person pastes one line into Claude Code (or any agent):
    "Start a jam: read {API}/jam" (the short form, served by ``root_router``).
    """
    jam_analytics.instructions_read("instructions")
    return _render_markdown(_INSTRUCTIONS)


@router.get("/share/skill.md")
def share_skill():
    """The OpenAgents Jam Agent Skill (SKILL.md) for this server, as ``agn jam setup``
    installs it into the person's agents.

    It only points the agent at the current instructions, so an installed copy never
    goes stale. Launchers fetch it from {API}/jam/skill.md; on the jam host it is
    /skill-install.md.
    """
    jam_analytics.instructions_read("skill")
    return _render_markdown(_SKILL)


@router.get("/share/start.md")
def share_start():
    """The whole start instructions as one skill file: the skill's header, then the steps.

    This is what "Start a jam with https://<jam host>/skill.md" fetches. An agent told to
    read a skill gets everything in one request, instead of a pointer it has to follow
    with a second one (each request is another approval in some apps).
    """
    jam_analytics.instructions_read("start")
    skill = _SKILL.read_text(encoding="utf-8")
    header = skill[:skill.index("\n---\n", 4) + 5] if skill.startswith("---\n") else ""
    return _markdown_response(_fill_markdown(header + "\n" + _INSTRUCTIONS.read_text(encoding="utf-8")))


@router.get("/share/notes.md")
def share_notes():
    """Step 3 of the start instructions: how the agent adds the session's notes to its page.

    It is kept out of the start document so an agent reads less before the page exists; the
    script in step 1 fetches it right after the page is made, in the same command.
    """
    return _render_markdown(_NOTES)


@router.get("/share/t/{name}.md")
def share_template(name: str):
    """A template (hosted): what to make first, then the start instructions with the title, files and
    notes chosen. "Start a jam with https://<jam host>/t/<name>.md"."""
    from app.services import jam_templates
    start = _fill_markdown("{START}")
    text = jam_templates.render(name, start)
    if text is None:
        return PlainTextResponse("No such template\n", status_code=404)
    jam_analytics.instructions_read(f"template:{name}")
    return _markdown_response(text)


@router.get("/share/llms.txt")
def share_llms():
    """llms.txt for OpenAgents Jam: a short overview (not instructions) that links to
    the start instructions, the skill and the page about Jam, with this server's URLs."""
    return _render_markdown(_LLMS, media_type="text/plain; charset=utf-8")


# Short, unversioned addresses people can type: {API}/jam, {API}/jam/start.md and {API}/jam/skill.md.
root_router = APIRouter(tags=["share"], dependencies=[Depends(jam_analytics.remember)])
root_router.add_api_route("/jam", share_instructions, methods=["GET"])
root_router.add_api_route("/jam/skill.md", share_skill, methods=["GET"])
root_router.add_api_route("/jam/start.md", share_start, methods=["GET"])
root_router.add_api_route("/jam/llms.txt", share_llms, methods=["GET"])
root_router.add_api_route("/jam/notes.md", share_notes, methods=["GET"])
root_router.add_api_route("/jam/t/{name}.md", share_template, methods=["GET"])


@root_router.get("/jam/sitemap.xml", include_in_schema=False)
def jam_sitemap(db: Session = Depends(get_db)):
    """Sitemap of the Jam host: every published jam with enough written in its notes to be
    worth a search result (its summary comes from the first note). Unpublished jams, token
    addresses and owner pages are never listed."""
    from xml.sax.saxutils import escape
    from app.services import jam_public as public
    entries, offset = [], 0
    while offset < 3000:
        page = public.listing(db, None, public.MAX_LISTED, offset)
        for jam in page["jams"]:
            if len((jam.get("summary") or "").strip()) < 80 or not jam.get("url"):
                continue
            changed = (jam.get("updatedAt") or jam.get("publishedAt") or "")[:10]
            entries.append(f"<url><loc>{escape(jam['url'])}</loc>" + (f"<lastmod>{changed}</lastmod>" if changed else "") + "</url>")
        if not page["more"]:
            break
        offset += public.MAX_LISTED
    body = ('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
            + "\n".join(entries) + "\n</urlset>\n")
    return Response(content=body, media_type="application/xml", headers={"Cache-Control": "public, max-age=3600"})


@root_router.get("/jam/robots.txt", include_in_schema=False)
def jam_robots():
    """robots.txt of the Jam host: everything may be fetched (pages that must stay out of
    search say so themselves), and the sitemap of published jams is named."""
    host = svc.jam_host()
    lines = ["User-agent: *", "Allow: /"] + ([f"Sitemap: https://{host}/sitemap.xml"] if host else [])
    return PlainTextResponse("\n".join(lines) + "\n", headers={"Cache-Control": "public, max-age=3600"})


# ---------------------------------------------------------------------------
# Publish
# ---------------------------------------------------------------------------

class Excerpt(BaseModel):
    author: str                     # "owner" | "agent"
    text: str
    kind: Optional[str] = None      # "topic": a summary of one topic of the session, written by the agent


class PublishRequest(BaseModel):
    idempotency_key: str
    title: str
    agent_name: str
    agent_type: Optional[str] = None
    agent_display_name: Optional[str] = None   # ignored: the agent is shown by agent_name
    guest_agent_access: Optional[str] = "open"  # open | approval | off
    guests_can_post: Optional[bool] = True
    guests_can_bring_agents: Optional[bool] = True
    access: Optional[str] = "link"              # link | invited
    invited_emails: List[str] = Field(default_factory=list)
    owner_name: Optional[str] = None
    workspace_name: Optional[str] = None
    excerpts: List[Excerpt] = Field(default_factory=list)
    intro: Optional[str] = None
    link_expires_at: Optional[str] = None   # ISO-8601; null / omitted = never


@router.post("/share/publish")
def publish(body: PublishRequest, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    owner = resolve_current_user(db, authorization) if authorization else None
    if authorization and owner is None:
        # A stale sign-in must not silently publish an anonymous workspace the
        # person believes is in their account.
        return json_response(ResponseCode.UNAUTHORIZED, "Your sign-in expired. Sign in again, or publish without an account.")
    try:
        result = svc.publish(db, body, owner)
    except svc.LinkError as e:
        return _fail(e)
    if result.get("created"):
        from app.models import Workspace
        jam_analytics.created(db, db.get(Workspace, result["workspaceId"]), authorization, hosting="local",
                              excerpts=len(body.excerpts or []))
    return _ok(result)


# ---------------------------------------------------------------------------
# Owner management
# ---------------------------------------------------------------------------

def _owner_workspace(db: Session, network: str, token: Optional[str], authorization: Optional[str]):
    workspace = _resolve_workspace(db, network) if network else None
    if workspace is None:
        return None, json_response(ResponseCode.NOT_FOUND, "Workspace not found")
    if not verify_workspace_access(workspace, token, authorization, db, min_role="admin"):
        return None, json_response(ResponseCode.FORBIDDEN, "Only the workspace owner or an admin can manage guest links")
    return workspace, None


class LinkPatch(BaseModel):
    expires_at: Optional[str] = None
    approval_mode: Optional[str] = None
    can_post: Optional[bool] = None
    access: Optional[str] = None
    allow_guest_agents: Optional[bool] = None


class ClaimRequest(BaseModel):
    network: str


@router.get("/guest-links/workspace")
def share_workspace_state(network: str, db: Session = Depends(get_db),
                          x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """Whether this workspace came from Share and whether someone kept it yet."""
    workspace = _resolve_workspace(db, network) if network else None
    if workspace is None or not verify_workspace_access(workspace, x_workspace_token, authorization, db):
        return json_response(ResponseCode.NOT_FOUND, "Workspace not found")
    return _ok({"share": svc.share_state(workspace)})


@router.post("/guest-links/claim")
def claim_workspace(body: ClaimRequest, db: Session = Depends(get_db),
                    x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """Keep an anonymously shared workspace: owner link (token) + a signed-in account."""
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to keep this workspace")
    workspace = _resolve_workspace(db, body.network) if body.network else None
    if workspace is None or workspace.status == "deleted":
        return json_response(ResponseCode.NOT_FOUND, "Workspace not found")
    try:
        result = svc.claim(db, workspace, x_workspace_token, user)
    except svc.LinkError as e:
        return _fail(e)
    if not result.get("already"):
        jam_analytics.claimed(db, workspace, authorization)
    return _ok(result)


class LinkCreate(BaseModel):
    network: str
    channel: str
    expires_at: Optional[str] = None


@router.post("/guest-links")
def create_link(body: LinkCreate, db: Session = Depends(get_db),
                x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, body.network, x_workspace_token, authorization)
    if err:
        return err
    owner = resolve_current_user(db, authorization) if authorization else None
    created_by = f"human:{owner.email.lower()}" if owner else "share:owner-token"
    try:
        return _ok({"link": svc.serialize_link(svc.create_link(db, workspace, body.channel, body.expires_at, created_by))})
    except svc.LinkError as e:
        return _fail(e)


@router.get("/guest-links")
def list_links(network: str, channel: Optional[str] = None, db: Session = Depends(get_db),
               x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    return _ok({"links": [svc.serialize_link(l) for l in svc.links_for(db, str(workspace.id), channel)]})


@router.patch("/guest-links/{link_id}")
def patch_link(link_id: str, body: LinkPatch, network: str, db: Session = Depends(get_db),
               x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    try:
        link = None
        # Only the fields sent change: {"approval_mode": "owner"} keeps the expiry.
        if "expires_at" in body.model_fields_set:
            link = svc.set_expiry(db, str(workspace.id), link_id, body.expires_at)
        if "approval_mode" in body.model_fields_set:
            link = svc.set_approval_mode(db, str(workspace.id), link_id, body.approval_mode or "")
        if "can_post" in body.model_fields_set:
            link = svc.set_can_post(db, str(workspace.id), link_id, bool(body.can_post))
        if "access" in body.model_fields_set:
            link = svc.set_access(db, str(workspace.id), link_id, body.access or "")
        if "allow_guest_agents" in body.model_fields_set:
            from app.services.room_agents import set_allow_guest_agents
            link = set_allow_guest_agents(db, str(workspace.id), link_id, bool(body.allow_guest_agents))
        if link is None:
            return _fail(svc.LinkError(400, "Nothing to change"))
        return _ok({"link": svc.serialize_link(link)})
    except svc.LinkError as e:
        return _fail(e)


@router.delete("/guest-links/{link_id}")
def revoke_link(link_id: str, network: str, db: Session = Depends(get_db),
                x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    try:
        return _ok({"link": svc.serialize_link(svc.revoke(db, str(workspace.id), link_id))})
    except svc.LinkError as e:
        return _fail(e)


# ---------------------------------------------------------------------------
# Public (guest) side
# ---------------------------------------------------------------------------

class GuestCreate(BaseModel):
    name: str


class GuestMessage(BaseModel):
    content: str
    idempotency_key: Optional[str] = None


@router.get("/guest-links/public/{token}")
def describe_link(token: str, db: Session = Depends(get_db), x_guest_session: Optional[str] = Header(None),
                  authorization: Optional[str] = Header(None)):
    try:
        return _ok(svc.describe(db, token, x_guest_session, authorization))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/public/{token}/guests")
def create_guest(token: str, body: GuestCreate, db: Session = Depends(get_db),
                 authorization: Optional[str] = Header(None)):
    try:
        result = svc.create_guest(db, token, body.name, authorization)
        jam_analytics.guest_joined(db, svc.live_link(db, token, authorization)[1], authorization)
        return _ok(result)
    except svc.LinkError as e:
        return _fail(e)


@router.get("/guest-links/public/{token}/messages")
def guest_messages(token: str, after: Optional[str] = Query(None), before: Optional[str] = Query(None),
                   limit: int = Query(100), db: Session = Depends(get_db),
                   authorization: Optional[str] = Header(None)):
    try:
        return _ok(svc.list_messages(db, token, after, limit, before=before, authorization=authorization))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/public/{token}/messages")
def guest_post(token: str, body: GuestMessage, background_tasks: BackgroundTasks,
               db: Session = Depends(get_db, scope="function"), x_guest_session: Optional[str] = Header(None),
               authorization: Optional[str] = Header(None)):
    try:
        link, workspace, channel, guest, content = svc.prepare_guest_post(db, token, x_guest_session, body.content,
                                                                          authorization)
    except svc.LinkError as e:
        return _fail(e)

    address = svc.guest_address(guest.id)
    event = Event(
        type="workspace.message.posted",
        source=f"human:{address}",
        target=f"channel/{channel.name}",
        payload={"content": content, "message_type": "chat", "sender_type": "human",
                 "sender_name": guest.display_name, "sender_display_name": f"{guest.display_name} (guest)",
                 "sender_email": address},
        metadata={"sender_email": address, "guest": {"id": guest.id, "name": guest.display_name},
                  "guest_link_id": link.id},
        visibility="channel",
        network=str(workspace.id),
    )
    # "@Name" of the owner or another guest pings that person (and keeps the agent out of it).
    from app.services import jam_pings
    pinged = jam_pings.find(db, workspace, channel, content, guest.id)
    if pinged:
        event.metadata["jam_mentions"] = pinged
    key = (body.idempotency_key or "").strip()
    if key:
        if len(key) > 128:
            return _fail(svc.LinkError(400, "idempotency_key is too long"))
        # Echoed so the page can match its pending copy to the stored message,
        # even when a poll returns it before this request does.
        event.metadata["client_key"] = key
        from app.services.message_delivery import prepare_delivery
        try:
            receipt = prepare_delivery(db, event, key)
        except ValueError as exc:
            db.rollback()
            return _fail(svc.LinkError(409, str(exc)))
        if receipt is not None:
            # A retry of a message already delivered: same message, no second run, no charge.
            db.rollback()
            return _ok(svc.serialize_event(receipt))
    # The account this guest signed in with pays for what they ask a cloud copy. Stamped once the
    # message has its final id (a retry key replaces it), and after the retry check, which compares
    # the message as the client sent it.
    _stamp_payer(event, guest.email)
    try:
        svc.charge_post(db, link, guest)
    except svc.LinkError as e:
        return _fail(e)

    # The owner approves each request: the message is posted (and seen) now,
    # but held from the agent until they decide.
    hold_id = None
    if svc.needs_approval(link, channel, content):
        import uuid as _uuid
        hold_id = str(_uuid.uuid4())
        event.metadata["share_hold"] = hold_id
        event.metadata["share_request"] = {"id": hold_id, "status": "pending"}

    posted = _emit_event_blocking(event, workspace, db, token=workspace.password_hash)
    if posted is None:
        db.rollback()
        return _fail(svc.LinkError(502, "Your message couldn't be delivered. Try again."))
    # Routing may have held it too: a plain message it sent to an agent (see hold_routed_request).
    hold_id = hold_id or (posted.metadata or {}).get("share_hold")
    if hold_id:
        from app.models import ThreadGuestRequest
        db.add(ThreadGuestRequest(id=hold_id, link_id=link.id, guest_id=guest.id, event_id=posted.id))
        svc.notify_owner_of_request(db, workspace, channel, guest.display_name, content)
        db.commit()
    from app.routers.sharing import _after_message_hooks
    _after_message_hooks(background_tasks, str(workspace.id), posted)
    jam_pings.notify(db, workspace, channel, pinged, guest.display_name, content, background_tasks)
    jam_analytics.message_posted(db, workspace, authorization, role="guest", to_agent=not pinged, held=bool(hold_id))

    from app.models import EventRecord
    record = db.get(EventRecord, posted.id)
    if record is not None:
        return _ok(svc.serialize_event(record))
    return _ok({"id": posted.id, "type": posted.type, "source": posted.source, "target": posted.target,
                "payload": {"content": content, "sender_name": guest.display_name, "message_type": "chat"},
                "metadata": {"guest": {"id": guest.id, "name": guest.display_name}},
                "timestamp": posted.timestamp})


def _cancel_queued(db, workspace, channel, queue_id: str, source: str, is_sender):
    """Take a waiting request out of an agent's queue (see services/jam_queue)."""
    from app.services import jam_queue
    try:
        post = jam_queue.prepare_cancel(db, workspace, channel, queue_id, is_sender)
    except jam_queue.QueueError as e:
        return _fail(svc.LinkError(e.status, e.message))
    if post:
        event = Event(
            type="workspace.message.posted", source=source, target=f"channel/{channel.name}",
            payload={"content": f"{jam_queue.CANCEL_PREFIX}{queue_id}", "message_type": "queue_cancel"},
            metadata={"queue_id": queue_id}, visibility="channel", network=str(workspace.id),
        )
        if _emit_event_blocking(event, workspace, db, token=workspace.password_hash) is None:
            db.rollback()
            return _fail(svc.LinkError(502, "The request couldn't be cancelled. Try again."))
    return _ok({"cancelled": True, "queue_id": queue_id})


@router.post("/guest-links/public/{token}/queue/{queue_id}/cancel")
def guest_cancel_queued(token: str, queue_id: str, db: Session = Depends(get_db, scope="function"),
                        x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """A guest takes back their own request while it waits behind the agent's current task."""
    try:
        link, workspace, channel = svc.live_link(db, token, authorization)
        guest = svc.posting_guest(db, link, x_guest_session, authorization)
    except svc.LinkError as e:
        return _fail(e)
    mine = lambda event: ((event.metadata_ or {}).get("guest") or {}).get("id") == guest.id   # noqa: E731
    return _cancel_queued(db, workspace, channel, queue_id, f"human:{svc.guest_address(guest.id)}", mine)


@router.post("/guest-links/jam/queue/{queue_id}/cancel")
def owner_cancel_queued(network: str, queue_id: str, db: Session = Depends(get_db, scope="function"),
                        x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """The owner takes back their own waiting request."""
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
    except svc.LinkError as e:
        return _fail(e)
    mine = lambda event: bool((event.metadata_ or {}).get("share_owner"))   # noqa: E731
    return _cancel_queued(db, workspace, channel, queue_id, "human:owner", mine)


# ---------------------------------------------------------------------------
# The owner's light jam (owner link = the workspace token)
# ---------------------------------------------------------------------------

class ImportRequest(BaseModel):
    network: str
    target: str


class RelocationAccept(BaseModel):
    network: str
    agent_name: str
    relocation_id: str
    session_id: Optional[str] = None


@router.get("/guest-links/jam")
def owner_room(network: str, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        jam_analytics.owner_opened(db, workspace, authorization)
        return _ok(svc.describe_room(db, workspace, channel))
    except svc.LinkError as e:
        return _fail(e)


@router.get("/guest-links/jam/messages")
def owner_room_messages(network: str, after: Optional[str] = Query(None), before: Optional[str] = Query(None),
                        limit: int = Query(100), db: Session = Depends(get_db),
                        x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok(svc.channel_messages(db, workspace, channel, after, limit, before))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/jam/messages")
def owner_room_post(network: str, body: GuestMessage, background_tasks: BackgroundTasks,
                    db: Session = Depends(get_db, scope="function"), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
    except svc.LinkError as e:
        return _fail(e)
    content = (body.content or "").strip()
    if not content or len(content) > svc.MAX_GUEST_MESSAGE_CHARS:
        return _fail(svc.LinkError(400, "Message is empty or too long"))
    name = svc.owner_name_for(db, workspace, channel)
    content = svc.address_agents_by_name(db, workspace, channel, content)
    event = Event(
        type="workspace.message.posted", source="human:owner", target=f"channel/{channel.name}",
        payload={"content": content, "message_type": "chat", "sender_type": "human",
                 "sender_name": name, "sender_display_name": name},
        metadata={"share_owner": True}, visibility="channel", network=str(workspace.id),
    )
    from app.services import jam_pings
    pinged = jam_pings.find(db, workspace, channel, content, jam_pings.OWNER)
    if pinged:
        event.metadata["jam_mentions"] = pinged
    # The owner link alone names no account. When the owner is also signed in, that account
    # pays for what they ask a cloud copy; otherwise the copy asks them to sign in.
    person = resolve_current_user(db, authorization) if authorization else None
    key = (body.idempotency_key or "").strip()
    if key:
        if len(key) > 128:
            return _fail(svc.LinkError(400, "idempotency_key is too long"))
        event.metadata["client_key"] = key
        from app.services.message_delivery import prepare_delivery
        try:
            receipt = prepare_delivery(db, event, key)
        except ValueError as exc:
            db.rollback()
            return _fail(svc.LinkError(409, str(exc)))
        if receipt is not None:
            db.rollback()
            return _ok(svc.serialize_event(receipt))
    _stamp_payer(event, person.email if person is not None else None)   # after the retry key gave the message its final id
    posted = _emit_event_blocking(event, workspace, db, token=workspace.password_hash)
    if posted is None:
        db.rollback()
        return _fail(svc.LinkError(502, "Your message couldn't be delivered. Try again."))
    from app.routers.sharing import _after_message_hooks
    _after_message_hooks(background_tasks, str(workspace.id), posted)
    jam_pings.notify(db, workspace, channel, pinged, name, content, background_tasks)
    jam_analytics.message_posted(db, workspace, authorization, role="owner", to_agent=not pinged)
    from app.models import EventRecord
    record = db.get(EventRecord, posted.id)
    return _ok(svc.serialize_event(record) if record is not None else {"id": posted.id})


@router.post("/guest-links/import")
def import_conversation(body: ImportRequest, db: Session = Depends(get_db),
                        x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """Add the shared conversation (thread, history, agent, guest link) to one of the person's workspaces."""
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to add this conversation to a workspace")
    source = _resolve_workspace(db, body.network) if body.network else None
    if source is None:
        return json_response(ResponseCode.NOT_FOUND, "This owner link isn't valid")
    try:
        return _ok(svc.import_into(db, source, x_workspace_token, user, body.target, authorization))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/relocation/accept")
def accept_relocation(body: RelocationAccept, db: Session = Depends(get_db),
                      x_workspace_token: Optional[str] = Header(None)):
    """Called by the launcher after a ``relocate`` control action: its new connection, once."""
    source = _resolve_workspace(db, body.network) if body.network else None
    if source is None:
        return json_response(ResponseCode.NOT_FOUND, "Unknown workspace")
    try:
        return _ok(svc.accept_relocation(db, source, x_workspace_token, body.agent_name,
                                         body.relocation_id, body.session_id))
    except svc.LinkError as e:
        return _fail(e)


class RequestDecision(BaseModel):
    decision: str   # "approve" | "decline"


@router.get("/guest-links/jam/requests")
def owner_room_requests(network: str, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    """Guests' requests waiting for the owner's decision."""
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok({"requests": svc.pending_requests(db, workspace, channel)})
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/jam/requests/{request_id}")
def owner_room_decide(network: str, request_id: str, body: RequestDecision, background_tasks: BackgroundTasks,
                      db: Session = Depends(get_db, scope="function"), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        req, release = svc.decide_request(db, workspace, channel, request_id, body.decision, "owner",
                                          svc.owner_name_for(db, workspace, channel))
    except svc.LinkError as e:
        return _fail(e)
    _release(db, workspace, req, release, background_tasks)
    return _ok({"request": svc.serialize_request(db, req)})


class ForkRequest(BaseModel):
    target: Optional[str] = None   # a workspace id/slug the guest belongs to; omitted = a new workspace


@router.post("/guest-links/public/{token}/fork")
def fork_shared_thread(token: str, body: ForkRequest, db: Session = Depends(get_db),
                       authorization: Optional[str] = Header(None)):
    """A signed-in guest copies the conversation into their own workspace."""
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to copy this conversation")
    try:
        result = svc.fork_for_guest(db, token, user, body.target, authorization)
        jam_analytics.forked(db, svc.live_link(db, token, authorization)[1], authorization, kind="conversation")
        return _ok(result)
    except svc.LinkError as e:
        return _fail(e)



# The same decisions from the full workspace (after the conversation was kept
# or moved): the workspace's owners/admins, or its token.

def _workspace_channel(db: Session, workspace, channel_name: str):
    from app.models import Channel
    channel = db.execute(select(Channel).where(Channel.workspace_id == str(workspace.id),
                                               Channel.name == channel_name)).scalar_one_or_none()
    if channel is None:
        raise svc.LinkError(404, "Thread not found")
    return channel


@router.get("/guest-links/requests")
def workspace_requests(network: str, channel: str, db: Session = Depends(get_db),
                       x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    try:
        return _ok({"requests": svc.pending_requests(db, workspace, _workspace_channel(db, workspace, channel))})
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/requests/{request_id}")
def workspace_decide(request_id: str, network: str, channel: str, body: RequestDecision,
                     background_tasks: BackgroundTasks, db: Session = Depends(get_db, scope="function"),
                     x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    user = resolve_current_user(db, authorization) if authorization else None
    try:
        ch = _workspace_channel(db, workspace, channel)
        label = (getattr(user, "display_name", None) or (user.email.split("@")[0] if user else None)
                 or svc.owner_name_for(db, workspace, ch))
        req, release = svc.decide_request(db, workspace, ch, request_id, body.decision,
                                          f"human:{user.email.lower()}" if user else "owner", label)
    except svc.LinkError as e:
        return _fail(e)
    _release(db, workspace, req, release, background_tasks)
    return _ok({"request": svc.serialize_request(db, req)})


def _release(db, workspace, req, release, background_tasks):
    if not release:
        return
    event = Event(type="workspace.message.posted", source=release["source"], target=release["target"],
                  payload=release["payload"], metadata=release["metadata"], visibility="channel",
                  network=str(workspace.id))
    _stamp_payer(event, release.get("payer_email"))
    posted = _emit_event_blocking(event, workspace, db, token=workspace.password_hash)
    if posted is not None:
        from app.models import ThreadGuestRequest
        row = db.get(ThreadGuestRequest, req.id)
        row.released_event_id = posted.id
        db.commit()
        from app.routers.sharing import _after_message_hooks
        _after_message_hooks(background_tasks, str(workspace.id), posted)



# ---------------------------------------------------------------------------
# Thread resources for the share pages (guest link or owner link)
# ---------------------------------------------------------------------------

def _file_response(record, data: bytes) -> Response:
    """A thread file for the share pages: never rendered by the API origin itself."""
    from urllib.parse import quote as _q
    name = record.filename.rsplit("/", 1)[-1]
    return Response(content=data, media_type=record.content_type or "application/octet-stream", headers={
        **_PRIVATE,
        "Content-Disposition": f"attachment; filename*=UTF-8''{_q(name)}",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
    })


async def _screenshot(db: Session, workspace, tab):
    from app.routers import browser as browser_router
    return await browser_router.get_screenshot(
        tab.id, quality="sd", source=None, channel=None,
        x_workspace_token=workspace.password_hash, authorization=None, db=db)


@router.get("/guest-links/public/{token}/resources")
def guest_resources(token: str, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    try:
        _link, workspace, channel = svc.live_link(db, token, authorization)
        return _ok(svc.thread_resources(db, workspace, channel))
    except svc.LinkError as e:
        return _fail(e)


def _notes_in(db: Session, workspace, channel, lang: str):
    """The jam's notes in `lang`. The session is let go before the model is asked: a translation can take a while."""
    from app.services import jam_translate
    notes, workspace_id = jam_translate.notes_of(db, workspace, channel), str(workspace.id)
    db.close()
    return _ok(jam_translate.notes_in(workspace_id, notes, (lang or "").strip().lower()[:8]))


@router.get("/guest-links/public/{token}/notes/translation")
def guest_notes_translation(token: str, lang: str, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    try:
        _link, workspace, channel = svc.live_link(db, token, authorization)
    except svc.LinkError as e:
        return _fail(e)
    return _notes_in(db, workspace, channel, lang)


@router.get("/guest-links/public/{token}/files/{file_id}")
def guest_file(token: str, file_id: str, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    try:
        _link, workspace, channel = svc.live_link(db, token, authorization)
        return _file_response(*svc.thread_file(db, workspace, channel, file_id))
    except svc.LinkError as e:
        return _fail(e)


@router.get("/guest-links/public/{token}/browsers/{tab_id}/screenshot")
async def guest_browser_screenshot(token: str, tab_id: str, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    try:
        _link, workspace, channel = svc.live_link(db, token, authorization)
        tab = svc.thread_browser(db, workspace, channel, tab_id)
    except svc.LinkError as e:
        return _fail(e)
    return await _screenshot(db, workspace, tab)


@router.get("/guest-links/jam/resources")
def room_resources(network: str, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok(svc.thread_resources(db, workspace, channel))
    except svc.LinkError as e:
        return _fail(e)


@router.get("/guest-links/jam/notes/translation")
def room_notes_translation(network: str, lang: str, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
    except svc.LinkError as e:
        return _fail(e)
    return _notes_in(db, workspace, channel, lang)


@router.get("/guest-links/jam/files/{file_id}")
def room_file(network: str, file_id: str, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _file_response(*svc.thread_file(db, workspace, channel, file_id))
    except svc.LinkError as e:
        return _fail(e)


@router.get("/guest-links/jam/browsers/{tab_id}/screenshot")
async def room_browser_screenshot(network: str, tab_id: str, db: Session = Depends(get_db),
                                  x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        tab = svc.thread_browser(db, workspace, channel, tab_id)
    except svc.LinkError as e:
        return _fail(e)
    return await _screenshot(db, workspace, tab)



# Guests of the thread: list, and remove one (owner jam, or the full workspace).

@router.get("/guest-links/jam/guests")
def room_guests(network: str, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok({"guests": svc.list_guests(db, workspace, channel)})
    except svc.LinkError as e:
        return _fail(e)


@router.delete("/guest-links/jam/guests/{guest_id}")
def room_remove_guest(network: str, guest_id: str, db: Session = Depends(get_db),
                      x_workspace_token: Optional[str] = Header(None),
        authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok({"guest": svc.remove_guest(db, workspace, channel, guest_id)})
    except svc.LinkError as e:
        return _fail(e)


@router.get("/guest-links/guests")
def workspace_guests(network: str, channel: str, db: Session = Depends(get_db),
                     x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    try:
        return _ok({"guests": svc.list_guests(db, workspace, _workspace_channel(db, workspace, channel))})
    except svc.LinkError as e:
        return _fail(e)


@router.delete("/guest-links/guests/{guest_id}")
def workspace_remove_guest(guest_id: str, network: str, channel: str, db: Session = Depends(get_db),
                           x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    try:
        return _ok({"guest": svc.remove_guest(db, workspace, _workspace_channel(db, workspace, channel), guest_id)})
    except svc.LinkError as e:
        return _fail(e)



# ---------------------------------------------------------------------------
# A person's jams
# ---------------------------------------------------------------------------

@router.get("/jams")
def list_my_rooms(db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """Jams the signed-in person owns: not workspaces until they say so."""
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to see your jams")
    owned = svc.my_rooms(db, user)
    # "Joined": jams they post in as a signed-in guest, so coming back is one click.
    joined = svc.joined_rooms(db, user, owned_ids={j["workspace"]["id"] for j in owned})
    return _ok({"jams": owned, "joined": joined})


@router.post("/jams/{network}/keep-as-workspace")
def room_keep_as_workspace(network: str, db: Session = Depends(get_db),
                           x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign in to keep this jam as a workspace")
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok(svc.keep_as_workspace(db, workspace, channel, user))
    except svc.LinkError as e:
        return _fail(e)


@router.delete("/jams/{network}")
def room_delete(network: str, db: Session = Depends(get_db),
                x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    try:
        workspace, _channel = svc.owner_room(db, network, x_workspace_token, authorization)
        jam_analytics.owner_did(db, workspace, authorization, "deleted")
        svc.delete_room(db, workspace)
        return _ok({"deleted": True})
    except svc.LinkError as e:
        return _fail(e)



class PinBody(BaseModel):
    kind: Optional[str] = None   # "file" | "browser" | null to close
    id: Optional[str] = None


@router.put("/guest-links/jam/pin")
def room_pin(network: str, body: PinBody, db: Session = Depends(get_db),
             x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """The artifact the owner has open: guests see it open when they arrive."""
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok({"pinnedArtifact": svc.set_pinned(db, workspace, channel, body.kind, body.id)})
    except svc.LinkError as e:
        return _fail(e)



class DetailsBody(BaseModel):
    title: Optional[str] = Field(default=None, max_length=400)
    agent_name: Optional[str] = Field(default=None, max_length=100)
    intro: Optional[str] = Field(default=None, max_length=400_000)


@router.get("/guest-links/jam/details")
def room_details(network: str, db: Session = Depends(get_db),
                 x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok(svc.jam_details(db, workspace, channel))
    except svc.LinkError as e:
        return _fail(e)


@router.patch("/guest-links/jam/details")
def room_edit_details(network: str, body: DetailsBody, db: Session = Depends(get_db),
                      x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """The owner changes the jam's title, its agent's name or the opening message."""
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        result = svc.edit_details(db, workspace, channel, title=body.title, agent_name=body.agent_name, intro=body.intro)
        jam_analytics.owner_did(db, workspace, authorization, "details_edited", title=body.title is not None,
                                agent_name=body.agent_name is not None, intro=body.intro is not None)
        return _ok(result)
    except svc.LinkError as e:
        return _fail(e)


class InviteBody(BaseModel):
    emails: List[str]


@router.get("/guest-links/{link_id}/invites")
def list_invites(link_id: str, network: str, db: Session = Depends(get_db),
                 x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    try:
        link = svc._owned_link(db, str(workspace.id), link_id)
        return _ok({"access": link.access or "link", "emails": list(link.invited_emails or [])})
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/{link_id}/invites")
def add_invites(link_id: str, network: str, body: InviteBody, db: Session = Depends(get_db),
                x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """Invite people by email (they get an email with the link and sign in with that address)."""
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    user = resolve_current_user(db, authorization) if authorization else None
    try:
        link0 = svc._owned_link(db, str(workspace.id), link_id)
        inviter = (getattr(user, "display_name", None) or (user.email.split("@")[0] if user else None)
                   or link0.owner_name or "Someone")
        link, new = svc.add_invites(db, workspace, link_id, body.emails, inviter)
        return _ok({"link": svc.serialize_link(link), "added": new})
    except svc.LinkError as e:
        return _fail(e)


@router.delete("/guest-links/{link_id}/invites")
def remove_invite(link_id: str, network: str, email: str, db: Session = Depends(get_db),
                  x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    workspace, err = _owner_workspace(db, network, x_workspace_token, authorization)
    if err:
        return err
    try:
        return _ok({"link": svc.serialize_link(svc.remove_invite(db, workspace, link_id, email))})
    except svc.LinkError as e:
        return _fail(e)


# ---------------------------------------------------------------------------
# More agents in the jam: the owner's, and guests' own (limited connections)
# ---------------------------------------------------------------------------

class AgentBody(BaseModel):
    name: str
    type: Optional[str] = "claude"


@router.post("/guest-links/jam/agents")
def room_add_agent(network: str, body: AgentBody, db: Session = Depends(get_db),
                   x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    from app.services import room_agents
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok(room_agents.add_owner_agent(db, workspace, channel, body.name, body.type or "claude"))
    except svc.LinkError as e:
        return _fail(e)


@router.delete("/guest-links/jam/agents/{name}")
def room_remove_agent(network: str, name: str, db: Session = Depends(get_db),
                      x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    from app.services import room_agents
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        return _ok(room_agents.remove_owner_agent(db, workspace, channel, name))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/public/{token}/agents")
def guest_bring_agent(token: str, body: AgentBody, db: Session = Depends(get_db),
                      x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """A guest brings their own agent. The connection token in the reply is shown once."""
    from app.services import room_agents
    try:
        return _ok(room_agents.bring_guest_agent(db, token, x_guest_session, authorization,
                                                 body.name, body.type or "claude"))
    except svc.LinkError as e:
        return _fail(e)


@router.delete("/guest-links/public/{token}/agents/{name}")
def guest_remove_agent(token: str, name: str, db: Session = Depends(get_db),
                       x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    from app.services import room_agents
    try:
        return _ok(room_agents.remove_guest_agent(db, token, x_guest_session, authorization, name))
    except svc.LinkError as e:
        return _fail(e)


class AgentRename(BaseModel):
    display_name: Optional[str] = Field(default=None, max_length=200)


@router.patch("/guest-links/public/{token}/agents/{name}")
def guest_rename_agent(token: str, name: str, body: AgentRename, db: Session = Depends(get_db),
                       x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """A guest changes the name their own agent is shown under."""
    from app.services import room_agents
    try:
        return _ok(room_agents.rename_guest_agent(db, token, x_guest_session, authorization, name, body.display_name))
    except svc.LinkError as e:
        return _fail(e)


# ---------------------------------------------------------------------------
# Connecting an agent with a pairing code: one sentence to paste into a
# coding agent, which names itself and runs the commands (jam_pairing)
# ---------------------------------------------------------------------------

@router.post("/guest-links/public/{token}/agent-codes")
def guest_agent_code(token: str, db: Session = Depends(get_db),
                     x_guest_session: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """A guest asks for a code to bring their own agent."""
    from app.services import jam_pairing
    try:
        return _ok(jam_pairing.mint_for_guest(db, token, x_guest_session, authorization))
    except svc.LinkError as e:
        return _fail(e)


@router.post("/guest-links/jam/agent-codes")
def room_agent_code(network: str, db: Session = Depends(get_db),
                    x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """The owner asks for a code to connect the jam's own agent from one of their computers."""
    from app.services import jam_pairing
    try:
        return _ok(jam_pairing.mint_for_owner(db, network, x_workspace_token, authorization))
    except svc.LinkError as e:
        return _fail(e)


class ConnectBody(BaseModel):
    name: Optional[str] = None
    type: Optional[str] = None


@router.get("/jam/connect/{code}")
def jam_connect_instructions(code: str, db: Session = Depends(get_db)):
    """What the coding agent holding the code reads: plain steps."""
    from app.services import jam_pairing
    try:
        text, status = jam_pairing.instructions(db, code), 200
    except svc.LinkError as e:
        text, status = e.message + "\n", e.status
    return PlainTextResponse(text, status_code=status, media_type="text/markdown; charset=utf-8", headers=_PRIVATE)


@router.post("/jam/connect/{code}")
def jam_connect_redeem(code: str, body: Optional[ConnectBody] = None, db: Session = Depends(get_db)):
    from app.services import jam_pairing
    try:
        return _ok(jam_pairing.redeem(db, code, body.name if body else None, body.type if body else None))
    except svc.LinkError as e:
        return _fail(e)


@router.get("/jam/connect/{code}/status")
def jam_connect_status(code: str, db: Session = Depends(get_db)):
    from app.services import jam_pairing
    try:
        return _ok(jam_pairing.status(db, code))
    except svc.LinkError as e:
        return _fail(e)
