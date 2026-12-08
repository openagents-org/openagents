"""Limits on creating workspaces.

* A signed-in user may own at most MAX_WORKSPACES_PER_USER active workspaces
  they created (0 turns the cap off). Existing workspaces are never touched;
  the cap only blocks creating more.
* Anonymous creation (no sign-in: agents, the CLI) is limited per client IP to
  ANON_WORKSPACES_PER_HOUR per hour (0 turns it off). An automated client
  created ~1,300 anonymous workspaces an hour on openagents.org (2026-12).

The client IP comes from CLIENT_IP_HEADER when set (e.g. ``cf-connecting-ip``
behind Cloudflare), else the first X-Forwarded-For hop, else the socket peer.
Counters live in Redis when configured, otherwise in this process.
"""
import os
import threading
import time
from typing import Optional

from sqlalchemy import func, select

from app import cache
from app.models import Workspace

MAX_WORKSPACES_PER_USER = int(os.environ.get("MAX_WORKSPACES_PER_USER", "30"))
ANON_WORKSPACES_PER_HOUR = int(os.environ.get("ANON_WORKSPACES_PER_HOUR", "10"))
CLIENT_IP_HEADER = os.environ.get("CLIENT_IP_HEADER", "").strip().lower()

_WINDOW = 3600
_local: dict = {}
_lock = threading.Lock()


def client_ip(request) -> str:
    headers = request.headers
    if CLIENT_IP_HEADER and headers.get(CLIENT_IP_HEADER):
        return headers[CLIENT_IP_HEADER].strip()
    forwarded = headers.get("x-forwarded-for", "")
    if forwarded.strip():
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def owned_count(db, email: str) -> int:
    """Active workspaces this person created: what the per-user cap counts."""
    return db.execute(select(func.count()).select_from(Workspace).where(
        func.lower(Workspace.creator_email) == email.lower(), Workspace.status == "active")).scalar_one()


def user_limit_reached(db, email: Optional[str]) -> bool:
    if MAX_WORKSPACES_PER_USER <= 0 or not email:
        return False
    return owned_count(db, email) >= MAX_WORKSPACES_PER_USER


def anonymous_limit_reached(ip: str) -> bool:
    """Count this attempt; True once the IP is over its hourly allowance."""
    if ANON_WORKSPACES_PER_HOUR <= 0:
        return False
    bucket = int(time.time() // _WINDOW)
    key = f"ws-create:anon:{ip}:{bucket}"
    client = cache._lazy_client()
    if client is not None:
        try:
            pipe = client.pipeline()
            pipe.incr(key)
            pipe.expire(key, _WINDOW + 60)
            count = pipe.execute()[0]
            return int(count) > ANON_WORKSPACES_PER_HOUR
        except Exception:
            pass  # Redis trouble must not block creation outright; fall back to this process
    with _lock:
        for stale in [k for k in _local if not k.endswith(f":{bucket}")]:
            _local.pop(stale, None)
        _local[key] = _local.get(key, 0) + 1
        return _local[key] > ANON_WORKSPACES_PER_HOUR
