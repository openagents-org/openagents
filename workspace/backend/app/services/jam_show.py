"""The fast way to a page (hosted): an agent sends a title, gets the page's own link and adds files.

There is no review page before it. The page is private to its owner link until its owner shares
it, so what the review page guarded is guarded here instead: a file is read by the safety check
after it is stored (services/jam_safety), and what the check finds is shown to the owner on the
page, where it also holds the Share step. Topics and the page's agent arrive afterwards.
"""
import logging
import secrets
import threading
from typing import Optional

from sqlalchemy.orm import Session

from app.models import Channel, Workspace
from app.services import guest_links as svc

logger = logging.getLogger(__name__)

FLAG = "page_only"          # in the workspace's share settings: made by /v1/jam/show
SAFETY = "page_safety"      # {file name: [finding, …]}: what the check found, for the owner
DEFAULT_AGENT = "agent"


def is_page(workspace: Optional[Workspace]) -> bool:
    return bool(((getattr(workspace, "settings", None) or {}).get("openagents_share") or {}).get(FLAG))


GUEST_FORK = "guest_fork"   # a published jam forked by someone with no account (services/jam_fork)


def closes_unclaimed(workspace: Optional[Workspace]) -> bool:
    """Made without an account, in a way that closes if nobody signs in to keep it: a page made the fast way, a fork made to try an agent."""
    share = (getattr(workspace, "settings", None) or {}).get("openagents_share") or {}
    return bool(share.get(FLAG) or share.get(GUEST_FORK))


def create(db: Session, *, title: str, agent_name: Optional[str], agent_type: Optional[str], intro: Optional[str], owner) -> dict:
    """Make the page and return its links. Guests' requests need the owner's approval, as for any
    agent that would run on the owner's computer; the owner changes that when they share."""
    from app.routers.guest_links import PublishRequest
    body = PublishRequest(idempotency_key=secrets.token_urlsafe(32), title=title, agent_name=(agent_name or "").strip() or DEFAULT_AGENT,
                          agent_type=agent_type, guest_agent_access="approval", intro=intro)
    result = svc.publish(db, body, owner)
    workspace = db.get(Workspace, result["workspaceId"])
    svc._set_share_flag(db, workspace, **{FLAG: True})
    db.commit()
    _keep_for_agent(db, workspace, body.agent_name, body.agent_type, intro, owner)
    return result


def _keep_for_agent(db: Session, workspace: Workspace, agent_name: str, agent_type: Optional[str], intro: Optional[str], owner) -> None:
    """A place for what the agent knows, so the page's cloud agent can be built from it (start_agent)."""
    try:
        from app.services.jam_cloud import copies
        channel = svc.share_thread(db, workspace)
        if channel is not None and copies.enabled():
            copies.remember_local(db, workspace, channel, agent_name, created_by=(owner.email if owner is not None else None),
                                  knowledge="", intro=intro or "", excerpts=[], agent_type=agent_type)
            db.commit()
    except Exception:
        db.rollback()
        logger.exception("jam show: no place kept for the agent's knowledge in %s", workspace.id)


def wants_agent(db: Session, workspace: Workspace, channel: Channel) -> bool:
    """A page made the fast way whose agent is still only a name, on a server that can run cloud agents."""
    if not is_page(workspace):
        return False
    from app.services.jam_cloud import copies
    if not copies.enabled():
        return False
    copy = copies.for_jam(db, workspace.id, channel.name)
    return copy is None or copies.mode(copy) == copies.LOCAL


