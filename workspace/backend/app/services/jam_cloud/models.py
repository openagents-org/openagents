"""Tables for jam cloud copies. Hosted-only, so they are created at start
(`ensure_tables`) instead of joining the open-source migration chain."""
import logging
import uuid
from datetime import datetime, timezone

from sqlalchemy import BigInteger, Column, DateTime, Index, Integer, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB

from app.database import Base

logger = logging.getLogger(__name__)


def _uuid() -> str:
    return str(uuid.uuid4())


def _now() -> datetime:
    return datetime.now(timezone.utc)


class JamCopy(Base):
    """A jam's agent that runs in the cloud from a pack."""
    __tablename__ = "jam_copies"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(Text, nullable=False)
    channel_name = Column(Text, nullable=False)
    agent_name = Column(Text, nullable=False)
    provider = Column(Text, nullable=False, default="acenta")
    # waiting_for_pack → checking → ready | failed; off = switched off by the owner
    status = Column(Text, nullable=False, default="waiting_for_pack")
    error = Column(Text, nullable=True)
    pack_version = Column(Integer, nullable=True)        # the sealed pack runs use
    workspace_version = Column(Integer, nullable=True)   # the latest saved files (None: none saved yet)
    draft = Column(JSONB, nullable=True)                 # the open pack: {"knowledge", "skills": {name: text}, "selected_skills", "intro", "excerpts"}
    created_by = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now)
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now)

    __table_args__ = (
        UniqueConstraint("workspace_id", "channel_name", "agent_name", name="uq_jam_copy_agent"),
        Index("idx_jam_copy_workspace", "workspace_id"),
    )


class JamPack(Base):
    """One sealed version of a copy's pack (immutable)."""
    __tablename__ = "jam_packs"

    copy_id = Column(Text, primary_key=True)
    version = Column(Integer, primary_key=True)
    object_key = Column(Text, nullable=False)
    bytes = Column(BigInteger, nullable=False)
    sha256 = Column(Text, nullable=False)
    manifest = Column(JSONB, nullable=False)             # what is inside, for the owner page
    created_at = Column(DateTime(timezone=True), default=_now)


class JamWorkspaceVersion(Base):
    """One saved state of a copy's working files."""
    __tablename__ = "jam_workspace_versions"

    copy_id = Column(Text, primary_key=True)
    version = Column(Integer, primary_key=True)
    object_key = Column(Text, nullable=False)
    bytes = Column(BigInteger, nullable=False)
    sha256 = Column(Text, nullable=True)
    run_id = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now)


class JamCopyRun(Base):
    """One request answered (or to be answered) by a copy."""
    __tablename__ = "jam_copy_runs"

    id = Column(Text, primary_key=True, default=_uuid)
    copy_id = Column(Text, nullable=False)
    workspace_id = Column(Text, nullable=False)
    channel_name = Column(Text, nullable=False)
    kind = Column(Text, nullable=False, default="request")   # request | readiness
    trigger_event_id = Column(Text, nullable=True)           # the message that asked: one run per message
    payer_user_id = Column(Text, nullable=True)
    payer_email = Column(Text, nullable=True)
    payer_name = Column(Text, nullable=True)
    # waiting (behind another run in this jam) → starting → queued | running → done | failed | timeout | out_of_credits | cancelled | refused
    state = Column(Text, nullable=False, default="waiting")
    job = Column(JSONB, nullable=True)                       # what to ask, kept only until the run starts
    callback_hash = Column(Text, nullable=True)
    workspace_key = Column(Text, nullable=True)              # where this run saves the files
    cost_micros = Column(BigInteger, nullable=False, default=0)
    trial_micros = Column(BigInteger, nullable=False, default=0)
    usage = Column(JSONB, nullable=True)
    error = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now)
    started_at = Column(DateTime(timezone=True), nullable=True)
    finished_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        UniqueConstraint("copy_id", "trigger_event_id", name="uq_jam_copy_run_trigger"),
        Index("idx_jam_copy_run_copy_state", "copy_id", "state"),
    )


