# -*- coding: utf-8 -*-
"""
Muted threads — a person can mute a thread for themselves.

The list is one of their personal settings (`muted_threads`, see
`routers/personal_settings`): {"threads": ["<thread name>", ...]}. The web and
desktop apps read it to keep a muted thread out of their unread counts, sounds
and desktop notifications. This module is the server's share: a muted thread
sends that person no phone push for its ordinary activity (messages, finished
turns, errors).

What still gets through, on every surface: a mention of the person by name, a
direct message, and anything waiting on them (approvals). Muting is for noise,
not for things addressed to you.
"""

from sqlalchemy import select

from app.models import PersonalSetting

KEY = "muted_threads"
MAX_THREADS = 2000
# Reasons a muted thread never silences: they are addressed to the person.
ADDRESSED_REASONS = frozenset({"mention", "approval"})


def valid(value) -> bool:
    """Whether `value` is a well-formed muted-threads setting."""
    if not isinstance(value, dict) or set(value) - {"threads"}:
        return False
    threads = value.get("threads")
    return (isinstance(threads, list) and len(threads) <= MAX_THREADS
            and all(isinstance(t, str) and 0 < len(t) <= 300 for t in threads))


def muted_emails(db, workspace_id: str, thread: str, emails) -> set[str]:
    """Which of `emails` (lowercased) have muted `thread` in this workspace."""
    wanted = {e.lower() for e in emails if e}
    if not thread or not wanted:
        return set()
    rows = db.execute(
        select(PersonalSetting.user_email, PersonalSetting.value).where(
            PersonalSetting.workspace_id == str(workspace_id),
            PersonalSetting.key == KEY,
        )
    ).all()
    out = set()
    for email, value in rows:
        key = (email or "").lower()
        if key in wanted and isinstance(value, dict) and thread in (value.get("threads") or []):
            out.add(key)
    return out
