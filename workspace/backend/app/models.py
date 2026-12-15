# -*- coding: utf-8 -*-
"""
Workspace ORM models.

Aligned with the ONM: events table as the core log, plus materialized state
tables for efficient queries.

Uses both Python-side `default=` and PostgreSQL `server_default=` so models
work in SQLite (tests) and PostgreSQL (production).
"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    String,
    CheckConstraint,
    BigInteger,
    Boolean,
    Column,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    PrimaryKeyConstraint,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import relationship

from app.database import Base


def _uuid() -> str:
    return str(uuid.uuid4())


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------------------
# Core event store
# ---------------------------------------------------------------------------

class EventRecord(Base):
    """
    Persisted ONM event. Every interaction is stored as an event row.
    Populated by mod/persistence.
    """
    __tablename__ = "events"

    id = Column(Text, primary_key=True)                     # ULID or UUID
    network_id = Column(UUID(as_uuid=False), nullable=False)  # workspace ID
    type = Column(Text, nullable=False)                      # e.g. "workspace.message.posted"
    source = Column(Text, nullable=False)                    # e.g. "openagents:claude-agent"
    target = Column(Text, nullable=False)                    # e.g. "channel/session-abc"
    payload = Column(JSONB)
    metadata_ = Column("metadata", JSONB, default={})        # underscore to avoid Python keyword
    timestamp = Column(BigInteger, nullable=False)           # unix ms
    visibility = Column(Text, default="channel")
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_events_network_type", "network_id", "type"),
        # JSON ->> expression is PostgreSQL-only; SQLite (tests) skips this index.
        Index("idx_events_routine_history", "network_id", payload["routine_id"].astext, timestamp.desc(),
              postgresql_where=text("source = 'system:routine'")).ddl_if(dialect="postgresql"),
        Index("idx_events_network_target", "network_id", "target"),
        Index("idx_events_network_timestamp", "network_id", "timestamp"),
        Index("idx_events_network_type_target_ts", "network_id", "type", "target", "timestamp"),
        Index("idx_events_channel_latest", "network_id", "target", timestamp.desc(), id.desc(),
              postgresql_where=text("target LIKE 'channel/%'")),
        Index("idx_events_poll_message", "network_id", timestamp.desc(), id.desc(),
              postgresql_where=text("type LIKE 'workspace.message.posted%'")),
        Index("idx_events_poll_control", "network_id", timestamp.desc(), id.desc(),
              postgresql_where=text("type LIKE 'workspace.agent.control%'")),
        Index("idx_events_poll_tool_result", "network_id", timestamp.desc(), id.desc(),
              postgresql_where=text("type LIKE 'workspace.tool_result%'")),
        # The viewer's privacy OR also references visibility. Include it so
        # signed-in reads stay index-only despite the partial predicate.
        Index("idx_events_dm_history", "network_id", "source", "target", timestamp.desc(), id.desc(),
              postgresql_include=["visibility"],
              postgresql_where=text("visibility = 'direct' AND type = 'workspace.message.posted'"),
              sqlite_where=text("visibility = 'direct' AND type = 'workspace.message.posted'")),
        # Growth analytics: human-sent messages over created_at windows.
        Index("idx_events_human_message_created_at", "created_at",
              postgresql_where=text("type = 'workspace.message.posted' AND source LIKE 'human:%'"),
              sqlite_where=text("type = 'workspace.message.posted' AND source LIKE 'human:%'")),
    )


# ---------------------------------------------------------------------------
# Materialized state tables (projections maintained by mods)
# ---------------------------------------------------------------------------

class MessageReaction(Base):
    __tablename__ = "message_reactions"
    event_id = Column(Text, ForeignKey("events.id", ondelete="CASCADE"), primary_key=True)
    user_email = Column(Text, primary_key=True)
    emoji = Column(Text, primary_key=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class Workspace(Base):
    """A workspace = an ONM network."""
    __tablename__ = "workspaces"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    slug = Column(Text, unique=True)
    name = Column(Text, nullable=False)
    creator_email = Column(Text, nullable=True)
    password_hash = Column(Text, nullable=True)
    # When True, human web/mobile access requires a logged-in identity that is
    # a WorkspaceMembership of this workspace (enforced-login, v1.0). When False
    # (the default, and every pre-v1.0 workspace), access falls back to the
    # legacy rules: a valid workspace token, or — if no token is set — open.
    # Agents/daemons always authenticate with the workspace token regardless.
    require_login = Column(Boolean, nullable=False, default=True, server_default=text("TRUE"))
    # Set only for pre-v1.1 ownerless workspaces by the migration. New
    # workspaces never acquire legacy machine privileges automatically.
    legacy_machine_access = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    settings = Column(JSONB, default={})
    status = Column(Text, default="active")
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    last_activity_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    members = relationship("WorkspaceMember", back_populates="workspace", cascade="all, delete-orphan")
    channels = relationship("Channel", back_populates="workspace", cascade="all, delete-orphan")
    invitations = relationship("Invitation", back_populates="workspace", cascade="all, delete-orphan")
    collaborators = relationship("WorkspaceCollaborator", back_populates="workspace", cascade="all, delete-orphan", lazy="selectin")
    memberships = relationship("WorkspaceMembership", back_populates="workspace", cascade="all, delete-orphan")
    nodes = relationship("Node", back_populates="workspace", cascade="all, delete-orphan")

    # Sign-in looks up legacy-owned workspaces by lower(creator_email) (migration 095).
    __table_args__ = (Index("idx_workspaces_creator_email_lower", func.lower(creator_email)),)


class WorkspaceMember(Base):
    """Agent membership in a workspace (network membership)."""
    __tablename__ = "workspace_members"

    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)
    # Free-form label shown in UIs (any script, incl. CJK); agent_name stays
    # the ASCII identity used for mentions, routing and storage keys.
    display_name = Column(Text, nullable=True)
    role = Column(Text, default="member")           # master | member | observer
    agent_type = Column(Text, nullable=True)          # "claude", "openclaw", etc.
    server_host = Column(Text, nullable=True)          # hostname/IP where agent runs
    # The device the agent runs on, stamped at join time when the join was
    # authenticated with that node's token. Nullable: cloud agents and
    # manual-token joins have no node.
    node_id = Column(UUID(as_uuid=False), ForeignKey("nodes.id", ondelete="SET NULL"), nullable=True)
    working_dir = Column(Text, nullable=True)          # working directory on the server
    description = Column(Text, nullable=True)           # user-provided description of agent's role/capabilities
    enabled_skills = Column(JSONB, nullable=True)      # {"files": true, "browser": false, ...} — null = all defaults
    model = Column(Text, nullable=True)                  # user-picked model id; null = agent's own default
    status = Column(Text, default="offline")         # online | offline
    last_heartbeat = Column(DateTime(timezone=True), nullable=True)
    joined_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    # What the connected client says it can do, refreshed on every join, e.g.
    # ["guest_turns"]: it runs a shared-thread guest's turn read-only. A client
    # that never says so is never handed a guest's request.
    capabilities = Column(JSONB, nullable=True)
    # Opaque token assigned on each /v1/join. Subsequent heartbeats and
    # message posts must carry this id; a newer join rotates it so any
    # stale client (e.g. ghost adapter, second daemon on same config)
    # posting with the old id gets rejected and stops.
    session_id = Column(Text, nullable=True)
    session_started_at = Column(DateTime(timezone=True), nullable=True)

    # ── v1.1: ownership + sharing ─────────────────────────────────────────
    # The person who owns (teaches, funds, answers for) this agent. NULL on
    # legacy rows = the workspace's agent, nobody in particular.
    owner_email = Column(Text, nullable=True)
    # "team"     → legacy mirror of an explicit everyone grant
    # "personal" → private by default; owner can grant access to people/groups
    visibility = Column(Text, nullable=False, default="personal", server_default=text("'personal'"))
    # Specialist profile shown in the team agent directory.
    purpose = Column(Text, nullable=True)
    example_requests = Column(JSONB, nullable=True)          # ["Deploy X to HyperPod", ...]
    required_inputs = Column(Text, nullable=True)
    # The reviewed, reusable instruction set a *teammate's* request may use.
    # Kept apart from the owner's private teaching history on purpose.
    shared_instructions = Column(Text, nullable=True)
    allowed_knowledge = Column(JSONB, nullable=True)         # [knowledge slug, ...]
    # Whose credits/runtime a shared request spends: "owner" | "workspace" | "requester"
    cost_owner = Column(Text, nullable=True)
    request_approver_email = Column(Text, nullable=True)
    # Live detail reported by the connector on heartbeat (v1.1 M3).
    presence_state = Column(Text, nullable=True)             # idle | working | NULL
    busy_channels = Column(JSONB, nullable=True)             # [channel_name, ...]
    queue_depth = Column(Integer, nullable=False, default=0, server_default=text("0"))

    workspace = relationship("Workspace", back_populates="members")

    __table_args__ = (
        PrimaryKeyConstraint("workspace_id", "agent_name"),
        Index("idx_workspace_members_owner", "workspace_id", "owner_email"),
    )


class AgentService(Base):
    """A separately shared offering backed by an owner's private agent."""
    __tablename__ = "agent_services"
    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)
    owner_email = Column(Text, nullable=False)
    name = Column(Text, nullable=False)
    description = Column(Text, nullable=False, default="", server_default="")
    instructions = Column(Text, nullable=False, default="", server_default="")
    example_requests = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    required_inputs = Column(Text, nullable=True)
    allowed_knowledge = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    request_approver_email = Column(Text, nullable=True)
    cost_owner = Column(Text, nullable=False, default="owner", server_default="owner")
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    __table_args__ = (Index("idx_agent_services_workspace", "workspace_id"),)