class JamComment(Base):
    """A comment someone left on one of a jam's artifacts. Stays on the artifact for everyone in the jam."""
    __tablename__ = "jam_comments"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(Text, nullable=False)
    channel_name = Column(Text, nullable=False)
    # The artifact, by the name the jam shows it under: a newer version of the file keeps its comments.
    artifact = Column(Text, nullable=False)
    author_kind = Column(Text, nullable=False)           # owner | guest
    guest_id = Column(Text, nullable=True)               # the guest who wrote it (None: the owner)
    author_name = Column(Text, nullable=False)
    body = Column(Text, nullable=False)
    quote = Column(Text, nullable=True)                  # the part of the artifact it is about, in the author's words or a selection
    resolved_at = Column(DateTime(timezone=True), nullable=True)
    resolved_by = Column(Text, nullable=True)
    sent_to = Column(Text, nullable=True)                # the agent it was sent to as a request
    sent_by = Column(Text, nullable=True)
    sent_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now)
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now)

    __table_args__ = (Index("idx_jam_comment_artifact", "workspace_id", "channel_name", "artifact"),)


class JamLike(Base):
    """One signed-in person liked one published jam (services/jam_social)."""
    __tablename__ = "jam_likes"

    workspace_id = Column(Text, primary_key=True)
    user_id = Column(Text, primary_key=True)
    created_at = Column(DateTime(timezone=True), default=_now)

    __table_args__ = (Index("idx_jam_likes_user", "user_id"),)


class JamViewCount(Base):
    """How many times a published jam's page was opened by visitors (services/jam_social)."""
    __tablename__ = "jam_view_counts"

    workspace_id = Column(Text, primary_key=True)
    views = Column(Integer, nullable=False, default=0)
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now)


class JamPublished(Base):
    """A published jam's public name, for its address (/<owner>/<slug>), its owner's profile and
    the feed. An index only: whether a jam *is* public stays in its workspace's settings, and a
    row is kept after unpublishing so the name stays the owner's."""
    __tablename__ = "jam_published"

    workspace_id = Column(Text, primary_key=True)
    channel_name = Column(Text, nullable=False)
    owner_user_id = Column(Text, nullable=False)
    slug = Column(Text, nullable=False)
    old_slugs = Column(JSONB, nullable=True)             # earlier names, which keep forwarding
    token = Column(Text, nullable=False)                 # the guest link the public address opens
    title = Column(Text, nullable=False, default="")
    agent = Column(Text, nullable=False, default="")
    summary = Column(Text, nullable=False, default="")
    published_at = Column(DateTime(timezone=True), nullable=True)   # None: not public now
    forks = Column(Integer, nullable=False, default=0)
    featured_at = Column(DateTime(timezone=True), nullable=True)    # set by the team: first in the feed
    created_at = Column(DateTime(timezone=True), default=_now)
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now)

    __table_args__ = (
        UniqueConstraint("owner_user_id", "slug", name="uq_jam_published_owner_slug"),
        Index("idx_jam_published_listed", "published_at"),
    )


TABLES = [JamCopy.__table__, JamPack.__table__, JamWorkspaceVersion.__table__, JamCopyRun.__table__, JamComment.__table__,
          JamPublished.__table__, JamLike.__table__, JamViewCount.__table__]
_ensured = False


def ensure_tables(db) -> bool:
    """Create the tables once per process (idempotent; another node creating them first is fine).

    False where cloud copies are switched off: nothing is created and nothing should be queried,
    so a server that never enables the feature never gets these tables.
    """
    global _ensured
    if _ensured:
        return True
    from app.config import config
    if not config.JAM_COPIES_ENABLED:
        return False
    try:
        Base.metadata.create_all(bind=db.get_bind(), tables=TABLES, checkfirst=True)
    except Exception:  # raced with another node: the tables exist now
        logger.info("jam cloud: tables already being created elsewhere")
    _ensured = True
    return True
