# -*- coding: utf-8 -*-
"""Product analytics for OpenAgents Jam (PostHog, server-side only).

Jam pages send nothing from the browser, on purpose: their addresses carry credentials (the
owner link's token, the setup link's fragment) and they show things not shared yet. So the
signals a funnel needs are emitted here, from the requests those pages and agents make.

Who an event belongs to
-----------------------
* A signed-in person: their account email, the key the rest of the product uses.
* Anyone else: ``jv_<hash>``, a keyed hash of the request's address and browser. It names a
  browser on a network, not a person, and cannot be turned back into either. When that browser
  signs in, one ``$identify`` joins it to the account.
* Things no person did (an agent fetched the instructions, made a draft, answered, came
  online): sent without a person profile, so they never count as an active user.

What every event carries
------------------------
``product: "jam"``; ``role`` (owner, guest, agent); ``active`` (true when the person did it
themselves: this is what DAU/WAU count); ``jam_id`` (the jam workspace's slug, not a link
token); ``jam_flow`` (one id from the agent's draft through the jam's whole life, so a funnel
can be counted per jam as well as per person); ``signed_in``; ``client`` (browser or agent).
Never: titles, names, message text, file names, link tokens, addresses.

Every function here swallows its own errors: measuring must not break a request.
"""

import hashlib
import hmac
import logging
import threading
import time
from contextvars import ContextVar
from typing import Any, Dict, Optional

from fastapi import Request

from app.config import config
from app.services import analytics

logger = logging.getLogger(__name__)

PRODUCT = "jam"

_visitor: ContextVar[Optional[str]] = ContextVar("jam_analytics_visitor", default=None)
_client: ContextVar[Optional[str]] = ContextVar("jam_analytics_client", default=None)
_reader: ContextVar[Optional[str]] = ContextVar("jam_analytics_reader", default=None)
_place: ContextVar[Optional[str]] = ContextVar("jam_analytics_place", default=None)     # the network, hashed
_ours: ContextVar[bool] = ContextVar("jam_analytics_ours", default=False)             # a listed test machine


# ── Who is asking ──────────────────────────────────────────────────────────

def _key() -> bytes:
    return (config.WORKSPACE_SESSION_SECRET or config.POSTHOG_API_KEY or "jam-analytics").encode()


def visitor_hash(address: str, agent: str) -> str:
    digest = hmac.new(_key(), f"{address}\n{agent}".encode(), hashlib.sha256).hexdigest()
    return "jv_" + digest[:24]


def client_kind(agent: str) -> str:
    """A browser a person looks at, or a program (an agent's fetch, curl, the launcher)."""
    return "browser" if (agent or "").startswith("Mozilla/") else "agent"


# Who fetched a document, from its User-Agent alone: the first match wins. Coarse on purpose:
# the name of the family, never the string itself.
_READERS = (
    ("crawler", ("bot", "spider", "crawl", "slurp", "facebookexternalhit", "preview", "monitor", "scan")),
    ("claude", ("claude", "anthropic")),
    ("openai", ("chatgpt", "openai", "codex", "gptbot")),
    ("gemini", ("gemini", "google-extended", "antigravity")),
    ("cursor", ("cursor",)),
    ("command_line", ("curl/", "wget/", "httpie", "powershell")),
    ("python", ("python", "httpx", "aiohttp", "urllib")),
    ("node", ("node", "undici", "axios", "got ", "bun/", "deno/")),
    ("go", ("go-http-client",)),
    ("browser", ("mozilla/",)),
)


def reader_kind(agent: str) -> str:
    """What kind of program asked: an AI app's own fetch tool, a command line (how a coding
    agent usually reads an address), a script, a crawler, or a browser."""
    low = (agent or "").lower()
    if not low:
        return "unnamed"
    for name, marks in _READERS:
        if any(mark in low for mark in marks):
            return name
    return "other"