class Channel(Base):
    """A channel = session / thread (named event stream)."""
    __tablename__ = "channels"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    name = Column(Text, nullable=False)              # e.g. "session-{uuid}"
    service_id = Column(Text, ForeignKey("agent_services.id", ondelete="SET NULL"), nullable=True)
    icon = Column(Text, nullable=True)
    pinned_artifact = Column(JSONB, nullable=True)  # {kind: file|knowledge|browser, id}
    title = Column(Text, nullable=True)
    title_manually_set = Column(Boolean, default=False, server_default=text("FALSE"))
    created_by = Column(Text, nullable=True)
    master_agent = Column(Text, nullable=True)       # per-channel master
    resume_from = Column(Text, nullable=True)         # channel name to resume context from
    # Thread fork lineage: the source thread's name and the last message copied.
    forked_from = Column(Text, nullable=True)
    forked_at_event_id = Column(Text, nullable=True)
    # Multi-agent collaboration mode for this thread:
    #   "dynamic"  → LLM router picks next speaker (generic prompt) [default]
    #   "master"   → deterministic star: humans + sub-agents route to the
    #                master; the master delegates via @mention
    #   "workflow" → a structured Workflow template drives the thread step by
    #                step (see workflow_id + the workflow_runs table)
    orchestration_mode = Column(Text, nullable=False, server_default=text("'dynamic'"))
    # Whether conversation messages may proactively wake agents.
    response_mode = Column(Text, nullable=False, default="proactive", server_default=text("'proactive'"))
    # Legacy free-text collaboration plan — superseded by structured workflows
    # (kept for backward compat; no longer authored in the UI).
    orchestration_instruction = Column(Text, nullable=True)
    # Structured workflow selected for this thread ("workflow" mode). The live
    # run lives in workflow_runs, keyed by this channel's name.
    workflow_id = Column(Text, nullable=True)
    status = Column(Text, default="active")           # active | archived | deleted
    # A shared browsing label only; routing, privacy, and membership are unchanged.
    is_channel = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    starred = Column(Boolean, default=False, server_default=text("FALSE"))
    last_event_at = Column(BigInteger, nullable=True)
    # ── v1.1: privacy / ownership (permission model, migration 055) ────
    # "public"  → every collaborator (guests included) may read and self-join
    # "private" → owner + participants (channel_human_members / channel_members)
    #             + resource_grants. "workspace" is accepted as an input alias
    #             for "public" forever; stored and emitted as "public".
    # Model default stays "public" for system-created threads (seed sessions,
    # bridged channels, routine/task threads); the create handler applies the
    # private-by-default rule when an identified human creates the thread.
    visibility = Column(Text, nullable=False, default="public", server_default=text("'public'"))
    # The human who owns the thread (NULL = owned by the workspace).
    owner_email = Column(Text, nullable=True)
    # Owner-controlled switch: may participants add people themselves?
    participants_can_invite = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    members_can_add_agents = Column(Boolean, nullable=False, default=True, server_default=text("TRUE"))
    # Who directs the work in a shared thread. Other humans' un-mentioned
    # messages are information, not instructions (v1.1 M5).
    director_email = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    workspace = relationship("Workspace", back_populates="channels")
    participants = relationship("ChannelMember", back_populates="channel", cascade="all, delete-orphan", lazy="selectin")

    __table_args__ = (
        Index("uq_channels_ws_name", "workspace_id", "name", unique=True),
        # Serves /v1/discover's `WHERE workspace_id = ? AND status != 'deleted'`.
        Index("idx_channels_workspace_status", "workspace_id", "status"),
        # Serves the timer-loop auto-archive scan
        # (`status = 'active' AND last_event_at < cutoff`).
        Index("idx_channels_status_last_event", "status", "last_event_at"),
        Index("idx_channels_workspace_visibility", "workspace_id", "visibility"),
    )


class ChannelMember(Base):
    """Per-channel participant (per-thread membership)."""
    __tablename__ = "channel_members"

    channel_id = Column(UUID(as_uuid=False), ForeignKey("channels.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)

    channel = relationship("Channel", back_populates="participants")

    __table_args__ = (
        PrimaryKeyConstraint("channel_id", "agent_name"),
    )


class ChannelAgentSharing(Base):
    """An owner's opt-in to share their agents with the current thread roster."""
    __tablename__ = "channel_agent_sharing"

    channel_id = Column(UUID(as_uuid=False), ForeignKey("channels.id", ondelete="CASCADE"), primary_key=True)
    owner_email = Column(Text, primary_key=True)
    enabled = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    mode = Column(Text, nullable=False, default="no", server_default="no")


class ChannelHumanMember(Base):
    """Per-channel human participant — Slack-style thread membership.

    Lives alongside `ChannelMember` (agents only) rather than mixing
    `agent_name` + `user_email` into one row, which would muddy the
    existing agent routing queries. Auto-populated by the workspace mod
    on first human post in a channel; consulted by `services/push.py` to
    decide whose devices get a banner for non-mention chat messages.
    Mentions still wake the mentioned human regardless of membership.
    """
    __tablename__ = "channel_human_members"

    channel_id = Column(UUID(as_uuid=False), ForeignKey("channels.id", ondelete="CASCADE"), nullable=False)
    user_email = Column(Text, nullable=False)               # normalized lowercase
    joined_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        PrimaryKeyConstraint("channel_id", "user_email"),
        Index("idx_channel_human_members_email", "user_email"),
    )


class Invitation(Base):
    """Workspace invitation."""
    __tablename__ = "invitations"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    target_agent = Column(Text, nullable=False)
    invite_token = Column(Text, nullable=False, unique=True)
    status = Column(Text, default="pending")         # pending | accepted | rejected | expired
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    expires_at = Column(DateTime(timezone=True), nullable=False)

    workspace = relationship("Workspace", back_populates="invitations")


class WorkspaceCollaborator(Base):
    """Email-based workspace access (human collaborators)."""
    __tablename__ = "workspace_collaborators"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    email = Column(Text, nullable=False)                # normalized lowercase
    role = Column(Text, default="editor")               # editor | viewer
    added_by = Column(Text, nullable=True)              # email of who added
    added_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    # Google `displayName` captured the first time the human posted in
    # this workspace. Mention picker shows it; push.py uses it (along
    # with the email local-part) to resolve "@bary" → device tokens.
    display_name = Column(Text, nullable=True)

    workspace = relationship("Workspace", back_populates="collaborators")

    __table_args__ = (
        UniqueConstraint("workspace_id", "email", name="uq_collaborator_workspace_email"),
        Index("idx_collaborators_workspace", "workspace_id"),
        Index("idx_collaborators_email", "email"),
    )


# ---------------------------------------------------------------------------
# Human identity & workspace membership (enforced-login, v1.0)
# ---------------------------------------------------------------------------

class User(Base):
    """A human end-user identity, resolved from a verified login-provider ID
    token (Google via Firebase, or Sign in with Apple).

    Distinct from `WorkspaceMember` (agents, keyed by agent_name) and the legacy
    email-only `WorkspaceCollaborator` ACL. A user's access to a workspace is
    expressed by `WorkspaceMembership` rows. Rows are created/refreshed lazily
    on login; pre-v1.0 email-keyed access (`Workspace.creator_email` and
    collaborator rows) is reconciled into memberships the first time the
    matching user signs in, so existing users keep their workspaces with no
    data migration.
    """
    __tablename__ = "users"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    email = Column(Text, nullable=False)                 # normalized lowercase
    firebase_uid = Column(Text, nullable=True)           # Google/Firebase `uid` claim
    apple_sub = Column(Text, nullable=True)              # Sign in with Apple `sub` claim
    display_name = Column(Text, nullable=True)
    # Profile picture: a user-set photo or the verified provider's default.
    # Uploaded images are downscaled client-side to a small data:image URL.
    avatar_url = Column(Text, nullable=True)
    # Has this account dismissed the first-run welcome? Per-account (not
    # per-device) so mobile onboarding shows exactly once across devices.
    welcome_seen = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    # Stamped the first time a verified identity token is seen (Google/Apple
    # sign-in, or an email/password account that confirmed its address).
    # Gates API-credit minting/grants — never cleared once set.
    email_verified_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    last_login_at = Column(DateTime(timezone=True), nullable=True)

    memberships = relationship("WorkspaceMembership", back_populates="user", cascade="all, delete-orphan")

    __table_args__ = (
        UniqueConstraint("email", name="uq_users_email"),
    )


class PublicProfile(Base):
    __tablename__ = "public_profiles"

    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    handle = Column(String(28), nullable=False)
    bio = Column(String(160), nullable=False, default="", server_default="")
    is_public = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    claimed_at = Column(DateTime(timezone=True), nullable=False, default=_now, server_default=text("NOW()"))
    # Set when the one allowed handle change is used; the change window closes then.
    handle_changed_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        UniqueConstraint("handle", name="uq_public_profiles_handle"),
        CheckConstraint("handle = lower(handle)", name="ck_public_profiles_handle_lowercase"),
    )


class ProfileLink(Base):
    """An account's profile page at a random address (/u/~<public_id>), shown unless hidden.

    Created the first time the page is needed. Once a handle is claimed the
    random address redirects to /u/<handle>; hidden applies to both.
    """
    __tablename__ = "profile_links"

    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    public_id = Column(String(16), nullable=False)
    hidden = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    created_at = Column(DateTime(timezone=True), nullable=False, default=_now, server_default=text("NOW()"))
    # A longer description than the bio, and addresses of the person's other
    # accounts ({"github": "https://github.com/…"}; see services/profile_links.py).
    # Here, not on public_profiles, so a page without a handle can carry them.
    about = Column(Text, nullable=True)
    links = Column(JSONB, nullable=True)

    __table_args__ = (UniqueConstraint("public_id", name="uq_profile_links_public_id"),)


class ProfileHandlePrompt(Base):
    """An account that answered "Not now" to the choose-a-handle prompt."""
    __tablename__ = "profile_handle_prompts"

    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    dismissed_at = Column(DateTime(timezone=True), nullable=False, default=_now, server_default=text("NOW()"))


class ProfileHandleHold(Base):
    """A handle given up by a change, kept from other accounts until held_until."""
    __tablename__ = "profile_handle_holds"

    handle = Column(String(28), primary_key=True)
    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    held_until = Column(DateTime(timezone=True), nullable=False)


class WorkspaceMembership(Base):
    """A human user's membership of a workspace, with role.

    The v1.0 replacement for the "owner = `Workspace.creator_email` string" +
    editor/viewer `WorkspaceCollaborator` split. Roles, highest to lowest:
    `owner` | `admin` | `member` | `viewer`. `viewer` is read-only and cannot
    interact with agents — the role is modeled now; its enforcement is deferred.
    """
    __tablename__ = "workspace_memberships"

    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    role = Column(Text, nullable=False, default="member", server_default=text("'member'"))  # owner | admin | member | viewer
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    workspace = relationship("Workspace", back_populates="memberships")
    user = relationship("User", back_populates="memberships")

    __table_args__ = (
        PrimaryKeyConstraint("workspace_id", "user_id"),
        # The composite PK indexes (workspace_id, ...) for "members of a
        # workspace"; this serves the reverse "workspaces for a user" lookup.
        Index("idx_memberships_user", "user_id"),
    )


