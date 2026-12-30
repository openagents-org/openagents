"""Short-lived browser presence, separate from durable message history."""
import json
import logging
import time
from collections import deque
from threading import Lock

from app import cache

logger = logging.getLogger(__name__)
HEARTBEAT = "workspace.user.heartbeat"
TYPES = {HEARTBEAT, "workspace.user.joined", "workspace.user.left"}
TTL = 60  # Clients refresh every 15s and consider connections stale after 45s.
MAX_EVENTS = 1000
_local = deque(maxlen=MAX_EVENTS)
_lock = Lock()


def _key(workspace_id):
    return f"presence:v1:{workspace_id}"


def record(workspace_id, event):
    # Only the public, workspace-wide presence feed belongs in this snapshot.
    if (event["type"] not in TYPES or event["target"] != "core"
            or event["visibility"] != "network"):
        return
    payload = event["payload"] or {}
    uid = payload.get("user_id") or payload.get("sender_id")
    if not isinstance(uid, str) or not uid:
        return
    # Never retain arbitrary event metadata or message bodies in presence.
    row = {**event, "metadata": {}, "payload": {
        k: payload[k] for k in ("user_id", "user_name", "sender_id", "sender_name", "sender_type")
        if isinstance(payload.get(k), str)
    }}
    key = _key(workspace_id)
    member = json.dumps(row, separators=(",", ":")).encode()
    if len(member) > 8192:
        return
    now = int(time.time() * 1000)
    client = cache._lazy_client()
    if client is not None:
        try:
            with client.pipeline() as pipe:
                pipe.zadd(key, {member: row["timestamp"]})
                pipe.zremrangebyscore(key, "-inf", now - TTL * 1000)
                pipe.zremrangebyrank(key, 0, -MAX_EVENTS - 1)
                pipe.expire(key, TTL)
                pipe.execute()
            return
        except Exception:
            logger.debug("Presence write unavailable", exc_info=True)
    # Single-process self-hosting without Redis, or temporary Redis failure.
    with _lock:
        _local.append((key, row))


def snapshot(workspace_id, limit):
    key = _key(workspace_id)
    cutoff = int(time.time() * 1000) - TTL * 1000
    client = cache._lazy_client()
    rows = None
    if client is not None:
        try:
            rows = [json.loads(raw) for raw in client.zrevrangebyscore(
                key, "+inf", cutoff, start=0, num=MAX_EVENTS)]
        except Exception:
            logger.debug("Presence read unavailable", exc_info=True)
    if rows is None:
        with _lock:
            rows = [row for k, row in reversed(_local) if k == key and row["timestamp"] >= cutoff]
    # Keep the newest event per connection, including leave markers.
    latest = {}
    for row in rows:
        payload = row["payload"]
        latest.setdefault(payload.get("user_id") or payload.get("sender_id"), row)
        if len(latest) >= limit:
            break
    return {"events": list(latest.values()), "has_more": False,
            "oldest_id": None, "newest_id": None}