async def remember(request: Request) -> None:
    """Router dependency: note who is asking, for the events this request leads to.

    Async on purpose: it runs in the request's own task, so the values reach the (threaded)
    route function and its background tasks.
    """
    if not analytics.analytics_enabled():
        return
    try:
        forwarded = (request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
        address = forwarded or (request.client.host if request.client else "")
        agent = request.headers.get("user-agent") or ""
        _visitor.set(visitor_hash(address, agent) if address else None)
        _place.set("jp_" + hmac.new(_key(), address.encode(), hashlib.sha256).hexdigest()[:24] if address else None)
        _ours.set(bool(address) and address in {a.strip() for a in (config.JAM_ANALYTICS_EXCLUDE_ADDRESSES or "").split(",") if a.strip()})
        _client.set(client_kind(agent))
        _reader.set(reader_kind(agent))
    except Exception:  # noqa: BLE001
        logger.debug("jam analytics: visitor skipped", exc_info=True)


def visitor() -> Optional[str]:
    return _visitor.get()


def _internal(distinct_id: Optional[str]) -> bool:
    """The invented profiles behind the example jams: their activity is ours, not usage."""
    ident = (distinct_id or "").lower()
    return ident.startswith("seed-") and ident.endswith("@openagents.org")


def _listed(email: str) -> bool:
    """One of ours by account: the team, a listed test account (its +aliases too) or a listed domain."""
    email = (email or "").strip().lower()
    if "@" not in email:
        return False
    local, _, domain = email.rpartition("@")
    plain = f"{local.split('+')[0]}@{domain}"
    entries = [e.strip() for e in f"{config.JAM_TEAM_EMAILS or ''},{config.JAM_ANALYTICS_EXCLUDE or ''}".lower().split(",") if e.strip()]
    return any(email.endswith(e) if e.startswith("@") else e in (email, plain) for e in entries)


# Browsers and networks one of ours signed in from. Kept in the shared cache (every backend
# process sees the same answer); each process remembers what it was told for ten minutes.
_marks: Dict[str, tuple] = {}
_MARK_DAYS = {"jv_": 90, "jp_": 7}


def _mark(key: Optional[str]) -> None:
    if not key or _marks.get(key, (False, 0)) > (True, time.time()):
        return
    _marks[key] = (True, time.time() + 600)
    try:
        from app import cache
        cache.set_bytes(f"jam-analytics:ours:{key}", b"1", _MARK_DAYS.get(key[:3], 30) * 86400)
    except Exception:  # noqa: BLE001
        logger.debug("jam analytics: mark skipped", exc_info=True)


def _marked(key: Optional[str]) -> bool:
    if not key:
        return False
    known, until = _marks.get(key, (False, 0))
    if until > time.time():
        return known
    try:
        from app import cache
        known = cache.get_bytes(f"jam-analytics:ours:{key}") is not None
    except Exception:  # noqa: BLE001
        known = False
    if len(_marks) > 50_000:
        _marks.clear()
    _marks[key] = (known, time.time() + 600)
    return known


def _team(distinct_id: Optional[str]) -> bool:
    """Ours, not usage: a listed account, a browser or network such an account signed in from,
    or a listed test machine."""
    ident = (distinct_id or "").lower()
    if _listed(ident):
        _mark(visitor())
        _mark(_place.get())
        return True
    return _ours.get() or _marked(ident if ident.startswith("jv_") else None) or _marked(visitor()) or _marked(_place.get())


# ── Sending ────────────────────────────────────────────────────────────────

_seen: Dict[str, float] = {}
_seen_lock = threading.Lock()


def once(key: str, seconds: int) -> bool:
    """True the first time ``key`` is seen in ``seconds``: a page that polls, or a reload, is
    one visit. Asked of the shared cache, because a page's polls land on every backend process
    in turn; each process remembers the answer, so it asks once per window. Without the cache
    it is per process."""
    now = time.time()
    with _seen_lock:
        if len(_seen) > 50_000:
            for old in [k for k, until in _seen.items() if until <= now]:
                _seen.pop(old, None)
            if len(_seen) > 50_000:
                _seen.clear()
        if _seen.get(key, 0) > now:
            return False
        _seen[key] = now + seconds
    try:
        from app import cache
        client = cache._lazy_client()
        if client is not None:
            name = "jam-analytics:once:" + hashlib.sha256(key.encode()).hexdigest()[:32]
            return bool(client.set(name, b"1", nx=True, ex=max(1, int(seconds))))
    except Exception:  # noqa: BLE001 — the cache is down: count it here
        logger.debug("jam analytics: shared once skipped", exc_info=True)
    return True


def emit(distinct_id: Optional[str], event: str, props: Optional[Dict[str, Any]] = None, *, role: str,
         active: bool = True, person: bool = True) -> bool:
    if not analytics.analytics_enabled() or not distinct_id or _internal(distinct_id):
        return False
    body: Dict[str, Any] = {"product": PRODUCT, "role": role, "active": bool(active and person),
                            "signed_in": "@" in distinct_id, "client": _client.get()}
    props = dict(props or {})
    # What a jam's agent does has no person: it is ours when the jam is.
    ours_jam = props.pop("team_jam", False)
    team = _team(distinct_id) or (ours_jam and not person)
    if team:
        body["team"] = True
    if not person:
        body["$process_person_profile"] = False
    body.update(props)
    # PostHog's own "internal and test users" filter reads this from the person.
    return analytics.capture(distinct_id, event, body, {"$internal_or_test_user": True} if team and person else None)


def actor(db, authorization: Optional[str], email: Optional[str] = None) -> Optional[str]:
    """The person behind this request: their account when signed in, else this browser."""
    if authorization and not email:
        try:
            from app.services import guest_links as svc
            email = svc.viewer_email(db, authorization)
        except Exception:  # noqa: BLE001
            email = None
    seen = visitor()
    if email:
        email = email.strip().lower()
        # Join what this browser did before the sign-in to the account, once.
        if seen and not _internal(email) and once(f"identify:{seen}:{email}", 24 * 3600):
            analytics.capture(email, "$identify", {"$anon_distinct_id": seen, "product": PRODUCT})
        return email
    return seen


# ── The jam an event is about ──────────────────────────────────────────────

def _share(workspace) -> dict:
    share = (getattr(workspace, "settings", None) or {}).get("openagents_share")
    return share if isinstance(share, dict) else {}


def _noted(workspace) -> dict:
    """What `created` noted on the jam: {"aid", "flow", "hosting"} (hosting as it was created)."""
    noted = _share(workspace).get("analytics")
    return noted if isinstance(noted, dict) else {}


def is_jam(workspace) -> bool:
    return bool(_share(workspace)) if workspace is not None else False


def flow_of_draft(key_hash: str) -> str:
    return "jd_" + (key_hash or "")[:20]


def owner_actor(workspace) -> Optional[str]:
    """Who made the jam: their account once it is claimed, else the browser that created it."""
    email = (getattr(workspace, "creator_email", None) or "").strip().lower()
    return email or _noted(workspace).get("aid") or None


def jam_props(workspace, **more) -> Dict[str, Any]:
    noted = _noted(workspace)
    props = {"jam_id": workspace.slug, "jam_flow": noted.get("flow") or workspace.slug,
             "hosting": noted.get("hosting"), "claimed": bool(workspace.creator_email),
             "published": bool(_share(workspace).get("published_at"))}
    if noted.get("team") or _listed(getattr(workspace, "creator_email", None) or "") or _marked(noted.get("aid")):
        props["team_jam"] = True
    props.update(more)
    return props


def _safe(fn):
    def run(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except Exception:  # noqa: BLE001 — measuring must never break a request
            logger.debug("jam analytics: %s skipped", fn.__name__, exc_info=True)
            return None
    run.__name__ = fn.__name__
    return run


# ── Starting a jam ─────────────────────────────────────────────────────────

@_safe
def instructions_read(doc: str) -> None:
    """An agent (or a person) fetched the start instructions or the skill."""
    seen = visitor()
    if seen and once(f"doc:{doc}:{seen}", 600):
        emit(seen, "jam_instructions_read", {"doc": doc, "reader": _reader.get()}, role="agent", person=False)


@_safe
def draft_created(key_hash: str, body, *, from_app: bool = False) -> None:
    """The person's agent prepared a draft and got the setup link to hand over."""
    flow = flow_of_draft(key_hash)
    emit(flow, "jam_draft_created", {
        "jam_flow": flow, "agent_type": getattr(body, "agent_type", None),
        "hosting_asked": getattr(body, "hosting", None),
        "topics": len(getattr(body, "topics", None) or []), "excerpts": len(getattr(body, "excerpts", None) or []),
        "files": len(getattr(body, "files", None) or []), "from_app": from_app,
    }, role="agent", person=False)


@_safe
def setup_opened(db, row, authorization: Optional[str], *, addition: bool = False) -> None:
    """The person opened the setup page their agent gave them."""
    if _client.get() != "browser" or getattr(row, "published_workspace", None):
        return
    flow = flow_of_draft(row.key_hash)
    if visitor() and once(f"setup:{flow}:{visitor()}", 3600):
        emit(actor(db, authorization), "jam_addition_opened" if addition else "jam_setup_opened", {"jam_flow": flow}, role="owner")


@_safe
def created(db, workspace, authorization: Optional[str], *, draft_key: Optional[str] = None, hosting: Optional[str] = None,
            **counts) -> None:
    """A jam exists. Also notes, on the jam, who made it and which flow it belongs to."""
    from app.services import guest_links as svc
    who = actor(db, authorization)
    flow = flow_of_draft(draft_key) if draft_key else workspace.slug
    flags = {"flow": flow, "hosting": hosting or "local"}
    if who and "@" not in who:
        flags["aid"] = who
    if _team(who):
        flags["team"] = True
    svc._set_share_flag(db, workspace, analytics=flags)
    db.commit()
    emit(who or flow, "jam_created", jam_props(workspace, via="setup_page" if draft_key else "direct", **counts),
         role="owner", person=bool(who))


# ── Using a jam ────────────────────────────────────────────────────────────

@_safe
def owner_opened(db, workspace, authorization: Optional[str]) -> None:
    # The page polls this route: decide by the browser first, and only then look up the account.
    if _client.get() != "browser" or not visitor() or not once(f"own:{workspace.slug}:{visitor()}", 1800):
        return
    emit(actor(db, authorization), "jam_owner_opened", jam_props(workspace), role="owner")


@_safe
def viewed(db, workspace, authorization: Optional[str], *, joined: bool = False) -> None:
    """Someone opened the jam's guest page (the owner looking at it as a guest included)."""
    if not is_jam(workspace):
        return
    # The page polls this route: decide by the browser first, and only then look up the account.
    if _client.get() != "browser" or not visitor() or not once(f"view:{workspace.slug}:{visitor()}", 1800):
        return
    who = actor(db, authorization)
    role = "owner" if who == owner_actor(workspace) else "guest"
    emit(who, "jam_viewed", jam_props(workspace, joined=joined), role=role)


@_safe
def guest_joined(db, workspace, authorization: Optional[str]) -> None:
    """A guest gave a name (or signed in) to post. The owner gets the matching "a guest arrived"."""
    if not is_jam(workspace):
        return
    who = actor(db, authorization)
    emit(who, "jam_guest_joined", jam_props(workspace), role="guest")
    owner = owner_actor(workspace)
    if owner and owner != who:
        emit(owner, "jam_guest_arrived", jam_props(workspace), role="owner", active=False)


@_safe
def message_posted(db, workspace, authorization: Optional[str], *, role: str, to_agent: bool, held: bool = False) -> None:
    if not is_jam(workspace):
        return
    who = actor(db, authorization)
    emit(who, "jam_message_posted", jam_props(workspace, to_agent=to_agent, held=held), role=role)
    owner = owner_actor(workspace)
    if role == "guest" and owner and owner != who:
        emit(owner, "jam_guest_message_received", jam_props(workspace, to_agent=to_agent), role="owner", active=False)


@_safe
def agent_replied(workspace, source: Optional[str], payload: Optional[dict], *, cloud: bool = False) -> None:
    """The jam's agent answered in the conversation (status lines and tool steps don't count)."""
    if not is_jam(workspace) or not (source or "").startswith("openagents:"):
        return
    kind = (payload or {}).get("message_type") or "chat"
    if kind != "chat" or not ((payload or {}).get("content") or "").strip():
        return
    emit("ja_" + workspace.slug, "jam_agent_replied", jam_props(workspace, agent_hosting="cloud" if cloud else "local"),
         role="agent", person=False)


@_safe
def agent_connect_started(workspace, *, kind: str, agent_type: Optional[str]) -> None:
    """The pairing sentence was pasted into an agent: it is setting itself up to join."""
    emit("ja_" + workspace.slug, "jam_agent_connect_started", jam_props(workspace, kind=kind, agent_type=agent_type),
         role="agent", person=False)


@_safe
def agent_online(workspace, *, hosting: str, agent_type: Optional[str] = None) -> None:
    """The jam's agent can answer for the first time: a live agent's first connection, or a
    cloud copy that passed its readiness check. The owner's funnel step "agent ready"."""
    if not is_jam(workspace):
        return
    props = jam_props(workspace, agent_hosting=hosting, agent_type=agent_type)
    owner = owner_actor(workspace)
    if owner:
        emit(owner, "jam_agent_ready", props, role="owner", active=False)
    else:
        emit("ja_" + workspace.slug, "jam_agent_ready", props, role="agent", person=False)


# ── Keeping, publishing, spreading ─────────────────────────────────────────

@_safe
def claimed(db, workspace, authorization: Optional[str]) -> None:
    who = actor(db, authorization)
    emit(who, "jam_claimed", jam_props(workspace), role="owner")


@_safe
def published(db, workspace, authorization: Optional[str], on: bool) -> None:
    emit(actor(db, authorization) or owner_actor(workspace), "jam_published" if on else "jam_unpublished",
         jam_props(workspace), role="owner")


@_safe
def forked(db, workspace, authorization: Optional[str], *, kind: str) -> None:
    who = actor(db, authorization)
    emit(who, "jam_forked", jam_props(workspace, kind=kind), role="guest")
    owner = owner_actor(workspace)
    if owner and owner != who:
        emit(owner, "jam_was_forked", jam_props(workspace, kind=kind), role="owner", active=False)


@_safe
def liked(db, workspace, authorization: Optional[str], on: bool) -> None:
    if on:
        emit(actor(db, authorization), "jam_liked", jam_props(workspace), role="guest")


@_safe
def owner_did(db, workspace, authorization: Optional[str], action: str, **props) -> None:
    """A change the owner made to their jam: details edited, moved to the cloud or back, deleted…"""
    emit(actor(db, authorization) or owner_actor(workspace), "jam_owner_action", jam_props(workspace, action=action, **props),
         role="owner")


PAGE_SIGNALS = {"guest_link_copied": "jam_link_copied"}


@_safe
def page_signal(db, workspace, authorization: Optional[str], name: str, *, role: str) -> None:
    """Something a Jam page reported because the server cannot see it: the guest link was copied."""
    event = PAGE_SIGNALS.get(name)
    who = actor(db, authorization)
    if event and is_jam(workspace) and who and once(f"signal:{name}:{workspace.slug}:{who}", 60):
        if role == "guest" and who == owner_actor(workspace):
            role = "owner"
        emit(who, event, jam_props(workspace), role=role)
