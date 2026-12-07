"""Taking back a request that is still waiting in a jam agent's queue.

A message sent while the agent is busy waits its turn; the agent reports it with a status line carrying
`queue_id` and the start of the message (`queued_message`). The person who sent it can cancel it until
the agent starts on it. The cancel is a `queue_cancel` message in the thread: the page hides the
cancelled request for everyone, and a launcher-run agent drops it from its queue when it reads it. A
cloud copy's queue lives here, so its waiting run is ended directly (nothing was charged yet).
"""
from typing import Optional

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import EventRecord

CANCEL_PREFIX = "__queue_cancel:"
_LOOKBACK = 300


def queue_id_of(content: Optional[str], metadata: Optional[dict]) -> str:
    """The queue id a `queue_cancel` message names."""
    named = (metadata or {}).get("queue_id")
    if isinstance(named, str) and named:
        return named[:128]
    text = content or ""
    return text[len(CANCEL_PREFIX):].strip()[:128] if text.startswith(CANCEL_PREFIX) else ""


def _reports(db: Session, workspace_id: str, target: str, queue_id: str) -> list:
    return db.execute(select(EventRecord).where(
        EventRecord.network_id == str(workspace_id),
        EventRecord.type == "workspace.message.posted",
        EventRecord.target == target,
        EventRecord.metadata_["queue_id"].as_string() == queue_id,
    ).order_by(EventRecord.timestamp, EventRecord.id)).scalars().all()


def launcher_agent_for(db: Session, workspace_id: str, target: str, queue_id: str) -> Optional[str]:
    """The launcher-run agent holding this queue entry: the only one a cancel is delivered to.

    None for an unknown id and for a cloud agent, which would read the cancel as a request.
    """
    if not queue_id or not (target or "").startswith("channel/"):
        return None
    from app.models import CloudAgentConfig
    for report in _reports(db, workspace_id, target, queue_id):
        source = report.source or ""
        if not source.startswith("openagents:") or not (report.metadata_ or {}).get("queued_message"):
            continue
        name = source[len("openagents:"):]
        cloud = db.execute(select(CloudAgentConfig.id).where(
            CloudAgentConfig.workspace_id == str(workspace_id), CloudAgentConfig.agent_name == name)).first()
        return None if cloud else name
    return None


class QueueError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


def _request_event(db: Session, workspace_id: str, target: str, report: EventRecord) -> Optional[EventRecord]:
    """The person's message a queue report stands for: the latest earlier one that starts with the reported text."""
    snippet = str((report.metadata_ or {}).get("queued_message") or "").strip()
    if not snippet:
        return None
    rows = db.execute(select(EventRecord).where(
        EventRecord.network_id == str(workspace_id),
        EventRecord.type == "workspace.message.posted",
        EventRecord.target == target,
        (EventRecord.timestamp < report.timestamp)
        | ((EventRecord.timestamp == report.timestamp) & (EventRecord.id < report.id)),
    ).order_by(EventRecord.timestamp.desc(), EventRecord.id.desc()).limit(_LOOKBACK)).scalars().all()
    for row in rows:
        payload = row.payload or {}
        if not (row.source or "").startswith("human:") or (payload.get("message_type") or "chat") != "chat":
            continue
        if str(payload.get("content") or "").strip().startswith(snippet):
            return row
    return None


def prepare_cancel(db: Session, workspace, channel, queue_id: str, is_sender) -> bool:
    """Check that this queue entry is waiting and belongs to the caller; end a cloud copy's waiting run.

    `is_sender(event)` says whether the caller wrote that message. Returns False when it was already
    cancelled (nothing more to post), True when the cancel should now be posted to the thread.
    """
    queue_id = (queue_id or "").strip()
    if not queue_id or len(queue_id) > 128:
        raise QueueError(404, "That request isn't in the queue.")
    target = f"channel/{channel.name}"
    reports = _reports(db, workspace.id, target, queue_id)
    report = next((r for r in reports if (r.metadata_ or {}).get("queued_message")), None)
    if report is None:
        raise QueueError(404, "That request isn't in the queue.")

    from app.services.jam_cloud import copies
    run = copies.queued_run(db, workspace.id, channel.name, queue_id)
    request = db.get(EventRecord, run.trigger_event_id) if run is not None else _request_event(db, workspace.id, target, report)
    if request is None or not is_sender(request):
        raise QueueError(403, "Only the person who sent a request can cancel it.")
    if any((r.metadata_ or {}).get("queue_status") == "processed" for r in reports):
        raise QueueError(409, "The agent already started on this request.")
    already = db.execute(select(EventRecord.id).where(
        EventRecord.network_id == str(workspace.id),
        EventRecord.type == "workspace.message.posted",
        EventRecord.target == target,
        EventRecord.payload["message_type"].as_string() == "queue_cancel",
        EventRecord.payload["content"].as_string() == CANCEL_PREFIX + queue_id,
    ).limit(1)).first()
    if already:
        return False
    if run is not None and not copies.cancel_waiting(db, run):
        raise QueueError(409, "The agent already started on this request.")
    return True
