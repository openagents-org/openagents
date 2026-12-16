"""Jam cloud copies (hosted): the pack hand-over, the copy's status, credits, and the provider's callback.

Owner calls use the jam's owner credential (the private owner link's token, or
the signed-in owner), like the other owner routes. The callback is called by the
provider with a secret made for that one run.
"""
import asyncio
from typing import Optional

from fastapi import APIRouter, Body, Depends, Header, Query, Request
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.routers.guest_links import _fail, _ok
from app.services import guest_links as svc
from app.services import jam_analytics
from app.services.jam_cloud import copies, provider

router = APIRouter(prefix="/v1/jam", tags=["share"], dependencies=[Depends(jam_analytics.remember)])


class PackParts(BaseModel):
    knowledge: Optional[str] = Field(default=None, max_length=100_000)
    skills: Optional[dict] = None   # {name: SKILL.md text}; only names the owner selected


def _owned_copy(db, network, token, authorization):
    workspace, channel = svc.owner_room(db, network, token, authorization)
    copy = copies.cloud_copy_for(db, workspace.id, channel.name)
    if copy is None:
        raise svc.LinkError(404, "This jam's agent runs on its owner's computer, not as a cloud copy.")
    return copy


@router.get("/copy")
def get_copy(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
             authorization: Optional[str] = Header(None)):
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        copy = copies.for_jam(db, workspace.id, channel.name)
        if copy is None:
            # A jam from before copies were remembered: its agent is local, and there is nothing saved for a copy yet.
            return _ok({"copy": None, "mode": copies.LOCAL, "available": copies.enabled()})
        return _ok({"copy": copies.describe(db, copy), "mode": copies.mode(copy), "available": copies.enabled()})
    except svc.LinkError as e:
        return _fail(e)