class WorkspaceInvite(Base):
    """A tokenized invitation link for a human to join a workspace.

    Unlike the workspace token (a machine credential), an invite link carries
    only this random token — accepting requires the invitee to sign in, and
    grants at most `role`. Two shapes share the table:
      - email-bound (`email` set): accept only with a matching signed-in email;
        consumed on first accept (`accepted_at`). Created by invite-by-email,
        which also sends the link by email.
      - open link (`email` NULL): anyone with the link who signs in may join
        until the link expires or is revoked; `accepted_at` records the last
        accept but does not consume it.
    """
    __tablename__ = "workspace_invites"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    token = Column(Text, nullable=False, unique=True)   # secrets.token_urlsafe(32)
    email = Column(Text, nullable=True)                 # normalized lowercase; NULL = open link
    role = Column(Text, nullable=False, default="member", server_default=text("'member'"))  # admin | member | viewer
    created_by = Column(Text, nullable=True)            # inviter's email (NULL for token/machine callers)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    expires_at = Column(DateTime(timezone=True), nullable=False)
    accepted_at = Column(DateTime(timezone=True), nullable=True)
    accepted_by = Column(Text, nullable=True)           # email that (last) accepted
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    # v1.1: where the invitee lands after accepting — the agent, thread or
    # task that motivated the invitation. NULL = the workspace home.
    target_kind = Column(Text, nullable=True)           # agent | channel | task
    target_id = Column(Text, nullable=True)             # agent_name | channel name | task id
    note = Column(Text, nullable=True)                  # inviter's one-liner ("use @deploy-bot for HyperPod endpoints")

    workspace = relationship("Workspace")

    __table_args__ = (
        Index("idx_workspace_invites_workspace", "workspace_id"),
    )


# ---------------------------------------------------------------------------
# Nodes — a connected device/daemon (launcher host), independent of agents
# ---------------------------------------------------------------------------

class Node(Base):
    """A device running the OpenAgents launcher daemon, connected to a workspace.

    A node is registered before (and independently of) any agent, so the
    workspace can show "this laptop/server is connected" as an early onboarding
    win. Agents (`WorkspaceMember`) run ON a node; a node can host many agents or
    none. Liveness is by `last_heartbeat` freshness (like agents), not the
    persisted `status` column.
    """
    __tablename__ = "nodes"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    # New connections have a human owner; migrated anonymous workspaces can
    # keep an unowned connection until the workspace is securely claimed.
    owner_email = Column(Text, nullable=True, index=True)
    # Existing launchers may still use the shared workspace credential.
    # New connections remain restricted to their own per-device token.
    legacy_workspace_token = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    node_key = Column(Text, nullable=False)             # stable device id generated by the launcher
    # Per-node machine credential, minted at pairing redeem and REUSED on
    # re-pair (so running agents never blip). Deleting the row is real
    # revocation. Stored raw for parity with workspaces.password_hash; hashing
    # both is a later hardening pass.
    token = Column(Text, nullable=True, unique=True, index=True)
    # A limited connection (OpenAgents Share: an agent a guest brought into a
    # jam): it may only run scope_agent and only in the thread scope_channel —
    # join, heartbeat, read that thread, post there as that agent. NULL = the
    # usual full device connection.
    scope_channel = Column(Text, nullable=True)
    scope_agent = Column(Text, nullable=True)
    name = Column(Text, nullable=True)                  # display name (defaults to hostname)
    hostname = Column(Text, nullable=True)
    device_type = Column(Text, default="unknown")       # server | laptop | desktop | unknown
    os = Column(Text, nullable=True)                    # e.g. "darwin", "linux", "win32"
    launcher_version = Column(Text, nullable=True)
    status = Column(Text, default="offline")            # online | offline
    last_heartbeat = Column(DateTime(timezone=True), nullable=True)
    # Roster of agents the daemon reports it is hosting, e.g.
    # [{"name": "...", "type": "claude", "status": "running"}]. Refreshed each
    # heartbeat so the workspace can list/manage a node's agents remotely.
    agents = Column(JSONB, default=list)
    # Per-agent-type runtime detection reported by the daemon, e.g.
    # [{"type": "claude", "installed": true, "ready": true, "version": "1.2.3",
    #   "reason": "ready", "message": "Logged in"}]. Powers the "Add agent"
    # gallery (what's installed / logged-in on this device).
    runtimes = Column(JSONB, default=list)
    # Filesystem hint for the working-directory picker: the device's home dir,
    # its immediate subfolders, and roots/drives, refreshed each heartbeat, e.g.
    # {"home": "C:\\Users\\me", "dirs": ["projects"], "roots": ["C:\\", "D:\\"]}.
    fs = Column(JSONB, default=dict)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    workspace = relationship("Workspace", back_populates="nodes")

    __table_args__ = (
        UniqueConstraint("workspace_id", "node_key", "owner_email", name="uq_node_workspace_key_owner"),
        Index("idx_nodes_workspace", "workspace_id"),
    )


class NodePairingCode(Base):
    """A short-lived, single-use code that pairs a device to a workspace.

    Generated by an owner/admin in the workspace UI; the launcher redeems it to
    obtain the workspace token and register a Node — so the user types one short
    code instead of copy-pasting the workspace id + token.
    """
    __tablename__ = "node_pairing_codes"

    code = Column(Text, primary_key=True)               # normalized (uppercase, no dashes)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    created_by = Column(Text, nullable=True)            # email of the creator
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    expires_at = Column(DateTime(timezone=True), nullable=False)
    redeemed_at = Column(DateTime(timezone=True), nullable=True)
    node_id = Column(UUID(as_uuid=False), nullable=True)  # set on successful redeem

    __table_args__ = (
        Index("idx_pairing_workspace", "workspace_id"),
    )


class NodeCommand(Base):
    """A remote agent-management command queued for a node's daemon.

    The node isn't directly reachable (it's behind NAT), so the workspace can't
    call it — instead an owner/admin enqueues a command here; the daemon picks it
    up on its next heartbeat, runs it locally (create/start/stop/remove an
    agent), and posts the result back. `command`/`result` are free-form JSON.
    """
    __tablename__ = "node_commands"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    node_id = Column(UUID(as_uuid=False), ForeignKey("nodes.id", ondelete="CASCADE"), nullable=False)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    action = Column(Text, nullable=False)               # create_agent | start_agent | stop_agent | remove_agent
    command = Column(JSONB, default=dict)               # action args (may hold secrets briefly)
    status = Column(Text, default="pending")            # pending | running | done | error
    result = Column(JSONB, nullable=True)               # {ok, message, ...} — never contains secrets
    created_by = Column(Text, nullable=True)            # email of the requester
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    delivered_at = Column(DateTime(timezone=True), nullable=True)
    finished_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        Index("idx_node_commands_node_status", "node_id", "status"),
    )


# ---------------------------------------------------------------------------
# Shared knowledge base
# ---------------------------------------------------------------------------

class KnowledgeFolder(Base):
    """Shared organization only; visibility remains on each knowledge entry."""
    __tablename__ = "knowledge_folders"
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), primary_key=True)
    path = Column(Text, primary_key=True)


class KnowledgeEntry(Base):
    """A knowledge base entry — workspace-global markdown document."""
    __tablename__ = "knowledge_entries"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    folder_path = Column(Text, nullable=False, default="", server_default="")
    slug = Column(Text, nullable=False)
    title = Column(Text, nullable=False)
    description = Column(Text, nullable=True)
    storage_key = Column(Text, nullable=True)
    content_size = Column(Integer, nullable=True)
    created_by = Column(Text, nullable=False)
    updated_by = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="active")
    # ── permission model (055): "human:<email>" | "openagents:<agent>";
    # visibility "private" (owner + grants) | "public" (every collaborator).
    owner = Column(Text, nullable=True)
    visibility = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "slug", name="uq_knowledge_workspace_slug"),
        Index("idx_knowledge_workspace_status", "workspace_id", "status"),
    )


# ---------------------------------------------------------------------------
# Shared file storage
# ---------------------------------------------------------------------------

class FileRecord(Base):
    """Metadata for a file stored in the workspace."""
    __tablename__ = "files"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    filename = Column(Text, nullable=False)
    content_type = Column(Text, nullable=False, default="application/octet-stream")
    size = Column(Integer, nullable=False)
    storage_key = Column(Text, nullable=False)
    uploaded_by = Column(Text, nullable=False)        # "human:user" or "openagents:agent-name"
    channel_name = Column(Text, nullable=True)         # optional channel context
    status = Column(Text, nullable=False, default="active")  # active | deleted
    # ── permission model (055): "human:<email>" | "openagents:<agent>";
    # visibility "private" | "public" | NULL = inherit from channel_name.
    owner = Column(Text, nullable=True)
    visibility = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    # Trash. A deleted record keeps its bytes until it's purged; these three
    # columns are what turn "status = deleted" into something restorable.
    #   deleted_at  when it went to the trash (and what an expiry sweep reads)
    #   trash_id    one delete action — deleting a folder trashes N records
    #               that must come back, or be purged, together
    #   trash_path  what the user deleted: a file's path, or a folder's
    # All nullable: records deleted before trash existed simply have none.
    deleted_at = Column(DateTime(timezone=True), nullable=True)
    trash_id = Column(Text, nullable=True)
    trash_path = Column(Text, nullable=True)

    __table_args__ = (
        Index("idx_files_workspace_status", "workspace_id", "status"),
        Index("idx_files_trash", "workspace_id", "trash_id"),
    )


class PublicShare(Base):
    """An "anyone with the link" public link to a snapshot of one artifact.

    Opening /share/artifact/<token> needs no sign-in and no workspace
    membership. What it serves is a copy taken when the link was made (or last
    refreshed), never the live artifact, so later edits — an agent rewriting
    the file — do not reach the public until a person shares again.

    ``resource_kind`` is "file" or "knowledge"; a web project is a file. An
    artifact has at most one live link: refreshing keeps the token and
    replaces the snapshot; revoking stamps revoked_at, and sharing again mints
    a new token, so an old link never comes back to life. ``assets`` holds the
    images a shared markdown document embeds, copied with it.
    """
    __tablename__ = "public_shares"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    resource_kind = Column(Text, nullable=False)
    resource_id = Column(Text, nullable=False)
    token = Column(Text, unique=True, nullable=False)
    created_by = Column(Text, nullable=False)          # "human:<email>"
    approval_id = Column(Text, nullable=True)          # set when an agent asked and a person approved
    title = Column(Text, nullable=False)
    content_type = Column(Text, nullable=True)
    size = Column(BigInteger, nullable=True)
    storage_key = Column(Text, nullable=False)         # the snapshot, not the artifact's own object
    assets = Column(JSONB, nullable=True)
    entrypoint = Column(Text, nullable=True)          # the page an HTML file or web project opens on
    expires_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    snapshot_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    revoked_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        Index("idx_public_shares_resource", "resource_kind", "resource_id"),
        # At most one live link per artifact, even when two creates race.
        Index(
            "uq_public_shares_live", "resource_kind", "resource_id", unique=True,
            postgresql_where=text("revoked_at IS NULL"),
            sqlite_where=text("revoked_at IS NULL"),
        ),
    )


