"""Look up one stored event by its ID through the primary key.

Adding workspace/thread/type filters to the SQL lets PostgreSQL pick the
(network_id, type, target, timestamp) index instead of the primary key; it then
walks every message in the thread, which took 27 s on production for a busy
thread whose pages were not cached (2026-12-04). Fetch by ID alone and check
the other fields here instead.
"""
from typing import Optional

from sqlalchemy import select

from app.models import EventRecord


def event_by_id(db, event_id, network_id, *, type: Optional[str] = None,
                target: Optional[str] = None, lock: bool = False) -> Optional[EventRecord]:
    if not isinstance(event_id, str) or not event_id:
        return None
    query = select(EventRecord).where(EventRecord.id == event_id)
    if lock:
        query = query.with_for_update()
    row = db.execute(query).scalar_one_or_none()
    if row is None or str(row.network_id) != str(network_id):
        return None
    if type is not None and row.type != type:
        return None
    if target is not None and row.target != target:
        return None
    return row