def start_agent(db: Session, workspace: Workspace, channel: Channel) -> bool:
    """Put a cloud agent on the page, built from its files, its topics and what the making agent said it knows.
    Called once that agent has sent the topics: the person already has the link, so this runs behind them.
    A failure leaves the page as it was (no agent yet; "Add an agent" still works)."""
    if not wants_agent(db, workspace, channel) or not channel.master_agent:
        return False
    from app.services.jam_cloud import copies
    try:
        copies.move_to_cloud(db, workspace, channel, channel.master_agent, moved_by=workspace.creator_email, notice=False)
        # The page was made asking the owner's approval for each guest request, as for an agent on the owner's
        # computer. A cloud agent holds nothing of the owner's, so guests ask it directly, as on any cloud jam.
        for link in svc.links_for(db, str(workspace.id), channel.name):
            if (link.approval_mode or "none") == "owner":
                link.approval_mode = "none"
        db.commit()
        return True
    except Exception:
        db.rollback()
        logger.exception("jam show: the cloud agent of %s could not be started", workspace.id)
        return False


def expires_at(workspace: Optional[Workspace]):
    """When a jam made without an account closes: JAM_PAGE_DAYS after it was made, unless someone signed in to keep it."""
    from datetime import timedelta, timezone
    from app.config import config
    if not closes_unclaimed(workspace) or workspace.creator_email or config.JAM_PAGE_DAYS <= 0 or workspace.created_at is None:
        return None
    made = workspace.created_at if workspace.created_at.tzinfo else workspace.created_at.replace(tzinfo=timezone.utc)
    return made + timedelta(days=config.JAM_PAGE_DAYS)


def expired(workspace: Optional[Workspace]) -> bool:
    """Closed, not deleted: the files stay stored until a clean-up removes them."""
    when = expires_at(workspace)
    return when is not None and when <= svc._now()


def findings(workspace: Optional[Workspace]) -> list:
    """What the safety check found in the page's files, newest check per file: [{file, findings}]."""
    stored = ((getattr(workspace, "settings", None) or {}).get("openagents_share") or {}).get(SAFETY) or {}
    return [{"file": name, "findings": items} for name, items in sorted(stored.items()) if items]


def held(workspace: Optional[Workspace]) -> bool:
    """A secret (a password, a key) was found in a file: guests can't open the page until it is gone."""
    return is_page(workspace) and any(f.get("secret") for entry in findings(workspace) for f in entry["findings"])


def record_check(db: Session, workspace: Workspace, name: str, data: bytes, kind: str) -> list:
    """Read one stored file with the safety check and keep what it found (an empty list clears it)."""
    from app.services import jam_safety as safety
    found: list = []
    text = safety.text_of_file(data, kind) if len(data) <= safety.MAX_TEXT_FILE_BYTES else None
    if (text or "").strip():
        items = [safety.item(f"file:{name}", f"File {name}", text)]
        verdict = safety.report(items, safety.run(items, None))
        found = [{"type": f.get("type"), "kind": f.get("kind"), "masked": f.get("masked"), "secret": bool(f.get("blocking"))}
                 for entry in verdict.get("checkers") or [] for f in entry.get("findings") or []]
    db.refresh(workspace)   # the check ran for a while: other flags may have changed meanwhile
    stored = dict(((workspace.settings or {}).get("openagents_share") or {}).get(SAFETY) or {})
    if found:
        stored[name] = found[:20]
    else:
        stored.pop(name, None)
    svc._set_share_flag(db, workspace, **{SAFETY: stored})
    db.commit()
    return found


def clear_check(db: Session, workspace: Workspace, name: str) -> None:
    stored = dict(((workspace.settings or {}).get("openagents_share") or {}).get(SAFETY) or {})
    if stored.pop(name, None) is not None:
        svc._set_share_flag(db, workspace, **{SAFETY: stored})


def check_later(workspace_id: str, name: str, data: bytes, kind: str) -> None:
    """Run the check off the request: the agent's upload returns at once."""
    def work():
        from app.database import SessionLocal
        db = SessionLocal()
        try:
            workspace = db.get(Workspace, workspace_id)
            if workspace is not None:
                record_check(db, workspace, name, data, kind)
        except Exception:
            db.rollback()
            logger.exception("jam show: the safety check of %s failed for %s", name, workspace_id)
        finally:
            db.close()
    _spawn(work)


def _spawn(work) -> None:
    threading.Thread(target=work, name="jam-show-safety", daemon=True).start()