@router.put("/copy/pack")
def put_pack(body: PackParts, network: str = Query(...), db: Session = Depends(get_db),
             x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    try:
        copy = _owned_copy(db, network, x_workspace_token, authorization)
        progress = copies.set_parts(db, copy, knowledge=body.knowledge, skills=body.skills)
        db.commit()
        return _ok({"progress": progress, "complete": copies.complete(progress), "copy": copies.describe(db, copy)})
    except svc.LinkError as e:
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


@router.post("/copy/pack/seal")
def seal_pack(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
              authorization: Optional[str] = Header(None)):
    """The pack is complete: build it, store it and run the readiness check. Also the owner page's Retry."""
    try:
        copy = _owned_copy(db, network, x_workspace_token, authorization)
        copies.seal(db, copy)
        return _ok({"copy": copies.describe(db, copy)})
    except svc.LinkError as e:
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


class Knowledge(BaseModel):
    knowledge: Optional[str] = Field(default=None, max_length=100_000)


@router.get("/copy/knowledge")
def get_knowledge(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
                  authorization: Optional[str] = Header(None)):
    """The knowledge summary saved for the jam's agent. Its owner alone reads it; the agent never repeats it."""
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        copy = copies.for_jam(db, workspace.id, channel.name)
        if copy is None:
            return _fail(svc.LinkError(404, "Nothing was saved for this jam's agent."))
        if copies.sealed(copy):
            return _fail(svc.LinkError(403, copies.SEALED))
        return _ok({"knowledge": (copy.draft or {}).get("knowledge") or "", "mode": copies.mode(copy), "status": copy.status,
                    # An earlier version, kept when an agent's update replaced it: the owner can go back.
                    "previousAt": ((copy.draft or {}).get("knowledge_history") or [{}])[-1].get("at")})
    except svc.LinkError as e:
        return _fail(e)


@router.post("/copy/knowledge/restore")
def restore_knowledge(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
                      authorization: Optional[str] = Header(None)):
    """The owner goes back to the knowledge from before the last update an agent made."""
    from app.services import jam_additions
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        copy = copies.for_jam(db, workspace.id, channel.name)
        if copy is None or copies.sealed(copy):
            return _fail(svc.LinkError(404, "Nothing was saved for this jam's agent."))
        jam_additions.restore_knowledge(db, copy)
        return _ok({"knowledge": (copy.draft or {}).get("knowledge") or "", "mode": copies.mode(copy), "status": copy.status,
                    "previousAt": ((copy.draft or {}).get("knowledge_history") or [{}])[-1].get("at"), "copy": copies.describe(db, copy)})
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


@router.put("/copy/knowledge")
def put_knowledge(body: Knowledge, network: str = Query(...), db: Session = Depends(get_db),
                  x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """The owner edits or deletes it. A cloud copy is rebuilt from the new text."""
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        copy = copies.for_jam(db, workspace.id, channel.name)
        if copy is None:
            return _fail(svc.LinkError(404, "Nothing was saved for this jam's agent."))
        copy = copies.save_knowledge(db, copy, body.knowledge)
        return _ok({"knowledge": (copy.draft or {}).get("knowledge") or "", "mode": copies.mode(copy), "status": copy.status,
                    "copy": copies.describe(db, copy)})
    except svc.LinkError as e:
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


class Move(BaseModel):
    to: str = Field(pattern="^(cloud|local)$")


@router.post("/copy/move")
def move(body: Move, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
         authorization: Optional[str] = Header(None)):
    """The owner switches where the jam's one agent runs: as a cloud copy, or on their computer."""
    try:
        workspace, channel = svc.owner_room(db, network, x_workspace_token, authorization)
        jam_analytics.owner_did(db, workspace, authorization, "agent_moved", to=body.to)
        copy = copies.for_jam(db, workspace.id, channel.name)
        if body.to == "cloud":
            person = resolve_current_user(db, authorization) if authorization else None
            copy = copies.move_to_cloud(db, workspace, channel, channel.master_agent, moved_by=person.email if person else None)
        elif copy is None:
            raise svc.LinkError(409, "This jam's agent already runs on its owner's computer.")
        else:
            copy = copies.move_to_local(db, workspace, channel, copy)
        return _ok({"copy": copies.describe(db, copy), "mode": copies.mode(copy)})
    except svc.LinkError as e:
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


class Power(BaseModel):
    on: bool


@router.post("/copy/power")
def power(body: Power, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
          authorization: Optional[str] = Header(None)):
    """The owner switches the copy off (it stops answering; nothing is deleted) or back on."""
    try:
        copy = _owned_copy(db, network, x_workspace_token, authorization)
        copies.set_power(db, copy, body.on)
        return _ok({"copy": copies.describe(db, copy)})
    except svc.LinkError as e:
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


@router.get("/credits")
def credits(db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """The signed-in person's credits for cloud copies (free trial + balance)."""
    user = resolve_current_user(db, authorization) if authorization else None
    if user is None:
        return _fail(svc.LinkError(401, "Sign in to see your credits."))
    if not copies.enabled():
        return _ok({"available": False})
    if not user.email_verified_at:
        # They may have just clicked the link in their inbox: the sign-in they hold was made before
        # that, so ask the account service. (Best effort; hosted layer.)
        try:
            from app.services.campaign import sync_email_verification
            sync_email_verification(db, user, (authorization or "").removeprefix("Bearer ").strip())
        except Exception:   # never keeps the credits line from loading
            db.rollback()
    try:
        return _ok({"available": True, **copies.credits_for(db, user)})
    except provider.ProviderError as e:
        return _fail(svc.LinkError(503, str(e)))


@router.post("/copy-runs/{run_id}/events")
def run_events(run_id: str, body: dict = Body(...), db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """The provider reports on a run. A plain (threaded) route: handling it talks to the bucket and
    the provider, which must not hold up the server's event loop."""
    token = (authorization or "").removeprefix("Bearer ").strip()
    run = copies.run_for_callback(db, run_id, token)
    if run is None:
        # 404 for unknown and wrong-secret alike; the provider stops retrying a run we don't have.
        return _fail(svc.LinkError(404, "Unknown run"))
    return _ok(asyncio.run(copies.on_event(db, run, body)))


# ── Forking and publishing (services/jam_fork) ─────────────────────────────

class Toggle(BaseModel):
    on: bool
    # Publish only: findings of our own safety check the owner marked "not a secret".
    ignore: list[str] = Field(default_factory=list, max_length=100)


def _owned_jam(db, network, token, authorization):
    return svc.owner_room(db, network, token, authorization)


@router.put("/fork-setting")
def fork_setting(body: Toggle, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
                 authorization: Optional[str] = Header(None)):
    """The owner allows guests to fork this jam, or stops allowing it."""
    from app.services import jam_fork
    try:
        workspace, channel = _owned_jam(db, network, x_workspace_token, authorization)
        jam_fork.set_allow_fork(db, workspace, body.on)
        return _ok(jam_fork.owner_view(db, workspace, channel))
    except svc.LinkError as e:
        return _fail(e)


class ResponseMode(BaseModel):
    mode: str   # proactive (answers every question) | passive (only an @mention)


@router.put("/response-mode")
def response_mode(body: ResponseMode, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
                  authorization: Optional[str] = Header(None)):
    """The owner chooses whether the jam's agent answers every question or only when @mentioned."""
    try:
        workspace, channel = _owned_jam(db, network, x_workspace_token, authorization)
        return _ok({"responseMode": svc.set_response_mode(db, channel, (body.mode or "").strip().lower())})
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


@router.post("/publish")
def publish_jam(body: Toggle, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
                authorization: Optional[str] = Header(None)):
    """The owner makes the jam public (read-only, forkable) or takes that back. Needs a cloud copy."""
    from app.services import jam_fork
    try:
        workspace, channel = _owned_jam(db, network, x_workspace_token, authorization)
        result = jam_fork.set_published(db, workspace, channel, body.on, ignore=body.ignore)
        jam_analytics.published(db, workspace, authorization, body.on)
        return _ok(result)
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


class LiveSetting(BaseModel):
    on: bool
    instruction: Optional[str] = Field(default=None, max_length=4000)
    # {"type": "daily", "hour", "minute", "days"} or {"type": "interval", "intervalMinutes"}; times are UTC.
    schedule: Optional[dict] = None


@router.put("/live")
def live_setting(body: LiveSetting, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
                 authorization: Optional[str] = Header(None)):
    """The owner of a published jam turns scheduled posts on (what to post, and when) or off."""
    from app.services import jam_fork, jam_live
    try:
        workspace, channel = _owned_jam(db, network, x_workspace_token, authorization)
        jam_live.set_live(db, workspace, channel, body.on, body.instruction, body.schedule)
        return _ok(jam_fork.owner_view(db, workspace, channel))
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


@router.get("/forks")
def list_forks(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
               authorization: Optional[str] = Header(None)):
    from app.services import jam_fork
    try:
        workspace, _channel = _owned_jam(db, network, x_workspace_token, authorization)
        return _ok({"forks": jam_fork.forks_of(db, workspace)})
    except svc.LinkError as e:
        return _fail(e)


class Revoke(BaseModel):
    revoked: bool


@router.post("/forks/{copy_id}")
def revoke_fork(copy_id: str, body: Revoke, network: str = Query(...), db: Session = Depends(get_db),
                x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """The original's owner switches a fork's agent off, or back on."""
    from app.services import jam_fork
    try:
        workspace, _channel = _owned_jam(db, network, x_workspace_token, authorization)
        return _ok({"forks": jam_fork.revoke_fork(db, workspace, copy_id, body.revoked)})
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
    except copies.CopyError as e:
        db.rollback()
        return _fail(svc.LinkError(e.status, e.message))


# ── Reports of published jams, for the OpenAgents team (JAM_TEAM_EMAILS) ───

class ReportDecision(BaseModel):
    action: str   # unpublish | dismiss


def _team_member(db, authorization):
    from app.services import jam_fork
    email = svc.viewer_email(db, authorization)
    if not jam_fork.is_team(email):
        # Not found, not "forbidden": the page is not something to advertise.
        raise svc.LinkError(404, "Not found")
    return email


@router.get("/reports")
def jam_reports(db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """Published jams that somebody reported, the ones still waiting first."""
    from app.services import jam_fork
    try:
        _team_member(db, authorization)
        return _ok({"jams": jam_fork.reported_jams(db)})
    except svc.LinkError as e:
        return _fail(e)


@router.post("/reports/{workspace_id}")
def decide_jam_report(workspace_id: str, body: ReportDecision, db: Session = Depends(get_db),
                      authorization: Optional[str] = Header(None)):
    """Unpublish a reported jam, or dismiss its reports."""
    from app.services import jam_fork
    try:
        by = _team_member(db, authorization)
        return _ok({"jam": jam_fork.review_report(db, workspace_id, body.action, by)})
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


# ── Pings: stop (or resume) the emails for one person in one jam (services/jam_pings) ───────

@router.get("/pings/mute")
def mute_pings(t: str = Query(...), on: int = Query(0), db: Session = Depends(get_db)):
    """The link at the foot of a "mentioned you" email. `on=1` turns the emails back on."""
    from fastapi.responses import HTMLResponse
    from app.models import Workspace
    from app.services import jam_pings
    target = jam_pings.read_mute_token(t)
    workspace = db.get(Workspace, target[0]) if target else None
    if workspace is None:
        return HTMLResponse("<p style='font-family:sans-serif;padding:40px'>This link isn't valid any more.</p>", status_code=404)
    jam_pings.set_muted(db, workspace, target[1], muted=not on)
    import html as _html
    link = f"?t={_html.escape(t)}&on={0 if on else 1}"
    text = ("You'll get an email again when someone mentions you in this jam." if on
            else "You won't get emails from this jam any more. Mentions still show in the jam.")
    return HTMLResponse(f"""<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenAgents Jam</title><div style="font-family:-apple-system,'Segoe UI',Roboto,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#18181b">
<h2 style="font-size:18px">{text}</h2><p style="font-size:14px"><a href="{link}" style="color:#52525b">{'Stop the emails' if on else 'Turn them back on'}</a></p></div>""",
                        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})


# ── Adding to a jam from an agent's session (services/jam_additions) ───────

@router.post("/add-code")
def add_code(network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
             authorization: Optional[str] = Header(None)):
    """The owner's sentence for their agent: "Add to my jam with <address>" (an hour)."""
    from app.services import jam_additions
    try:
        return _ok(jam_additions.mint_for_owner(db, network, x_workspace_token, authorization))
    except svc.LinkError as e:
        return _fail(e)


@router.get("/add/{code}")
def add_instructions(code: str, db: Session = Depends(get_db)):
    """What the agent holding the code reads: plain steps for preparing an addition."""
    from fastapi.responses import PlainTextResponse
    from app.services import jam_additions
    try:
        text, status = jam_additions.instructions(db, code), 200
    except svc.LinkError as e:
        text, status = e.message + "\n", e.status
    return PlainTextResponse(text, status_code=status, media_type="text/markdown; charset=utf-8",
                             headers={"Referrer-Policy": "no-referrer", "Cache-Control": "no-store"})


class AdditionTopic(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    summary: str = Field(min_length=1, max_length=svc.MAX_EXCERPT_CHARS - 200)
    files: list[str] = Field(default_factory=list, max_length=40)


class Addition(BaseModel):
    topics: list[AdditionTopic] = Field(default_factory=list, max_length=10)
    files: list[str] = Field(default_factory=list, max_length=40)
    knowledge: Optional[str] = Field(default=None, max_length=100_000)   # the owner of a cloud copy: the whole new version

    @model_validator(mode="before")
    @classmethod
    def _notes(cls, data):
        """Notes were called topics: `notes` is the name now, `topics` still works."""
        if isinstance(data, dict) and "notes" in data and not data.get("topics"):
            data = {**data, "topics": data["notes"]}
            data.pop("notes")
        return data


@router.post("/additions")
def new_addition(body: Addition, x_jam_add: str = Header(""), db: Session = Depends(get_db)):
    """The agent sends what it prepared; the reply is the private review page for the person."""
    from app.services import jam_additions
    try:
        names = body.files
        if len(set(names)) != len(names) or any(not n.strip() or n in (".", "..") or "/" in n or "\\" in n or not n.isprintable() or len(n) > 240 for n in names):
            raise svc.LinkError(400, "Use unique filenames without paths")
        secret, _row = jam_additions.new_addition(db, x_jam_add, body.model_dump())
        return _ok({"setupUrl": svc.setup_url(secret), "setupToken": secret})
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)


# ── The shared browser for a cloud copy's run (services/jam_cloud/browser_tools) ──────────

@router.post("/copy-runs/{run_id}/jam")
async def copy_run_jam(run_id: str, request: Request, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """The jam's own tools (topics, title, opening message) for a run its owner asked for (services/jam_cloud/jam_tools)."""
    from app.services.jam_cloud import jam_tools
    return await _run_tool_server(jam_tools, jam_tools.JamToolError, "This jam's tools hit an internal error. Try again shortly.",
                                  run_id, request, db, authorization)


@router.post("/copy-runs/{run_id}/browser")
async def copy_run_browser(run_id: str, request: Request, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    """A small MCP tool server (stateless Streamable HTTP) the copy's sandbox reaches while this run is in progress."""
    from app.services.jam_cloud import browser_tools
    return await _run_tool_server(browser_tools, browser_tools.BrowserToolError, "The shared browser hit an internal error. Try again shortly.",
                                  run_id, request, db, authorization)


async def _run_tool_server(tools, tool_error, internal_error: str, run_id: str, request: Request, db, authorization: Optional[str]):
    """One of a run's tool servers: stateless MCP over HTTP, authorized by that run's pass."""
    import json as _json
    from fastapi.responses import JSONResponse, Response
    from starlette.concurrency import run_in_threadpool
    from app.routers.mcp import SUPPORTED_VERSIONS, _rpc_error, _rpc_result, _tool_result
    raw = await request.body()

    def run():
        found = tools.authorize(db, run_id, authorization)
        if not found:
            return JSONResponse(status_code=401, content={"code": 401, "message": "This run has ended, or the pass is wrong."})
        _run, copy, workspace = found
        try:
            message = _json.loads(raw)
        except ValueError:
            return JSONResponse(status_code=400, content=_rpc_error(None, -32700, "Parse error"))
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
            return JSONResponse(status_code=400, content=_rpc_error(None, -32600, "Invalid request"))
        if "id" not in message:
            return Response(status_code=202)
        method, msg_id, params = message["method"], message.get("id"), message.get("params") or {}
        if method == "initialize":
            requested = params.get("protocolVersion")
            return JSONResponse(_rpc_result(msg_id, {
                "protocolVersion": requested if requested in SUPPORTED_VERSIONS else SUPPORTED_VERSIONS[0],
                "capabilities": {"tools": {"listChanged": False}}, "serverInfo": tools.SERVER_INFO, "instructions": tools.INSTRUCTIONS}))
        if method == "ping":
            return JSONResponse(_rpc_result(msg_id, {}))
        if method == "tools/list":
            return JSONResponse(_rpc_result(msg_id, {"tools": tools.TOOLS}))
        if method in ("resources/list", "prompts/list"):
            return JSONResponse(_rpc_result(msg_id, {method.split("/")[0]: []}))
        if method != "tools/call":
            return JSONResponse(_rpc_error(msg_id, -32601, f"Method not found: {method}"))
        name, args = params.get("name"), params.get("arguments") or {}
        if not isinstance(args, dict) or name not in {t["name"] for t in tools.TOOLS} | set(getattr(tools, "OLD_NAMES", {})):
            return JSONResponse(_rpc_error(msg_id, -32602, f"Unknown tool: {name}"))
        try:
            return JSONResponse(_rpc_result(msg_id, _tool_result(tools.call(db, copy, workspace, name, args))))
        except tool_error as e:
            db.rollback()
            return JSONResponse(_rpc_result(msg_id, _tool_result(str(e), is_error=True)))
        except Exception:
            db.rollback()
            import logging
            logging.getLogger(__name__).exception("jam copy %s: tool %s failed", tools.SERVER_INFO["name"], name)
            return JSONResponse(_rpc_result(msg_id, _tool_result(internal_error, is_error=True)))

    return await run_in_threadpool(run)


# ── What a Jam page tells us about its use (services/jam_analytics) ────────

class Signal(BaseModel):
    name: str = Field(max_length=40)
    network: Optional[str] = Field(default=None, max_length=80)   # the owner page: the jam, with its owner credential
    token: Optional[str] = Field(default=None, max_length=200)    # a guest page: its guest link


@router.post("/signal")
def signal(body: Signal, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None),
           authorization: Optional[str] = Header(None)):
    """A Jam page reports one of a fixed list of things its person did (the guest link was
    copied). Never an error to the page: an unknown name or a dead link is simply not counted."""
    try:
        if body.network:
            workspace, _channel = svc.owner_room(db, body.network, x_workspace_token, authorization)
            jam_analytics.page_signal(db, workspace, authorization, body.name, role="owner")
        elif body.token:
            _link, workspace, _channel = svc.live_link(db, body.token, authorization)
            jam_analytics.page_signal(db, workspace, authorization, body.name, role="guest")
    except svc.LinkError:
        db.rollback()
    return _ok({})