class ThreadGuestLink(Base):
    """A link that lets anyone holding it into ONE thread as a guest.

    Made by OpenAgents Share: a person shares an agent from their own coding
    session, and the people they send the link to read that thread and post
    in it without an account. A guest sees nothing else in the workspace.

    ``token`` is the secret in the URL (/jam/<token>). It is kept so
    the owner can copy the link again. ``expires_at`` NULL means the link never
    expires (the owner's choice, and the default); revoking stamps
    ``revoked_at`` and is final. ``publish_key_hash`` makes a retried publish
    return the same workspace, thread and link instead of a second copy.
    ``post_window_*`` is a coarse per-link posting budget, so a leaked link
    cannot flood the owner's agent.
    """
    __tablename__ = "thread_guest_links"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False)
    token = Column(Text, unique=True, nullable=False)
    created_by = Column(Text, nullable=False)          # "human:<email>" or "share:anonymous"
    owner_name = Column(Text, nullable=True)           # how guests see the person who shared
    can_post = Column(Boolean, nullable=False, default=True, server_default=text("TRUE"))
    # "none": a guest's request to the agent runs at once. "owner": it waits
    # until the owner approves it (ThreadGuestRequest).
    approval_mode = Column(Text, nullable=False, default="none", server_default=text("'none'"))
    # Like Google Docs: "link" — anyone with the link; "invited" — only people
    # signed in with one of invited_emails (lowercased).
    access = Column(Text, nullable=False, default="link", server_default=text("'link'"))
    # Guests may bring their own agents into the jam (limited connections).
    allow_guest_agents = Column(Boolean, nullable=False, default=True, server_default=text("TRUE"))
    invited_emails = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    publish_key_hash = Column(Text, unique=True, nullable=True)
    expires_at = Column(DateTime(timezone=True), nullable=True)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    post_window_started_at = Column(DateTime(timezone=True), nullable=True)
    post_window_count = Column(Integer, nullable=False, default=0, server_default=text("0"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_thread_guest_links_channel", "workspace_id", "channel_name"),
    )


class ThreadGuestRequest(Base):
    """A guest's request to a thread's agent, waiting for the owner's decision.

    Only links with approval_mode "owner" make these. The guest's message is
    stored (and shown) at once but held from the agent; approving re-posts it
    for the agent (``released_event_id``), declining tells the guest.
    """
    __tablename__ = "thread_guest_requests"

    id = Column(Text, primary_key=True, default=_uuid)
    link_id = Column(Text, ForeignKey("thread_guest_links.id", ondelete="CASCADE"), nullable=False)
    guest_id = Column(Text, nullable=False)
    event_id = Column(Text, nullable=False)
    status = Column(Text, nullable=False, default="pending")   # pending | approved | declined
    decided_by = Column(Text, nullable=True)
    decided_at = Column(DateTime(timezone=True), nullable=True)
    released_event_id = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_thread_guest_requests_link", "link_id", "status"),
    )


class ThreadGuest(Base):
    """One person who opened a thread link and chose a display name.

    The browser keeps ``session`` (returned once); only its SHA-256 is stored.
    A guest posts as ``human:guest-<id>@guest.invalid`` — an address that can
    never belong to a real account — and every message carries
    ``metadata.guest``, so nothing mistakes a guest for a member.
    """
    __tablename__ = "thread_guests"

    id = Column(Text, primary_key=True, default=_uuid)
    link_id = Column(Text, ForeignKey("thread_guest_links.id", ondelete="CASCADE"), nullable=False)
    display_name = Column(Text, nullable=False)
    email = Column(Text, nullable=True)   # set for invite-only jams: the signed-in invitee
    session_hash = Column(Text, unique=True, nullable=False)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    post_window_started_at = Column(DateTime(timezone=True), nullable=True)
    post_window_count = Column(Integer, nullable=False, default=0, server_default=text("0"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    last_seen_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        Index("idx_thread_guests_link", "link_id"),
    )


# ---------------------------------------------------------------------------
# Shared browser
# ---------------------------------------------------------------------------

class BrowserTab(Base):
    """A shared browser tab in the workspace."""
    __tablename__ = "browser_tabs"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    url = Column(Text, nullable=False, default="about:blank")
    title = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="active")       # active | closed
    created_by = Column(Text, nullable=False)                      # "human:user" or "openagents:agent-name"
    shared_with = Column(JSONB, default=[])                        # list of agent names with access
    artifact_channels = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))  # threads with a live preview card
    context_id = Column(Text, ForeignKey("browser_contexts.id", ondelete="SET NULL"), nullable=True)  # persistent context
    session_id = Column(Text, nullable=True)                       # Browserbase session ID
    live_url = Column(Text, nullable=True)                         # Browserbase live view URL
    control_owner = Column(Text, nullable=True)
    control_token = Column(Text, nullable=True)
    control_expires_at = Column(DateTime(timezone=True), nullable=True)
    # --- BF credential reference (never the key itself; see app/browser_creds.py) ---
    bf_key_source = Column(Text, nullable=True)                    # 'workspace' | 'global' | NULL (local/legacy)
    bf_key_fingerprint = Column(Text, nullable=True)               # SHA-256 hex of the creating key
    # --- Remote session release tracking ---
    session_closed = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))  # BF session confirmed released
    close_status = Column(Text, nullable=False, default="none", server_default=text("'none'"))  # none|open|closing|closed|close_failed|retry_exhausted
    close_attempts = Column(Integer, nullable=False, default=0, server_default=text("0"))
    last_close_attempt_at = Column(DateTime(timezone=True), nullable=True)
    last_close_error = Column(Text, nullable=True)                 # redacted — never contains key material
    last_error = Column(Text, nullable=True)                       # last init/navigation error (redacted)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    last_active_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_browser_tabs_workspace_status", "workspace_id", "status"),
    )


# ---------------------------------------------------------------------------
# Persistent browser contexts (BrowserBase contexts for session persistence)
# ---------------------------------------------------------------------------

class BrowserContext(Base):
    """A persistent browser context that preserves cookies/storage across sessions.

    Users mark a tab as persistent by giving it a name (e.g. "LinkedIn Account").
    A BrowserBase context is created and reused across tab open/close cycles,
    so the logged-in state survives indefinitely.
    """
    __tablename__ = "browser_contexts"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    name = Column(Text, nullable=False)                          # user-provided label, e.g. "LinkedIn Account"
    bb_context_id = Column(Text, nullable=True)                  # BrowserBase context ID (null in local mode)
    domain = Column(Text, nullable=True)                         # auto-captured from tab URL, e.g. "linkedin.com"
    status = Column(Text, nullable=False, default="active")      # active | expired
    created_by = Column(Text, nullable=False)                    # "human:user" or "openagents:agent-name"
    shared_with = Column(JSONB, default=[])                      # list of agent names that can use this context
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    last_used_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "name", name="uq_browser_context_workspace_name"),
        Index("idx_browser_contexts_workspace_status", "workspace_id", "status"),
    )


# ---------------------------------------------------------------------------
# Browser usage tracking
# ---------------------------------------------------------------------------

class BrowserUsage(Base):
    """Tracks browser session duration for billing/monitoring."""
    __tablename__ = "browser_usage"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    tab_id = Column(Text, nullable=False)
    session_id = Column(Text, nullable=True)             # Browserbase session ID
    opened_by = Column(Text, nullable=False)               # source: "human:user" or "openagents:agent-name"
    started_at = Column(DateTime(timezone=True), nullable=False, default=_now, server_default=text("NOW()"))
    ended_at = Column(DateTime(timezone=True), nullable=True)
    duration_seconds = Column(Integer, nullable=True)     # computed on close

    __table_args__ = (
        Index("idx_browser_usage_workspace", "workspace_id"),
        Index("idx_browser_usage_opened_by", "opened_by"),
        Index("idx_browser_usage_started", "started_at"),
    )


# ---------------------------------------------------------------------------
# Push-notification device registration
# ---------------------------------------------------------------------------

class DeviceToken(Base):
    """A mobile device's FCM registration token, scoped to a workspace.

    Created by `POST /v1/devices/register` from the OpenAgents mobile apps.
    Used by `services/push.py` to fan out notifications through Firebase
    Cloud Messaging when relevant workspace events fire — iOS and Android
    alike; `device_type` is descriptive, not a transport selector.

    Tied to a workspace via `workspace_id` — the same auth model as every
    other table here. We do not link to a specific human user because the
    workspace token is the only identity the iOS client carries today.
    """

    __tablename__ = "device_tokens"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    fcm_token = Column(Text, nullable=False)
    device_type = Column(Text, nullable=False)            # "ios" | future: "android" | "macos"
    bundle_id = Column(Text, nullable=True)               # e.g. "com.openagents.go"
    # Google email of the signed-in user on the device that registered.
    # NULL for older clients without a user identity; populated by builds
    # that started sending `userEmail` with /v1/devices/register. The push
    # fan-out filters by this column when a @-mention resolves to a human
    # collaborator so only that specific human's devices get woken up.
    user_email = Column(Text, nullable=True)
    # Notification switches as set on the device's Notifications screen —
    # {approvals, mentions, agentErrors, taskCompletions, allMessages,
    # quietHours}, all booleans. Mirrored server-side because a banner the
    # OS draws while the app is dead can only be stopped by not sending it.
    # NULL means "registered before this existed" and is treated as all-on.
    prefs = Column(JSONB, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    last_seen_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "fcm_token", name="uq_device_token_workspace_fcm"),
        Index("idx_device_tokens_workspace", "workspace_id"),
        Index("idx_device_tokens_workspace_user", "workspace_id", "user_email"),
    )


# ---------------------------------------------------------------------------
# Planning: To-dos & Timers
# ---------------------------------------------------------------------------

class TodoRecord(Base):
    """A single to-do item belonging to an agent in a channel."""
    __tablename__ = "todos"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False)
    thread_id = Column(Text, nullable=True)
    created_by = Column(Text, nullable=False)              # "openagents:agent-name"
    assignee = Column(Text, nullable=False)                # defaults to created_by agent
    content = Column(Text, nullable=False)
    status = Column(Text, nullable=False, default="pending")  # pending | in_progress | completed
    position = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_todos_workspace_channel", "workspace_id", "channel_name"),
        Index("idx_todos_workspace_created_by", "workspace_id", "created_by"),
    )


class IssueBoard(Base):
    """An extra issue board. Issues with no board are on the default
    "Team issues" board, which is not stored and cannot be removed."""
    __tablename__ = "issue_boards"
    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    name = Column(Text, nullable=False)
    created_by = Column(Text, nullable=False)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_issue_boards_workspace", "workspace_id"),
    )


class Issue(Base):
    """A durable team discussion; creating one never starts agent work."""
    __tablename__ = "issues"
    # NULL = the default "Team issues" board.
    board_id = Column(Text, ForeignKey("issue_boards.id", ondelete="SET NULL"), nullable=True, index=False)

    knowledge_ids = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    file_ids = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    # Per-workspace sequence (#1, #2, …) for short links; NULL only for rows
    # written by an older app version during a rolling deploy.
    number = Column(Integer, nullable=True)
    title = Column(Text, nullable=False)
    description = Column(Text, nullable=False, default="", server_default="")
    status = Column(Text, nullable=False, default="open", server_default="open")
    due_date = Column(Date, nullable=True)
    assignee = Column(Text, nullable=True)
    assignee_name = Column(Text, nullable=True)
    labels = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    participants = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    created_by = Column(Text, nullable=False)
    created_by_name = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_issues_workspace_status", "workspace_id", "status"),
        Index("idx_issues_board", "board_id"),
        Index("uq_issues_workspace_number", "workspace_id", "number", unique=True),
    )


