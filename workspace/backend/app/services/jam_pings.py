"""Pinging people in a jam (hosted).

"@Name" in a message, where Name is the jam's owner or one of its guests, is a ping: the
message is for that person. It is recorded on the message (`jam_mentions`), it is never offered
to the agent (unless the message also @mentions an agent), and the person is told outside the
jam by email, at the address they signed in with. The sender never learns that address.

Emails are held back to one per person per jam every few minutes, and every email carries a
link that stops them for that jam. Both are kept in the jam workspace's settings
(`openagents_share.pings`). No table.
"""
import hashlib
import hmac
import html
import logging
import re
import time
from typing import List, Optional

from sqlalchemy import select

from app.models import ThreadGuest
from app.services import guest_links as svc

logger = logging.getLogger(__name__)

MAX_PINGS = 8
EMAIL_EVERY_SECONDS = 300
OWNER = "owner"


def people_in(db, workspace, channel) -> List[dict]:
    """Who can be pinged: the owner and each guest who can still post. [{id, name, kind, email}]."""
    out = [{"id": OWNER, "name": svc.owner_name_for(db, workspace, channel), "kind": "owner",
            "email": (workspace.creator_email or "").strip().lower() or None}]
    link_ids = [l.id for l in svc.links_for(db, str(workspace.id), channel.name)]
    if link_ids:
        for guest in db.execute(select(ThreadGuest).where(ThreadGuest.link_id.in_(link_ids), ThreadGuest.revoked_at.is_(None))).scalars():
            out.append({"id": guest.id, "name": guest.display_name, "kind": "guest", "email": (guest.email or "").strip().lower() or None})
    return out


def find(db, workspace, channel, content: str, sender_id: Optional[str]) -> List[dict]:
    """The people this message pings: [{id, name, kind}], never the sender, never an agent's name."""
    if "@" not in (content or ""):
        return []
    agents = {(p.agent_name or "").lower() for p in (channel.participants or [])}
    found, taken = [], []
    # Longest names first, so "@Sam Lee" is Sam Lee and not Sam.
    for person in sorted(people_in(db, workspace, channel), key=lambda p: -len(p["name"] or "")):
        name = (person["name"] or "").strip()
        if len(name) < 2 or name.lower() in agents or person["id"] == sender_id:
            continue
        match = re.search(r"(?<![\w@.])@" + re.escape(name) + r"(?![\w-])", content, flags=re.IGNORECASE)
        if match is None or any(a <= match.start() < b for a, b in taken) and name.lower() not in {f["name"].lower() for f in found}:
            continue
        taken.append((match.start(), match.end()))
        found.append({"id": person["id"], "name": name, "kind": person["kind"]})
        if len(found) >= MAX_PINGS:
            break
    return found


# ── Telling the person ─────────────────────────────────────────────────────

def _secret() -> bytes:
    import app.config as app_config
    return (app_config.config.WORKSPACE_SESSION_SECRET or "").encode()


def mute_token(workspace_id: str, person_id: str) -> str:
    body = f"{workspace_id}.{person_id}"
    sig = hmac.new(_secret(), ("jam-ping-mute:" + body).encode(), hashlib.sha256).hexdigest()[:32]
    return f"{body}.{sig}"


def read_mute_token(token: str) -> Optional[tuple]:
    parts = (token or "").split(".")
    if len(parts) != 3 or not _secret():
        return None
    workspace_id, person_id, sig = parts
    expected = hmac.new(_secret(), f"jam-ping-mute:{workspace_id}.{person_id}".encode(), hashlib.sha256).hexdigest()[:32]
    return (workspace_id, person_id) if hmac.compare_digest(sig, expected) else None


def _state(workspace) -> dict:
    share = (workspace.settings or {}).get("openagents_share") or {}
    pings = share.get("pings") or {}
    return {"muted": list(pings.get("muted") or []), "sent": dict(pings.get("sent") or {})}


def set_muted(db, workspace, person_id: str, muted: bool) -> None:
    state = _state(workspace)
    names = [p for p in state["muted"] if p != person_id] + ([person_id] if muted else [])
    svc._set_share_flag(db, workspace, pings={**state, "muted": names[-500:]})
    db.commit()


def is_muted(workspace, person_id: str) -> bool:
    return person_id in _state(workspace)["muted"]


def _email_html(sender: str, title: str, text: str, url: str, mute_url: str) -> str:
    snippet = html.escape((text or "").strip()[:600]).replace("\n", "<br>")
    return f"""\
<div style="font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;color:#18181b">
  <h2 style="margin:0 0 16px;font-size:18px">{html.escape(sender)} mentioned you in “{html.escape(title)}”</h2>
  <div style="margin:0 0 24px;padding:12px 14px;border-left:3px solid #d4d4d8;background:#fafafa;font-size:14px;line-height:1.6">{snippet}</div>
  <a href="{html.escape(url)}"
     style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 20px;border-radius:8px">
    Open the jam</a>
  <p style="margin:24px 0 0;font-size:12px;color:#a1a1aa;line-height:1.6">
    You get this because someone mentioned you in an OpenAgents Jam you are part of.
    <a href="{html.escape(mute_url)}" style="color:#71717a">Stop emails from this jam</a>.</p>
</div>"""


def notify(db, workspace, channel, people: List[dict], sender: str, content: str, background_tasks=None) -> int:
    """Email each pinged person (once per few minutes per jam), and file it in the owner's inbox.
    Returns how many emails were queued. Never raises: a ping that can't be mailed is still a message."""
    if not people:
        return 0
    try:
        import app.config as app_config
        from app.services.email import email_configured, send_email
        known = {p["id"]: p for p in people_in(db, workspace, channel)}
        links = [l for l in svc.links_for(db, str(workspace.id), channel.name) if l.revoked_at is None]
        url = svc.guest_url(links[0].token) if links else svc.frontend_base()
        title = channel.title or workspace.name or "a jam"
        state, now, queued, seen = _state(workspace), int(time.time()), 0, set()
        for person in people:
            full = known.get(person["id"])
            email = (full or {}).get("email")
            if person["id"] == OWNER and email:
                try:   # the owner's inbox and phone, as for a request waiting for approval
                    from app.services.notify import notify as file_notification
                    file_notification(db, str(workspace.id), source="system:share", title=f"{sender} mentioned you",
                                      message=(content or "")[:200], channel_name=channel.name, reason="share_mention",
                                      recipient_email=email, kind="share_mention")
                except Exception:
                    logger.exception("jam ping: inbox notification failed")
            if not email or email in seen or person["id"] in state["muted"] or not email_configured():
                continue
            if now - int(state["sent"].get(person["id"]) or 0) < EMAIL_EVERY_SECONDS:
                continue   # they were just told about this jam; the mention is waiting in it
            seen.add(email)
            state["sent"][person["id"]] = now
            mute_url = f"{app_config.config.PUBLIC_API_BASE.rstrip('/')}/v1/jam/pings/mute?t={mute_token(str(workspace.id), person['id'])}"
            subject, body = f"{sender} mentioned you in “{title}”", _email_html(sender, title, content, url, mute_url)
            if background_tasks is not None:
                background_tasks.add_task(send_email, email, subject, body)
            else:
                send_email(email, subject, body)
            queued += 1
        if queued:
            state["sent"] = dict(sorted(state["sent"].items(), key=lambda kv: kv[1])[-500:])
            svc._set_share_flag(db, workspace, pings=state)
        db.commit()
        return queued
    except Exception:
        db.rollback()
        logger.exception("jam ping: notifying failed")
        return 0
