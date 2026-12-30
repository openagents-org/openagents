# -*- coding: utf-8 -*-
"""
mod/persistence — save events to PostgreSQL.

Observe mod (priority 90). Stores every event that passes through the
pipeline into the events table.

Expects context.extra to contain:
  - db: SQLAlchemy Session
  - workspace: Workspace ORM object (for network_id)
"""

import logging
import time
from typing import List, Optional

from app.services.user_presence import HEARTBEAT
from openagents.core.onm_events import Event
from openagents.core.onm_mods import ObserveMod, PipelineContext

logger = logging.getLogger(__name__)


class PersistenceMod(ObserveMod):
    """Persist events to the events table."""
    name = "persistence"
    intercepts: List[str] = []   # Match all events
    priority = 90

    # Event types that are handled by their mods (e.g. heartbeats update
    # workspace_members.last_heartbeat) and don't need a permanent event record.
    _SKIP_PERSIST = frozenset({"network.ping", HEARTBEAT})

    async def process(self, event: Event, context: PipelineContext) -> Optional[Event]:
        if event.type in self._SKIP_PERSIST:
            return None

        from app.models import EventRecord

        db = context.extra.get("db")
        workspace = context.extra.get("workspace")
        if not db or not workspace:
            logger.warning("persistence: no db or workspace in context, skipping")
            return None

        # Stamp the time it is saved: routing can hold an event for seconds,
        # and a timestamp older than events already visible would put it
        # behind cursors that have moved past them.
        event.timestamp = max(event.timestamp or 0, int(time.time() * 1000))
        record = EventRecord(
            id=event.id,
            network_id=workspace.id,
            type=event.type,
            source=event.source,
            target=event.target,
            payload=event.payload,
            metadata_=event.metadata,
            timestamp=event.timestamp,
            visibility=event.visibility if isinstance(event.visibility, str) else event.visibility,
        )
        db.add(record)
        for notice in db.info.pop("notices_after_event", []):
            # A system notice this event caused while being routed (e.g. "the
            # owner doesn't let guests ask X") belongs right after it.
            if notice.timestamp is not None and notice.timestamp <= event.timestamp:
                notice.timestamp = event.timestamp + 1
        db.flush()  # flush, don't commit — the router commits

        if event.type.startswith("workspace.message") and event.target.startswith("channel/"):
            from sqlalchemy import update
            from app.models import Channel

            channel_name = event.target[len("channel/"):]
            db.execute(
                update(Channel)
                .where(
                    Channel.workspace_id == workspace.id,
                    Channel.name == channel_name,
                )
                .values(last_event_at=event.timestamp)
            )
            db.flush()

        return None  # observe mods return value is ignored