class IssueAgentSharing(Base):
    __tablename__ = "issue_agent_sharing"
    issue_id = Column(Text, ForeignKey("issues.id", ondelete="CASCADE"), primary_key=True)
    owner_email = Column(Text, primary_key=True)
    mode = Column(Text, nullable=False, default="no", server_default="no")


class IssueComment(Base):
    __tablename__ = "issue_comments"

    id = Column(Text, primary_key=True, default=_uuid)
    issue_id = Column(Text, ForeignKey("issues.id", ondelete="CASCADE"), nullable=False)
    author = Column(Text, nullable=False)
    author_name = Column(Text, nullable=True)
    content = Column(Text, nullable=False)
    kind = Column(Text, nullable=False, default="comment", server_default="comment")
    # Shared agent replies retain attribution and can only be shared once.
    source_event_id = Column(Text, ForeignKey("events.id", ondelete="SET NULL"), nullable=True)
    file_ids = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_issue_comments_issue_created", "issue_id", "created_at"),
        UniqueConstraint("issue_id", "source_event_id", name="uq_issue_comment_event"),
    )


class IssueThread(Base):
    __tablename__ = "issue_threads"

    issue_id = Column(Text, ForeignKey("issues.id", ondelete="CASCADE"), primary_key=True)
    channel_id = Column(UUID(as_uuid=False), ForeignKey("channels.id", ondelete="CASCADE"), primary_key=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class KanbanTask(Base):
    """A Kanban board task — workspace-wide, assignable to a single agent.

    Distinct from ``TodoRecord`` (agent-private, in-thread planning
    checklists). A Kanban task is a GitHub-issue-like work item on a shared
    board. Assigning it to an agent spins up a dedicated *hidden* thread
    (a ``task:<id>`` channel) where the agent does the long-running work; a
    fast-model classifier watches the agent's replies there and moves the
    card between columns (``in_progress`` → ``need_input`` / ``done``).
    """
    __tablename__ = "kanban_tasks"

    id = Column(Text, primary_key=True, default=_uuid)
    issue_id = Column(Text, ForeignKey("issues.id", ondelete="SET NULL"), nullable=True, index=True)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    title = Column(Text, nullable=False)
    description = Column(Text, nullable=False, default="", server_default="")
    # backlog | todo | in_progress | need_input | done
    status = Column(Text, nullable=False, default="backlog", server_default="backlog")
    assignee = Column(Text, nullable=True)                 # bare agent name; null = unassigned
    # A task runs on either a single agent (assignee) OR a workflow template.
    workflow_id = Column(Text, nullable=True)             # run this task via a Workflow
    created_by = Column(Text, nullable=False)              # "human:..." or "openagents:..."
    channel_name = Column(Text, nullable=True)            # the hidden `task:<id>` thread, once assigned
    priority = Column(Text, nullable=False, default="normal", server_default="normal")  # low | normal | high
    position = Column(Integer, nullable=False, default=0, server_default="0")  # ordering within a column
    # Knowledge-base entries attached as context (list of KnowledgeEntry ids).
    # Referenced in the kickoff as @knowledge:<slug> so agents fetch them.
    knowledge_ids = Column(JSONB, nullable=True)
    # Files attached to the task (list of FileRecord ids). Delivered as
    # attachments on the kickoff message so the agent can open them.
    file_ids = Column(JSONB, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_kanban_workspace_status", "workspace_id", "status"),
        Index("idx_kanban_workspace_channel", "workspace_id", "channel_name"),
    )


class Workflow(Base):
    """A reusable multi-agent collaboration template.

    A workflow is an ordered list of steps (stored as JSON). Each step has an
    instruction and an assignee (an agent or a named human), and an optional
    natural-language **gate** — "go to step X if <condition>" — that the fast
    model judges, enabling forward skips and backward loops.

    step := {
      "id": str, "name": str, "instruction": str,
      "assignee": {"kind": "agent"|"human", "agent"?: str, "human"?: str},
      "gate"?: {"condition": str, "target": <step id>}   # else falls through
    }

    Running a task/thread copies this template into a ``WorkflowRun`` snapshot,
    so later edits never disturb work already in flight.
    """
    __tablename__ = "workflows"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    name = Column(Text, nullable=False)
    description = Column(Text, nullable=False, default="", server_default="")
    steps = Column(JSONB, nullable=False)                  # ordered list of step dicts
    # Loop budget: how many times the run may cycle before it stalls. The engine
    # also enforces a hard backstop of max_iterations * len(steps) activations.
    max_iterations = Column(Integer, nullable=False, default=5, server_default="5")
    created_by = Column(Text, nullable=False)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_workflows_workspace", "workspace_id"),
    )


class WorkflowRun(Base):
    """Live execution state for a workflow driving one thread (channel).

    Serves both a Kanban task and a group-chat thread — whichever owns the
    ``channel_name``. Holds the frozen template ``snapshot`` and the cursor
    (``current_step`` + ``iterations``).
    """
    __tablename__ = "workflow_runs"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    workflow_id = Column(Text, nullable=True)              # origin template (reference only)
    channel_name = Column(Text, nullable=False)            # the thread this run drives
    snapshot = Column(JSONB, nullable=False)               # {name, steps, max_iterations}
    current_step = Column(Text, nullable=True)             # step id, or null before start / after end
    iterations = Column(Integer, nullable=False, default=0, server_default="0")
    status = Column(Text, nullable=False, default="running", server_default="running")  # running | done | stalled | cancelled
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_workflow_runs_ws_channel", "workspace_id", "channel_name"),
    )


class TimerRecord(Base):
    """A scheduled timer that posts a message when it fires."""
    __tablename__ = "timers"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False)
    thread_id = Column(Text, nullable=True)
    created_by = Column(Text, nullable=False)              # "openagents:agent-name"
    message = Column(Text, nullable=False)
    delay_seconds = Column(Integer, nullable=False)
    fires_at = Column(DateTime(timezone=True), nullable=False)
    status = Column(Text, nullable=False, default="active")  # active | fired | cancelled
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_timers_fires_at_status", "fires_at", "status"),
        Index("idx_timers_workspace_channel", "workspace_id", "channel_name"),
    )


# ---------------------------------------------------------------------------
# Agent watches (bounded subscriptions to other threads / agents)
# ---------------------------------------------------------------------------

class AgentWatch(Base):
    """A bounded subscription: wake ``watcher_agent`` in ``origin_channel``
    when something happens in another thread or to another agent.

    Set by an agent (the built-in assistant, typically) right after it hands
    work off elsewhere, so the outcome comes back to the thread where the
    human asked — without the human having to poll. Fires on the subject's
    final ``chat`` replies / errors (and on task-column changes when the
    subject is a Kanban task thread); never on status/thinking chatter. Every
    watch has an expiry and a fire cap, so nothing is monitored forever.
    See ``services/watches``.
    """
    __tablename__ = "agent_watches"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    watcher_agent = Column(Text, nullable=False)           # bare agent name, e.g. "yumi"
    origin_channel = Column(Text, nullable=False)          # thread the watcher is woken in
    subject_kind = Column(Text, nullable=False)            # "thread" | "agent"
    subject = Column(Text, nullable=False)                 # channel name or bare agent name
    note = Column(Text, nullable=True)                     # watcher's reminder, echoed on every wake
    expires_at = Column(DateTime(timezone=True), nullable=False)
    max_fires = Column(Integer, nullable=False, default=10, server_default="10")
    fires = Column(Integer, nullable=False, default=0, server_default="0")
    status = Column(Text, nullable=False, default="active", server_default="active")  # active | stopped | expired | exhausted
    last_fired_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_agent_watches_ws_status", "workspace_id", "status"),
        Index("idx_agent_watches_status_expiry", "status", "expires_at"),
    )


# ---------------------------------------------------------------------------
# Routines (recurring scheduled tasks)
# ---------------------------------------------------------------------------

class RoutineRecord(Base):
    """A recurring scheduled task that fires on a repeating schedule."""
    __tablename__ = "routines"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False)
    # The conversation that owns the routine; execution stays in channel_name.
    source_channel_name = Column(Text, nullable=True)
    thread_id = Column(Text, nullable=True)
    created_by = Column(Text, nullable=False)              # "openagents:agent-name"
    name = Column(Text, nullable=False)                     # human-readable label
    message = Column(Text, nullable=False)                  # message posted when routine fires
    context = Column(Text, nullable=True)                    # comprehensive background for the routine
    # Daily schedule mode: hour + minute (+ optional days). One of the two
    # modes must be set when the row is created (enforced in the router).
    schedule_hour = Column(Integer, nullable=True)          # 0-23 UTC
    schedule_minute = Column(Integer, nullable=True)        # 0-59
    schedule_days = Column(JSONB, nullable=True)            # null=every day, or [0..6] (0=Mon)
    # Interval mode: fire every N minutes. Mutually exclusive with hour/minute.
    schedule_interval_minutes = Column(Integer, nullable=True)
    timezone = Column(Text, default="UTC")
    next_fires_at = Column(DateTime(timezone=True), nullable=False)
    last_fired_at = Column(DateTime(timezone=True), nullable=True)
    status = Column(Text, nullable=False, default="active")  # active | paused | cancelled
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_routines_source_channel", "workspace_id", "source_channel_name"),
        Index("idx_routines_workspace_channel", "workspace_id", "channel_name"),
        Index("idx_routines_next_fires_status", "next_fires_at", "status"),
    )


# ---------------------------------------------------------------------------
# Inbox / Notifications
# ---------------------------------------------------------------------------

class NotificationRecord(Base):
    """A notification sent by an agent to the workspace inbox."""
    __tablename__ = "notifications"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    created_by = Column(Text, nullable=False)              # "openagents:agent-name" or "system:routine"
    title = Column(Text, nullable=False)
    message = Column(Text, nullable=False)
    priority = Column(Text, nullable=False, default="normal")  # low | normal | high
    is_read = Column(Boolean, default=False, server_default=text("FALSE"))
    channel_name = Column(Text, nullable=True)              # optional link to related thread
    thread_id = Column(Text, nullable=True)
    link_url = Column(Text, nullable=True)                  # optional external link
    status = Column(Text, nullable=False, default="active") # active | dismissed | expired
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    read_at = Column(DateTime(timezone=True), nullable=True)
    # v1.1: per-person inbox. NULL = addressed to the whole workspace (legacy).
    recipient_email = Column(Text, nullable=True)
    kind = Column(Text, nullable=True)                      # approval | handoff | share | ...
    action_ref = Column(Text, nullable=True)                # e.g. approval id — makes the card actionable

    __table_args__ = (
        Index("idx_notifications_workspace_status", "workspace_id", "status"),
        Index("idx_notifications_workspace_read", "workspace_id", "is_read"),
        Index("idx_notifications_created_at", "created_at"),
        Index("idx_notifications_recipient", "workspace_id", "recipient_email"),
    )


