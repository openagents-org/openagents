# -*- coding: utf-8 -*-
"""Token usage of agent replies.

An agent's connector puts ``usage`` in the metadata of a final reply when its
CLI reports token counts (Claude Code and Codex today; the rest report
nothing and simply have no rows). ``record_reply_usage`` cleans that value and
keeps one ``token_usage`` row per reply; ``summarize`` sums the rows for the
usage page.

The numbers are the agent's own report from the owner's computer. They are a
record for review, not a meter anyone is billed from.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import TokenUsage

logger = logging.getLogger(__name__)

TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")
MAX_TOKENS = 2_000_000_000
MAX_COST_USD = 100_000.0
RANGES_DAYS = (7, 30, 90)
MAX_ROWS = 50
# Agent types whose connector adapter reports usage today.
REPORTING_AGENT_TYPES = frozenset({"claude", "codex"})


def clean_usage(raw: Any) -> Optional[Dict[str, Any]]:
    """The usage a reply may carry: four non-negative counts, their sum, and
    the cost when one was given. None when there is nothing to count."""
    if not isinstance(raw, dict):
        return None
    usage: Dict[str, Any] = {}
    for field in TOKEN_FIELDS:
        value = raw.get(field)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or value < 0:
            value = 0
        usage[field] = int(min(value, MAX_TOKENS))
    usage["total_tokens"] = sum(usage[field] for field in TOKEN_FIELDS)
    if not usage["total_tokens"]:
        return None
    cost = raw.get("cost_usd")
    if isinstance(cost, (int, float)) and not isinstance(cost, bool) and 0 < cost <= MAX_COST_USD:
        usage["cost_usd"] = round(float(cost), 6)
    return usage


def record_reply_usage(db: Session, workspace_id: str, event) -> None:
    """Clean ``metadata.usage`` on a posted message and keep a row for it.

    Only an agent's final reply in a thread may carry usage: anything else
    (a person's message, a step, a DM) has the key removed, so a number shown
    on a message is always one an agent's connector reported.
    """
    metadata = event.metadata
    if not metadata or "usage" not in metadata:
        return
    payload = event.payload or {}
    usage = clean_usage(metadata.get("usage"))
    is_reply = (
        (event.source or "").startswith("openagents:")
        and (event.target or "").startswith("channel/")
        and (payload.get("message_type") or "chat") == "chat"
    )
    if not usage or not is_reply:
        metadata.pop("usage", None)
        return
    metadata["usage"] = usage
    try:
        if db.get(TokenUsage, event.id) is not None:
            return
        when = datetime.fromtimestamp((event.timestamp or 0) / 1000, tz=timezone.utc) if event.timestamp else datetime.now(timezone.utc)
        model = metadata.get("model")
        db.add(TokenUsage(
            id=event.id,
            workspace_id=str(workspace_id),
            agent_name=event.source[len("openagents:"):],
            channel=event.target[len("channel/"):],
            requester_email=(metadata.get("requester_email") or None),
            model=model[:120] if isinstance(model, str) and model.strip() else None,
            day=when.strftime("%Y-%m-%d"),
            cost_usd=usage.get("cost_usd"),
            created_at=when,
            **{field: usage[field] for field in TOKEN_FIELDS},
            total_tokens=usage["total_tokens"],
        ))
        db.flush()
    except Exception:
        # The reply matters more than its bookkeeping.
        logger.exception("token_usage: could not record usage for %s", event.id)


def _sums():
    return (
        func.count(TokenUsage.id),
        func.coalesce(func.sum(TokenUsage.total_tokens), 0),
        func.coalesce(func.sum(TokenUsage.input_tokens), 0),
        func.coalesce(func.sum(TokenUsage.output_tokens), 0),
        func.coalesce(func.sum(TokenUsage.cache_read_tokens), 0),
        func.coalesce(func.sum(TokenUsage.cache_write_tokens), 0),
        func.sum(TokenUsage.cost_usd),
    )


def _as_dict(row, offset: int = 0) -> Dict[str, Any]:
    replies, total, fresh, output, cache_read, cache_write, cost = row[offset:offset + 7]
    return {
        "replies": int(replies or 0),
        "total_tokens": int(total or 0),
        "input_tokens": int(fresh or 0),
        "output_tokens": int(output or 0),
        "cache_read_tokens": int(cache_read or 0),
        "cache_write_tokens": int(cache_write or 0),
        "cost_usd": round(float(cost), 4) if cost is not None else None,
    }


def day_string(now: datetime, days_ago: int) -> str:
    return (now - timedelta(days=days_ago)).strftime("%Y-%m-%d")


def summarize(db: Session, workspace_id: str, *, days: int, conditions: List[Any],
              now: Optional[datetime] = None) -> Dict[str, Any]:
    """Sums for the last ``days`` UTC days (today included), limited by
    ``conditions`` (who may see which rows), plus the total of the same
    number of days before, for the change against the previous period."""
    now = now or datetime.now(timezone.utc)
    since = day_string(now, days - 1)
    scope = [TokenUsage.workspace_id == str(workspace_id), *conditions]
    window = [*scope, TokenUsage.day >= since]

    totals = _as_dict(db.execute(select(*_sums()).where(*window)).one())
    previous = db.execute(
        select(func.coalesce(func.sum(TokenUsage.total_tokens), 0))
        .where(*scope, TokenUsage.day >= day_string(now, 2 * days - 1), TokenUsage.day < since)
    ).scalar() or 0

    def grouped(*columns, limit: Optional[int] = MAX_ROWS):
        query = (select(*columns, *_sums(), func.max(TokenUsage.created_at)).where(*window)
                 .group_by(*columns).order_by(func.sum(TokenUsage.total_tokens).desc()))
        if limit:
            query = query.limit(limit)
        return db.execute(query).all()

    by_day: Dict[str, Dict[str, int]] = {}
    for day, agent, total in db.execute(
        select(TokenUsage.day, TokenUsage.agent_name, func.sum(TokenUsage.total_tokens))
        .where(*window).group_by(TokenUsage.day, TokenUsage.agent_name)
    ).all():
        by_day.setdefault(day, {})[agent] = int(total or 0)
    daily = []
    for back in range(days - 1, -1, -1):
        day = day_string(now, back)
        agents = by_day.get(day, {})
        daily.append({"date": day, "total_tokens": sum(agents.values()), "agents": agents})

    def last(row) -> Optional[str]:
        value = row[-1]
        return value.isoformat() if value is not None else None

    return {
        "days": days,
        "since": since,
        "totals": totals,
        "previous_total_tokens": int(previous),
        "daily": daily,
        "agents": [{"agent": r[0], **_as_dict(r, 1), "last_at": last(r)}
                   for r in grouped(TokenUsage.agent_name)],
        "models": [{"model": r[0], **_as_dict(r, 1)}
                   for r in grouped(TokenUsage.model, limit=12)],
        "threads": [{"channel": r[0], **_as_dict(r, 1), "last_at": last(r)}
                    for r in grouped(TokenUsage.channel)],
        "people": [{"email": r[0], **_as_dict(r, 1), "last_at": last(r)}
                   for r in grouped(TokenUsage.requester_email)],
    }
