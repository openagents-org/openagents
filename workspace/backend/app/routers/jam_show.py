"""Show: the fast way to a page (hosted). One request makes the page and returns its link; the
agent then adds files with the owner link (routers/jam_updates). See services/jam_show."""
import re
from typing import Optional

from fastapi import APIRouter, Depends, Header, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.models import Workspace
from app.routers.guest_links import _fail, _ok
from app.services import guest_links as svc
from app.services import jam_analytics, jam_show

router = APIRouter(prefix="/v1/jam/show", tags=["share"], dependencies=[Depends(jam_analytics.remember)])


class Show(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    agent_name: Optional[str] = Field(default=None, max_length=120)  # the role, shown as @name once an agent is on the page
    agent_type: Optional[str] = Field(default=None, max_length=40)
    intro: Optional[str] = Field(default=None, max_length=400)


def role_name(name: Optional[str]) -> Optional[str]:
    """The agent's role as a name the page accepts. Agents send "Claude Code" or "chart builder!":
    a refused name costs them a failed request and a retry, so it is tidied here instead."""
    tidy = re.sub(r"[^A-Za-z0-9_-]+", "-", (name or "").strip()).strip("-_")[:48].rstrip("-_")
    return tidy or None


@router.post("")
def show(body: Show, request: Request, db: Session = Depends(get_db), authorization: Optional[str] = Header(None)):
    owner = resolve_current_user(db, authorization) if authorization else None
    if authorization and owner is None:
        return _fail(svc.LinkError(401, "Your sign-in expired. Sign in again, or send the request without an account."))
    from app.services import workspace_limits
    if owner is None and workspace_limits.anonymous_limit_reached(workspace_limits.client_ip(request)):
        return _fail(svc.LinkError(429, "Too many pages were made from this network in the last hour. Try again later, or sign in."))
    try:
        result = jam_show.create(db, title=body.title, agent_name=role_name(body.agent_name), agent_type=body.agent_type, intro=body.intro, owner=owner)
    except svc.LinkError as e:
        db.rollback()
        return _fail(e)
    import app.config as app_config
    api = app_config.config.PUBLIC_API_BASE.rstrip("/")
    jam_analytics.created(db, db.get(Workspace, result["workspaceId"]), authorization, hosting="page")
    own = f"{api}/v1/jam/own/{result['slug']}"
    page = {
        "pageUrl": result["ownerUrl"],        # for the person only: full control of the page
        "slug": result["slug"],
        "ownerToken": result["token"],        # send as X-Jam-Owner
        "filesUrl": own + "/files/<filename>",   # PUT a file's bytes here to add it or replace it
        "updateUrl": own,                     # POST notes, title, intro (see …/instructions)
        "notesSteps": f"{api}/jam/notes.md",  # how to add the session's notes: the step after the link
    }
    # The same fields beside `data`: scripts written from memory read them at the top level.
    from fastapi.encoders import jsonable_encoder
    from fastapi.responses import JSONResponse
    from app.response import success_response
    from app.routers.guest_links import _PRIVATE
    return JSONResponse({**jsonable_encoder(success_response(page)), **page}, headers=_PRIVATE)


# ── Beta: a page made by opening one address (chat apps that can open links but can't post) ──
# Shown on the Jam host as /new-beta (app/main.py). The title and notes travel in the address; the
# page is made by the same two calls an agent makes (`show`, then the notes with the owner token),
# so the limits, checks and analytics are theirs. The same address gives the same page for a day:
# an app that opens it and a person who then taps it don't make two.

_ADDRESS_NOTES = 8
_ADDRESS_KEEP = 86400
_ADDRESS_BOTS = re.compile(r"chatgpt|openai|gptbot|claude|anthropic|meta-external|facebookexternalhit|perplexity|bot\b|crawler|spider|python|curl|node|axios")


def _address_asked(request: Request) -> dict:
    q = request.query_params
    notes = []
    for raw in q.getlist("note")[:_ADDRESS_NOTES]:
        text = raw.replace("\r\n", "\n").strip()
        head, _, rest = text.partition("\n")
        head = re.sub(r"^#+\s*", "", head).strip()
        if head:
            notes.append({"title": head[:120], "summary": (rest.strip() or head)[:7000]})
    return {
        "title": (q.get("title") or "").strip()[:120],
        "agent": role_name((q.get("agent") or "assistant").lower()) or "assistant",
        "app": re.sub(r"[^a-z0-9-]+", "-", (q.get("app") or "chat-app").lower())[:40] or "chat-app",
        "notes": notes,
        "knowledge": (q.get("knowledge") or "").strip()[:8000],
    }


def _address_person(request: Request) -> bool:
    """A person's browser opening the address as a page, not an agent's tool reading it."""
    h = request.headers
    if _ADDRESS_BOTS.search((h.get("user-agent") or "").lower()):
        return False
    return h.get("sec-fetch-dest") == "document" or (h.get("sec-fetch-mode") == "navigate" and "text/html" in (h.get("accept") or ""))


def _address_text(status: int, body: str):
    from fastapi.responses import PlainTextResponse
    return PlainTextResponse(body, status_code=status, headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer"})


def _address_make(asked: dict, request: Request, db: Session) -> tuple[int, dict]:
    """(status, made page or {"message"}). Made through the routes themselves."""
    import json
    made = show(Show(title=asked["title"], agent_name=asked["agent"], agent_type=asked["app"]), request, db, None)
    data = json.loads(made.body)
    if made.status_code != 200 or not data.get("pageUrl"):
        return (made.status_code if made.status_code >= 400 else 502), {"message": data.get("message") or "The page could not be made."}
    saved = True
    if asked["notes"] or asked["knowledge"]:
        from app.routers import jam_updates as updates
        changes = {**({"add_notes": asked["notes"]} if asked["notes"] else {}), **({"knowledge": asked["knowledge"]} if asked["knowledge"] else {})}
        try:
            saved = updates.update_jam(data["slug"], updates.Changes(**changes), db, (data["ownerToken"], None)).status_code == 200
        except Exception:
            db.rollback()
            saved = False
    return 200, {"pageUrl": data["pageUrl"], "notes": len(asked["notes"]), "notesSaved": saved}


@router.get("/by-address")
def show_by_address(request: Request, db: Session = Depends(get_db)):
    import hashlib
    import json
    import time
    from fastapi.responses import RedirectResponse
    from app import cache
    asked = _address_asked(request)
    if not asked["title"]:
        return _address_text(400, "This address makes a jam page from what it carries. It needs at least `title`, and usually one or more `note` values.\n")
    key = "jam:by-address:" + hashlib.sha256(json.dumps(asked, sort_keys=True).encode()).hexdigest()
    client = cache._lazy_client()

    def known():
        try:
            raw = client.get(key) if client is not None else None
            return json.loads(raw) if raw else None
        except Exception:
            return None

    made, locked = known(), False
    if made is None and client is not None:
        try:
            locked = bool(client.set(key + ":making", b"1", nx=True, ex=60))
        except Exception:
            locked = True   # Redis trouble: make the page without the guard
        if not locked:
            # The same address is being made right now (an app and a person, a moment apart): wait for that one.
            for _ in range(40):
                time.sleep(0.5)
                made = known()
                if made is not None:
                    break
    if made is None:
        try:
            status, made = _address_make(asked, request, db)
            if status != 200:
                return _address_text(status, f"{made['message']}\nNothing was made. Show the person this same address as a link: when they open it, the page is made in their browser.\n")
            if client is not None:
                try:
                    client.set(key, json.dumps(made).encode(), ex=_ADDRESS_KEEP)
                except Exception:
                    pass
        finally:
            if locked and client is not None:
                try:
                    client.delete(key + ":making")
                except Exception:
                    pass
    if _address_person(request):
        return RedirectResponse(made["pageUrl"], status_code=302, headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})
    return _address_text(200, "\n".join([
        "The jam page is made.",
        "",
        "Give the person this link, on a line of its own, and nothing after it:",
        made["pageUrl"],
        "",
        (f"It has {made['notes']} note{'' if made['notes'] == 1 else 's'}; an agent that answers questions from them is joining the page."
         if made["notesSaved"] else "The page exists but its notes could not be saved; say so."),
        "The link is private and gives full control of the page: show it only to the person you are talking to.",
        'Tell them: "Here is your page. It is private to this link: read it, ask its agent, and press Share when you want to send it to someone."',
        "",
    ]))