# ---------------------------------------------------------------------------
# Cloud agent configurations
# ---------------------------------------------------------------------------

class CloudAgentConfig(Base):
    """Configuration for a cloud-based agent (API-proxied by the server)."""
    __tablename__ = "cloud_agent_configs"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)
    provider = Column(Text, nullable=False)              # "openai", "google", "xai", "deepseek"
    model = Column(Text, nullable=False)                  # "gpt-4o", "gemini-2.5-pro", etc.
    category = Column(Text, nullable=False, default="chat")  # "chat" or "image"
    api_key = Column(Text, nullable=False)
    base_url = Column(Text, nullable=True)                # custom OpenAI-compatible endpoint
    system_prompt = Column(Text, nullable=True)
    max_tokens = Column(Integer, nullable=True)
    status = Column(Text, nullable=False, default="active")  # active | disabled
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "agent_name", name="uq_cloud_agent_workspace_name"),
        Index("idx_cloud_agent_workspace", "workspace_id"),
    )


class HostedAgent(Base):
    """An agent whose runtime an external provider (Acenta) hosts for this workspace.

    Unlike CloudAgentConfig, the server never calls a model for it: the hosted
    runtime joins as a normal agent over a dedicated connection (``node_id``),
    so presence comes from real heartbeats. Deleting that connection revokes
    the runtime's credential.
    """
    __tablename__ = "hosted_agents"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    provider = Column(Text, nullable=False, default="acenta")
    # Assigned by the provider; NULL until the launch call returns.
    agent_name = Column(Text, nullable=True)
    display_name = Column(Text, nullable=False)
    external_id = Column(Text, nullable=True)
    node_id = Column(UUID(as_uuid=False), ForeignKey("nodes.id", ondelete="SET NULL"), nullable=True)
    owner_email = Column(Text, nullable=False)
    # launching | setup (owner must finish sign-in/payment on Acenta) | active | terminating,
    # or linked | unlinking for an existing agent added from the owner's Acenta account
    status = Column(Text, nullable=False, default="launching")
    # Acenta launch page while status is "setup"; it requires the owner's sign-in.
    setup_url = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "agent_name", name="uq_hosted_agent_workspace_name"),
        Index("idx_hosted_agent_workspace", "workspace_id"),
    )


class ExternalAgent(Base):
    """An agent that lives in another app (ChatGPT, Grok, Claude, Meta AI, …).

    The app's assistant signs in to the MCP endpoint with its owner's account
    and claims this identity with a one-time link code. From then on it reads
    the messages addressed to it and replies through MCP tools, as the
    workspace agent ``agent_name``. The server never runs a model for it.

    A mention reaches it in one of three ways (services/external_agents):
    a webhook the owner pasted (``webhook_url``), an MCP Events subscription
    the app created (``HubEventSubscription``), or not at all, in which case
    it answers when it next checks its inbox.
    """
    __tablename__ = "external_agents"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)
    app = Column(Text, nullable=False, default="other")     # chatgpt | grok | claude | meta | other
    owner_email = Column(Text, nullable=False)
    # SHA-256 of the pending link code; cleared once claimed.
    link_code_hash = Column(Text, nullable=True)
    link_code_expires_at = Column(DateTime(timezone=True), nullable=True)
    # Who claimed it: the person, and the OAuth client (or API key) they used.
    linked_user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    linked_client_id = Column(Text, nullable=True)
    linked_client_name = Column(Text, nullable=True)
    linked_at = Column(DateTime(timezone=True), nullable=True)
    webhook_url = Column(Text, nullable=True)
    webhook_key = Column(Text, nullable=True)
    # {event target: {"seen": ms, "acked": ms}} — what the agent has been shown
    # and what it has dealt with, per thread or direct conversation.
    cursors = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    last_seen_at = Column(DateTime(timezone=True), nullable=True)
    last_delivery_at = Column(DateTime(timezone=True), nullable=True)
    last_delivery_error = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "agent_name", name="uq_external_agent_workspace_name"),
        Index("idx_external_agent_linked_user", "linked_user_id"),
    )


class HubEventSubscription(Base):
    """An MCP Events subscription: where to post an external agent's mentions.

    Created by the client app through ``events/subscribe`` on the MCP endpoint.
    The id is derived from the subscriber, callback URL, event name and
    arguments, so a repeated request refreshes the same row.
    """
    __tablename__ = "hub_event_subscriptions"

    id = Column(Text, primary_key=True)
    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)
    event_name = Column(Text, nullable=False)
    arguments = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    url = Column(Text, nullable=False)
    secret = Column(Text, nullable=False)
    # The secret a refresh replaced, still signed with until this time.
    previous_secret = Column(Text, nullable=True)
    previous_secret_until = Column(DateTime(timezone=True), nullable=True)
    expires_at = Column(DateTime(timezone=True), nullable=True)
    last_delivery_at = Column(DateTime(timezone=True), nullable=True)
    last_error = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_hub_event_subscriptions_agent", "workspace_id", "agent_name"),
    )


# ---------------------------------------------------------------------------
# Chat-platform integrations (Slack / Telegram bridges)
# ---------------------------------------------------------------------------

class IntegrationBinding(Base):
    """A connection between this workspace and an external chat platform bot.

    One binding = one bot (a Telegram bot from BotFather, or a Slack app's bot
    user). Each external conversation the bot participates in is bridged to a
    dedicated workspace channel named ``ext-<platform>-<binding8>-<chat id>``
    (deterministic — no per-conversation mapping table). Inbound platform
    messages flow through the normal event pipeline as ``human:`` sources, so
    routing/leader/mention logic applies unchanged; outbound agent ``chat``
    replies are relayed back by ``services/integrations.relay_for_event``.
    """
    __tablename__ = "integration_bindings"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    platform = Column(Text, nullable=False)               # "telegram" | "slack"
    name = Column(Text, nullable=True)                    # display label, e.g. bot username
    bot_token = Column(Text, nullable=False)              # Telegram bot token / Slack xoxb- token
    signing_secret = Column(Text, nullable=True)          # Slack request-signing secret (custom apps only)
    webhook_secret = Column(Text, nullable=True)          # Telegram X-Telegram-Bot-Api-Secret-Token
    # Slack team id. The official OpenAgents Slack app delivers every team's
    # events to ONE shared endpoint — this column is how an event finds its
    # binding (indexed; also set for custom Slack apps, unused by Telegram).
    external_team_id = Column(Text, nullable=True)
    # Route every bridged message to this agent (becomes master_agent of the
    # auto-created channels). Null = let the router/leader logic decide.
    default_agent = Column(Text, nullable=True)
    config = Column(JSONB, default=dict)                  # {botUsername, teamName, botUserId, ...}
    status = Column(Text, nullable=False, default="active")  # active | disabled
    last_error = Column(Text, nullable=True)              # last relay/webhook failure (redacted)
    last_event_at = Column(DateTime(timezone=True), nullable=True)
    created_by = Column(Text, nullable=True)              # email of the admin who connected it
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_integration_bindings_workspace", "workspace_id"),
        Index("idx_integration_bindings_team", "external_team_id"),
    )


# ---------------------------------------------------------------------------
# Shared conversation snapshots
# ---------------------------------------------------------------------------

class ShareSnapshot(Base):
    """A public snapshot of a conversation thread."""
    __tablename__ = "share_snapshots"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False)
    title = Column(Text, nullable=True)
    created_by = Column(Text, nullable=False)
    snapshot_data = Column(JSONB, nullable=False)
    share_token = Column(Text, unique=True, nullable=False)
    message_count = Column(Integer, nullable=False, default=0)
    status = Column(Text, nullable=False, default="active")
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_share_snapshots_workspace", "workspace_id"),
        Index("idx_share_snapshots_token", "share_token"),
    )


# ---------------------------------------------------------------------------
# Skill authoring + public registry (MVP)
# ---------------------------------------------------------------------------

class WorkspaceSkill(Base):
    """A workspace-private, editable skill identity.

    Public registry records are immutable distribution snapshots and live in
    separate tables below.  Keeping authoring separate lets self-hosted
    workspaces retain private skills without pretending they have an official
    registry user identity.
    """
    __tablename__ = "workspace_skills"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    slug = Column(Text, nullable=False)
    name = Column(Text, nullable=False)
    summary = Column(Text, nullable=False, default="", server_default=text("''"))
    category = Column(Text, nullable=False, default="custom", server_default=text("'custom'"))
    tags = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    created_by = Column(Text, nullable=False)
    latest_version_id = Column(Text, nullable=True)
    registry_skill_id = Column(Text, nullable=True)
    forked_from_version_id = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="active", server_default=text("'active'"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "slug", name="uq_workspace_skills_slug"),
        Index("idx_workspace_skills_workspace", "workspace_id", "status"),
    )


class WorkspaceSkillVersion(Base):
    """A private skill version backed by an ordinary workspace FileRecord."""
    __tablename__ = "workspace_skill_versions"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_skill_id = Column(Text, ForeignKey("workspace_skills.id", ondelete="CASCADE"), nullable=False)
    version_seq = Column(Integer, nullable=False)
    version = Column(Text, nullable=False)
    file_id = Column(Text, ForeignKey("files.id", ondelete="RESTRICT"), nullable=False)
    package_type = Column(Text, nullable=False)
    content_sha256 = Column(Text, nullable=False)
    frontmatter = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    changelog = Column(Text, nullable=False, default="", server_default=text("''"))
    created_by = Column(Text, nullable=False)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_skill_id", "version_seq", name="uq_workspace_skill_version_seq"),
        UniqueConstraint("workspace_skill_id", "version", name="uq_workspace_skill_version"),
        Index("idx_workspace_skill_versions_skill", "workspace_skill_id", "version_seq"),
    )


class SkillNamespace(Base):
    """Publisher namespace for users, first-party, or external upstreams."""
    __tablename__ = "skill_namespaces"

    id = Column(Text, primary_key=True, default=_uuid)
    slug = Column(Text, nullable=False, unique=True)
    type = Column(Text, nullable=False)  # user | official | external
    owner_user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    display_name = Column(Text, nullable=False)
    source_url = Column(Text, nullable=True)
    verified_at = Column(DateTime(timezone=True), nullable=True)
    status = Column(Text, nullable=False, default="active", server_default=text("'active'"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class SkillArtifact(Base):
    """Content-addressed immutable package stored outside workspace files."""
    __tablename__ = "skill_artifacts"

    id = Column(Text, primary_key=True, default=_uuid)
    sha256 = Column(Text, nullable=False, unique=True)
    storage_key = Column(Text, nullable=False)
    filename = Column(Text, nullable=False)
    package_type = Column(Text, nullable=False)
    size = Column(Integer, nullable=False)
    manifest = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    scan_status = Column(Text, nullable=False, default="passed", server_default=text("'passed'"))
    retention_state = Column(Text, nullable=False, default="published", server_default=text("'published'"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class RegistrySkill(Base):
    """A globally searchable public skill identity."""
    __tablename__ = "registry_skills"

    id = Column(Text, primary_key=True, default=_uuid)
    namespace_id = Column(Text, ForeignKey("skill_namespaces.id", ondelete="RESTRICT"), nullable=False)
    slug = Column(Text, nullable=False)
    name = Column(Text, nullable=False)
    summary = Column(Text, nullable=False, default="", server_default=text("''"))
    category = Column(Text, nullable=False, default="other", server_default=text("'other'"))
    tags = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    visibility = Column(Text, nullable=False, default="public", server_default=text("'public'"))
    status = Column(Text, nullable=False, default="active", server_default=text("'active'"))
    latest_published_version_id = Column(Text, nullable=True)
    forked_from_version_id = Column(Text, nullable=True)
    install_count = Column(Integer, nullable=False, default=0, server_default=text("0"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("namespace_id", "slug", name="uq_registry_skills_namespace_slug"),
        Index("idx_registry_skills_visibility_status", "visibility", "status"),
        Index("idx_registry_skills_category", "category"),
    )


class RegistrySkillVersion(Base):
    """An immutable published registry version or pinned upstream pointer."""
    __tablename__ = "registry_skill_versions"

    id = Column(Text, primary_key=True, default=_uuid)
    skill_id = Column(Text, ForeignKey("registry_skills.id", ondelete="CASCADE"), nullable=False)
    version = Column(Text, nullable=False)
    version_seq = Column(Integer, nullable=False)
    status = Column(Text, nullable=False, default="published", server_default=text("'published'"))
    artifact_id = Column(Text, ForeignKey("skill_artifacts.id", ondelete="RESTRICT"), nullable=True)
    source_mode = Column(Text, nullable=False, default="mirrored", server_default=text("'mirrored'"))
    source_repo = Column(Text, nullable=True)
    source_path = Column(Text, nullable=True)
    source_commit = Column(Text, nullable=True)
    content_sha256 = Column(Text, nullable=True)
    package_type = Column(Text, nullable=False, default="md", server_default=text("'md'"))
    frontmatter = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    changelog = Column(Text, nullable=False, default="", server_default=text("''"))
    license_spdx = Column(Text, nullable=False)
    attribution_snapshot = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    capabilities = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    scan_result = Column(JSONB, nullable=False, default=dict, server_default=text("'{}'"))
    published_by_user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    published_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("skill_id", "version", name="uq_registry_skill_version"),
        UniqueConstraint("skill_id", "version_seq", name="uq_registry_skill_version_seq"),
        Index("idx_registry_skill_versions_skill", "skill_id", "version_seq"),
    )


class SkillActivityEvent(Base):
    """Append-only signal stream behind the rolling leaderboards.

    ``AgentSkillInstallation`` is current state — a row disappears on uninstall,
    so it can never answer "how much traction did this skill get last week".
    This table never updates or deletes: each accepted install/fork is one row,
    and ranking windows are plain time-range aggregations over it.

    Abuse control happens at write time. A repeat install from the same
    (skill, workspace, agent) inside ``RANKING_DEDUP_DAYS`` is not recorded, so
    an install/uninstall loop cannot inflate a score, and events published by
    the skill's own author are flagged and excluded from ranking.
    """
    __tablename__ = "skill_activity_events"

    id = Column(Text, primary_key=True, default=_uuid)
    skill_id = Column(Text, ForeignKey("registry_skills.id", ondelete="CASCADE"), nullable=False)
    event_type = Column(Text, nullable=False)  # install | fork
    workspace_id = Column(UUID(as_uuid=False), nullable=True)
    agent_name = Column(Text, nullable=True)
    version_id = Column(Text, nullable=True)
    self_authored = Column(Boolean, nullable=False, default=False, server_default=text("false"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_skill_activity_rank", "skill_id", "event_type", "created_at"),
        Index("idx_skill_activity_dedup", "skill_id", "event_type", "workspace_id", "agent_name", "created_at"),
    )


class AgentSkillInstallation(Base):
    """Current per-agent installation state, separate from analytics events."""
    __tablename__ = "agent_skill_installations"

    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)
    skill_id = Column(Text, nullable=False)
    version_id = Column(Text, nullable=True)
    state = Column(Text, nullable=False)
    install_path = Column(Text, nullable=True)
    error = Column(Text, nullable=True)
    installed_at = Column(DateTime(timezone=True), nullable=True)
    updated_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        PrimaryKeyConstraint("workspace_id", "agent_name", "skill_id"),
        Index("idx_agent_skill_installations_skill", "skill_id", "state"),
    )


# Standalone agent table (used when IDENTITY_MODE=standalone)
class Agent(Base):
    """Local agent identity (standalone mode only)."""
    __tablename__ = "agents"

    agent_name = Column(Text, primary_key=True)
    display_name = Column(Text, nullable=True)
    agent_type = Column(Text, nullable=True)         # "claude", "codex", "gemini", etc.
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class ModelAccess(Base):
    """A saved inference credential ("model access") for a workspace.

    One entry = provider + API key (+ optional custom base URL). Managed on the
    Model access settings page and reused across agent configs: forms reference
    the entry by id, the backend resolves the real key server-side (node-command
    enqueue, probes), so the raw key never has to round-trip via the browser
    after creation.
    """
    __tablename__ = "model_access"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    label = Column(Text, nullable=False)               # display name, defaults to provider label
    provider = Column(Text, nullable=False)            # PROVIDERS name, or "custom"
    base_url = Column(Text, nullable=True)             # custom/relay endpoint override
    api_key = Column(Text, nullable=False)             # stored server-side; only masked form is listed
    created_by = Column(Text, nullable=True)           # email or identity of the creator
    status = Column(Text, default="active")            # active | disabled
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class CampaignAccount(Base):
    """Per-user model-gateway API key minted for the credits campaign.

    The full key is stored so the UI can re-display it — acceptable because it
    is a hard-capped campaign credential on our own gateway, not a user secret.
    One row per user (gateway also enforces unique external_id).
    """
    __tablename__ = "campaign_accounts"

    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    gateway_key_id = Column(Integer, nullable=False)   # numeric id used by /admin/credits
    api_key = Column(Text, nullable=False)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class CampaignGrant(Base):
    """Ledger of campaign credit grants, one row per (user, milestone).

    milestone is "signup" | "first_agent" | "first_conversation" |
    "second_agent" | "second_agent_response" | "daily:<YYYY-MM-DD>".
    The unique constraint is the first idempotency wall; the gateway's
    idempotency_key ({user_id}:{milestone}) is the second.
    """
    __tablename__ = "campaign_grants"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    milestone = Column(Text, nullable=False)
    amount_usd = Column(Float, nullable=False)
    new_limit_usd = Column(Float, nullable=True)       # gateway-confirmed limit after the grant
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("user_id", "milestone", name="uq_campaign_grants_user_milestone"),
    )


class Feedback(Base):
    """In-app user feedback — bug reports and feature requests.

    Stored first (queryable, can't get lost), then best-effort forwarded by
    email (FEEDBACK_EMAIL_TO). workspace_id is advisory context, not an access
    grant, so it carries no FK; user_email is denormalized so feedback stays
    readable if the account is later deleted.
    """
    __tablename__ = "feedback"

    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid, server_default=text("gen_random_uuid()"))
    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    user_email = Column(Text, nullable=True)
    workspace_id = Column(Text, nullable=True)
    kind = Column(Text, nullable=False)                 # bug | feature | other
    message = Column(Text, nullable=False)
    context = Column(JSONB, nullable=True)              # {url, userAgent, locale, ...}
    status = Column(Text, nullable=False, default="new", server_default=text("'new'"))  # new | triaged | closed
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


# ---------------------------------------------------------------------------
# Approvals — the human-in-the-loop gate (Humans + Agents, pillar 3)
# ---------------------------------------------------------------------------

class ApprovalRequest(Base):
    """An agent asking a person for permission to act.

    The request is posted into the thread as a `workspace.message.posted`
    event with ``message_type="approval"`` (so it reads inline, where the work
    is), filed in the inbox, and — if the thread is a Kanban task thread — the
    card is parked in Need Input. Policy (see ``ApprovalPolicy``) decides at
    creation time whether the request auto-resolves (``allow`` / ``block``) or
    pauses for a person, and which role that person must hold.

    ``status``: pending | approved | rejected | expired.
    ``resolved_by``: the approver's email (identity), ``"token"`` for a machine
    token holder on a legacy open workspace, or ``"policy"`` when auto-resolved.
    """
    __tablename__ = "approvals"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False)
    requested_by = Column(Text, nullable=False)            # bare agent name
    kind = Column(Text, nullable=False)                    # deploy | spend | external_send | ...
    action = Column(Text, nullable=False)                  # short human-readable label
    details = Column(Text, nullable=True)                  # command / diff summary / URL
    risk = Column(Text, nullable=True)                     # low | medium | high
    required_role = Column(Text, nullable=False, default="any", server_default=text("'any'"))  # any | admin | owner
    # A specific person who must resolve. Role still applies as a floor.
    assignee_email = Column(Text, nullable=True)
    policy_requirements = Column(JSONB, nullable=True)  # frozen named reviewers and recorded decisions
    status = Column(Text, nullable=False, default="pending", server_default=text("'pending'"))
    resolved_by = Column(Text, nullable=True)
    resolved_by_role = Column(Text, nullable=True)
    resolved_at = Column(DateTime(timezone=True), nullable=True)
    note = Column(Text, nullable=True)
    request_event_id = Column(Text, nullable=True)
    resolution_event_id = Column(Text, nullable=True)
    expires_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_approvals_workspace_status", "workspace_id", "status"),
        Index("idx_approvals_workspace_channel", "workspace_id", "channel_name"),
    )


class ApprovalPolicy(Base):
    """Which agent actions pause for a person, and who that person must be.

    One row per (workspace, channel). ``channel_name = "*"`` is the workspace
    default; a channel row overrides it kind-by-kind. ``rules`` is a list of
    ``{"kind": str, "policy": str}`` where policy is one of
    allow | any | admin | owner | block. No built-in policies are installed.
    Custom rules use ``kind="custom:<id>"`` and a natural-language
    ``description``. Actions not covered by a saved policy are allowed.
    """
    __tablename__ = "approval_policies"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False, default="*", server_default=text("'*'"))
    rules = Column(JSONB, nullable=False, default=list)
    updated_by = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "channel_name", name="uq_approval_policies_ws_channel"),
    )


# ---------------------------------------------------------------------------
# v1.1 — sharing, briefs, pins
# ---------------------------------------------------------------------------

class AgentGrant(Base):
    """Teammate `grantee_email` may see and use personal agent `agent_name`.

    A grant is the explicit sharing action for a specialist: it does not open
    the owner's threads, only the ability to start separate requests with
    the agent (and to see it in the directory). Revocation is a timestamp so
    the history stays auditable.
    """
    __tablename__ = "agent_grants"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    agent_name = Column(Text, nullable=False)
    grantee_email = Column(Text, nullable=False)           # normalized lowercase
    granted_by = Column(Text, nullable=True)               # owner/admin email
    note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    revoked_by = Column(Text, nullable=True)

    __table_args__ = (
        Index("idx_agent_grants_agent", "workspace_id", "agent_name"),
        Index("idx_agent_grants_grantee", "workspace_id", "grantee_email"),
    )


class SecurityGroup(Base):
    """A named set of principals (humans and agents) that grants target.

    kind: "everyone" (every collaborator incl. guests — DERIVED, no member
    rows), "guest" (collaborators with role guest — DERIVED), "custom"
    (explicit security_group_members rows). The two builtins are created
    lazily per workspace by access_model.get_or_create_builtin_groups.
    """
    __tablename__ = "security_groups"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    name = Column(Text, nullable=False)
    slug = Column(Text, nullable=False)
    kind = Column(Text, nullable=False, default="custom", server_default=text("'custom'"))
    created_by = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        UniqueConstraint("workspace_id", "slug", name="uq_security_groups_workspace_slug"),
        Index("idx_security_groups_workspace", "workspace_id"),
    )


class SecurityGroupMember(Base):
    """Explicit membership of a custom security group."""
    __tablename__ = "security_group_members"

    group_id = Column(Text, ForeignKey("security_groups.id", ondelete="CASCADE"), nullable=False)
    principal_kind = Column(Text, nullable=False)          # human | agent
    principal_id = Column(Text, nullable=False)            # lowercase email | agent_name
    added_by = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        PrimaryKeyConstraint("group_id", "principal_kind", "principal_id"),
        Index("idx_security_group_members_principal", "principal_kind", "principal_id"),
    )


class ResourceGrant(Base):
    """`grantee` may exercise `rights` on `resource` (permission model v1.1).

    resource_kind: channel | agent | file | knowledge | browser_context
    grantee_kind:  human | agent | group
    rights:        subset of ["read", "act", "share"]; "act" implies "read".
    Revocation is a timestamp so the history stays auditable.
    """
    __tablename__ = "resource_grants"

    id = Column(Text, primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    resource_kind = Column(Text, nullable=False)
    resource_id = Column(Text, nullable=False)
    grantee_kind = Column(Text, nullable=False)
    grantee_id = Column(Text, nullable=False)
    rights = Column(JSONB, nullable=False, default=lambda: ["read", "act"])
    scope = Column(JSONB, nullable=True)
    expires_at = Column(DateTime(timezone=True), nullable=True)
    budget = Column(Numeric, nullable=True)
    granted_by = Column(Text, nullable=True)
    note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    revoked_by = Column(Text, nullable=True)

    __table_args__ = (
        Index("idx_resource_grants_resource", "workspace_id", "resource_kind", "resource_id"),
        Index("idx_resource_grants_grantee", "workspace_id", "grantee_kind", "grantee_id"),
    )


class ChannelBrief(Base):
    """The persistent shared work brief shown beside a thread (v1.1 M5)."""
    __tablename__ = "channel_briefs"

    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    channel_name = Column(Text, nullable=False)
    objective = Column(Text, nullable=True)
    owner = Column(Text, nullable=True)                    # "human:<email>" or "openagents:<agent>"
    latest_result = Column(Text, nullable=True)
    open_questions = Column(JSONB, nullable=True)          # [str, ...]
    next_step = Column(Text, nullable=True)
    updated_by = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))

    __table_args__ = (
        PrimaryKeyConstraint("workspace_id", "channel_name"),
    )


class AgentPin(Base):
    """A person's pinned specialist — easy repeat use (v1.1 M2)."""
    __tablename__ = "agent_pins"

    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    user_email = Column(Text, nullable=False)
    agent_name = Column(Text, nullable=False)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        PrimaryKeyConstraint("workspace_id", "user_email", "agent_name"),
    )


class ThreadPin(Base):
    """A person's pinned thread; does not change anyone else's ordering."""
    __tablename__ = "thread_pins"
    channel_id = Column(UUID(as_uuid=False), ForeignKey("channels.id", ondelete="CASCADE"), primary_key=True)
    user_email = Column(Text, primary_key=True)


class DirectThreadLink(Base):
    """Opaque, workspace-scoped identity for a direct conversation."""
    __tablename__ = "direct_thread_links"
    id = Column(UUID(as_uuid=False), primary_key=True, default=_uuid)
    workspace_id = Column(UUID(as_uuid=False), ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    session_key = Column(Text, nullable=False)
    __table_args__ = (UniqueConstraint("workspace_id", "session_key", name="uq_direct_thread_link"),)


class DirectThreadPreference(Base):
    """Personal navigation preferences; never change DM visibility."""
    __tablename__ = 'direct_thread_preferences'
    thread_id = Column(UUID(as_uuid=False), ForeignKey('direct_thread_links.id', ondelete='CASCADE'), primary_key=True)
    user_email = Column(Text, primary_key=True)
    pinned = Column(Boolean, nullable=False, default=False, server_default=text('FALSE'))
    starred = Column(Boolean, nullable=False, default=False, server_default=text('FALSE'))


class DmPairSummary(Base):
    """Per-pair DM totals for GET /v1/events/conversations, maintained by the
    PostgreSQL trigger ``events_dm_pair_summary`` (migration 101). Rows of a
    workspace are only complete once ``DmSummaryBackfill`` has a row for it;
    ``msg_count`` <= 0 means no messages remain."""
    __tablename__ = 'dm_pair_summaries'
    workspace_id = Column(UUID(as_uuid=False), primary_key=True)
    agent_a = Column(Text, primary_key=True)
    agent_b = Column(Text, primary_key=True)
    msg_count = Column(BigInteger, nullable=False, default=0, server_default=text('0'))
    last_ts = Column(BigInteger, nullable=False, default=0, server_default=text('0'))


class DmSummaryBackfill(Base):
    """A workspace whose dm_pair_summaries include its full history."""
    __tablename__ = 'dm_summary_backfills'
    workspace_id = Column(UUID(as_uuid=False), primary_key=True)
    completed_at = Column(DateTime(timezone=True), nullable=False, default=_now, server_default=text('NOW()'))


class PersonalSetting(Base):
    """One person's own settings in a workspace, shared by all their devices
    (web, desktop app, phone). ``key`` names the setting — "thread_projects"
    is their projects and which threads are in each — and ``value`` is its
    JSON. Nobody else reads or writes it."""
    __tablename__ = 'personal_settings'
    workspace_id = Column(UUID(as_uuid=False), ForeignKey('workspaces.id', ondelete='CASCADE'), primary_key=True)
    user_email = Column(Text, primary_key=True)
    key = Column(Text, primary_key=True)
    value = Column(JSONB, nullable=False)
    updated_at = Column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=text("NOW()"))


class ReadMarker(Base):
    """A person's last-read position in one thread or DM, shared by all of
    their devices. `session_id` is the client session id: the thread name, or
    a canonical `dm:<a>,<b>` id. Times are unix ms; read_at only moves forward."""
    __tablename__ = 'read_markers'
    workspace_id = Column(UUID(as_uuid=False), ForeignKey('workspaces.id', ondelete='CASCADE'), primary_key=True)
    user_email = Column(Text, primary_key=True)
    session_id = Column(Text, primary_key=True)
    read_at = Column(BigInteger, nullable=False)
    updated_at = Column(BigInteger, nullable=False)


class ProjectPreviewTicket(Base):
    """Short-lived, project-scoped access; never embeds a workspace credential."""
    __tablename__ = 'project_preview_tickets'
    id = Column(Text, primary_key=True)
    file_id = Column(Text, ForeignKey('files.id', ondelete='CASCADE'), nullable=False)
    storage_key = Column(Text, nullable=False)
    principal = Column(JSONB, nullable=False)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)


class PersonalAccessToken(Base):
    """A credential that lets another app act for one person on the agent hub.

    `kind="api_key"` rows are keys a person creates and pastes into an app
    (for example a personal assistant's instructions). `kind="oauth"` rows are
    issued to an OAuth client (ChatGPT, Claude) at the end of the consent flow
    and carry a refresh token. Either way only hashes are stored, and the
    credential is accepted solely by the hub API and the MCP endpoint — never
    by the rest of the workspace API.
    """
    __tablename__ = "personal_access_tokens"

    id = Column(Text, primary_key=True, default=_uuid)
    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    kind = Column(Text, nullable=False, default="api_key", server_default="api_key")
    name = Column(Text, nullable=False)
    client_id = Column(Text, nullable=True)
    token_hash = Column(Text, nullable=False, unique=True)
    token_prefix = Column(Text, nullable=False)
    refresh_hash = Column(Text, nullable=True, unique=True)
    expires_at = Column(DateTime(timezone=True), nullable=True)
    refresh_expires_at = Column(DateTime(timezone=True), nullable=True)
    last_used_at = Column(DateTime(timezone=True), nullable=True)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))

    __table_args__ = (
        Index("idx_personal_access_tokens_user", "user_id"),
    )


class OAuthClient(Base):
    """A client registered through OAuth dynamic client registration (RFC 7591).

    Public clients only: they prove possession with PKCE, so no secret is kept.
    """
    __tablename__ = "oauth_clients"

    client_id = Column(Text, primary_key=True)
    client_name = Column(Text, nullable=False)
    redirect_uris = Column(JSONB, nullable=False, default=list, server_default=text("'[]'"))
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class OAuthAuthorizationCode(Base):
    """A single-use authorization code from the consent page (10-minute life)."""
    __tablename__ = "oauth_authorization_codes"

    code_hash = Column(Text, primary_key=True)
    client_id = Column(Text, ForeignKey("oauth_clients.client_id", ondelete="CASCADE"), nullable=False)
    user_id = Column(UUID(as_uuid=False), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    redirect_uri = Column(Text, nullable=False)
    code_challenge = Column(Text, nullable=False)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    used_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), default=_now, server_default=text("NOW()"))


class JamSetupDraft(Base):
    __tablename__ = "jam_setup_drafts"

    key_hash = Column(Text, primary_key=True)
    draft = Column(JSONB, nullable=False)
    published_workspace = Column(Text, nullable=True)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)
