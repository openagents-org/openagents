# -*- coding: utf-8 -*-
"""
Workspace ownership & permission model (v1.1 slice) — the single access rule.

Contract: workspace/docs/permission-model-v1.md §3. In one paragraph: every
resource has one owner; access = owner ∪ grants (to a human, an agent or a
security group) ∪ public; there are no deny rules; agents inherit what their
human owner can access plus their own groups; machines without an agent
identity keep full access (legacy, removed in v1.2).

    allowed(P, R, right):
      owner(R) == P, or owner(R) is an agent whose owner_email == P.email  → allow
      R.visibility == public and P is in the workspace                     → allow read
      active grant on R for P (human|agent) or a group containing P       → allow
      P.kind == agent and allowed(owner-of-P as human, R, right)           → allow (inherit)
      R is a file with visibility NULL → allowed(P, its channel, right)
      P.kind == machine (no agent identity)                                 → allow (legacy)
      else                                                                  → deny
    Thread participants (channel_human_members / channel_members) count as
    grants {read, act}. "act" implies "read". Admins get METADATA only.

`app/services/visibility.py` keeps its public names and delegates here, so
the routers written against M1 keep working unchanged.
"""

from __future__ import annotations

import logging
import re
import uuid
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple, Union

from sqlalchemy import String, and_, event, false, func, literal, or_, select, true
from sqlalchemy.orm import Session

from app.models import (
    AgentService,
    Channel,
    ChannelHumanMember,
    ChannelMember,
    FileRecord,
    KnowledgeEntry,
    Node,
    ResourceGrant,
    SecurityGroup,
    SecurityGroupMember,
    User,
    Workspace,
    WorkspaceMember,
    WorkspaceMembership,
)

logger = logging.getLogger(__name__)

RIGHTS = ("read", "act", "share")
DEFAULT_RIGHTS = ["read", "act"]
RESOURCE_KINDS = ("service", "channel", "agent", "file", "knowledge", "browser_context")
GRANTEE_KINDS = ("human", "agent", "group")
PRINCIPAL_KINDS = ("human", "agent")
BUILTIN_GROUPS = (("everyone", "Everyone"), ("guest", "Guests"))

# Input alias accepted forever; stored/emitted value is "public".
_VISIBILITY_ALIASES = {"workspace": "public", "team": "public", "public": "public", "private": "private"}

_AGENT_SOURCE_RE = re.compile(r"^openagents:([A-Za-z0-9][A-Za-z0-9_.\-]*)$")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _norm(email: Optional[str]) -> Optional[str]:
    e = (email or "").strip().lower()
    return e or None


def normalize_visibility(value: Optional[str], default: Optional[str] = None) -> Optional[str]:
    """'workspace' → 'public' alias; unknown → None (caller validates)."""
    if value is None:
        return default
    v = str(value).strip().lower()
    if not v:
        return default
    return _VISIBILITY_ALIASES.get(v)


def normalize_rights(rights: Optional[Iterable[str]]) -> List[str]:
    if not rights:
        return list(DEFAULT_RIGHTS)
    out = [r for r in RIGHTS if r in {str(x).strip().lower() for x in rights}]
    return out or list(DEFAULT_RIGHTS)


def _has_right(rights, right: str) -> bool:
    rights = rights or []
    if right in rights:
        return True
    return right == "read" and "act" in rights


# ---------------------------------------------------------------------------
# Agent identity on machine calls
# ---------------------------------------------------------------------------

_request_agent_name: ContextVar[Optional[str]] = ContextVar("request_agent_name", default=None)


def set_request_agent_name(name: Optional[str]):
    """Stash the agent identity of the current request (set by the
    X-Agent-Name middleware in app/main.py). Returns the token to reset."""
    return _request_agent_name.set(_clean_agent_name(name))


def reset_request_agent_name(token) -> None:
    _request_agent_name.reset(token)


def get_request_agent_name() -> Optional[str]:
    return _request_agent_name.get()


def _clean_agent_name(name) -> Optional[str]:
    if not isinstance(name, str):
        return None
    n = name.strip()
    if not n or len(n) > 200 or any(c.isspace() for c in n):
        return None
    return n


def agent_name_from_source(source) -> Optional[str]:
    """'openagents:<name>' → name; anything else → None."""
    if not isinstance(source, str):
        return None
    m = _AGENT_SOURCE_RE.match(source.strip())
    return m.group(1) if m else None


def agent_name_from_request(headers=None, query=None, body=None) -> Optional[str]:
    """The agent an authenticated machine call acts for (shared helper in
    app.services.agent_identity: header X-Agent-Name, else source=openagents:<name>)."""
    from app.services.agent_identity import agent_name_from_request as _shared
    return _shared(headers, query, body)


# ---------------------------------------------------------------------------
# Principals
# ---------------------------------------------------------------------------

class Principal:
    """Resolved caller for access decisions.

    kind: "human" (signed-in person, or an anonymous visitor with email None),
          "agent" (machine credential + agent identity), "machine" (machine
          credential without identity — legacy full access).
    """

    __slots__ = ("kind", "email", "role", "agent_name", "owner_email", "workspace_id", "_group_ids")

    def __init__(self, kind: str, email: Optional[str] = None, role: Optional[str] = None,
                 agent_name: Optional[str] = None, owner_email: Optional[str] = None,
                 workspace_id: Optional[str] = None):
        self.kind = kind
        self.email = _norm(email)
        self.role = role
        self.agent_name = agent_name
        self.owner_email = _norm(owner_email)
        self.workspace_id = str(workspace_id) if workspace_id else None
        self._group_ids: Optional[Set[str]] = None

    # -- compat with the M1 Viewer -----------------------------------------
    @property
    def machine(self) -> bool:
        return self.kind == "machine"

    @property
    def is_human(self) -> bool:
        """Compat: "subject to filtering" (not a legacy machine credential)."""
        return self.kind != "machine"

    @property
    def is_agent(self) -> bool:
        return self.kind == "agent"

    @property
    def is_admin(self) -> bool:
        from app.access import role_at_least
        return self.machine or role_at_least(self.role, "admin")

    @property
    def is_guest(self) -> bool:
        return self.kind == "human" and self.role == "guest"

    @property
    def label(self) -> str:
        if self.kind == "agent":
            return f"openagents:{self.agent_name}"
        if self.email:
            return f"human:{self.email}"
        return "machine" if self.machine else "anonymous"

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"Principal({self.kind}, {self.email or self.agent_name})"


def is_machine_caller(workspace: Optional[Workspace], token: Optional[str], db: Optional[Session] = None) -> bool:
    """True when the caller presented a machine credential: the workspace
    token, or (when `db` is given) a per-device token of this workspace."""
    if not token:
        return False
    if workspace is None:
        return True
    if workspace.password_hash and token == workspace.password_hash:
        return True
    if db is not None:
        row = db.execute(
            select(Node.id).where(Node.token == token, Node.workspace_id == workspace.id,
                                  Node.scope_channel.is_(None))
        ).first()
        return row is not None
    return False


def caller_email(db: Session, authorization: Optional[str]) -> Optional[str]:
    if not authorization:
        return None
    from app.access import resolve_current_user
    try:
        user = resolve_current_user(db, authorization)
    except Exception:
        return None
    return _norm(user.email) if user else None


def _load_workspace(db: Session, workspace: Union[Workspace, str, None]) -> Optional[Workspace]:
    if workspace is None or isinstance(workspace, Workspace):
        return workspace
    return db.execute(select(Workspace).where(Workspace.id == str(workspace))).scalar_one_or_none()


def role_for_email(db: Session, workspace: Workspace, email: Optional[str]) -> Optional[str]:
    """Membership role of `email` in `workspace` (membership row, else the
    legacy creator/collaborator match). None when not a member."""
    email = _norm(email)
    if not email:
        return None
    user = db.execute(select(User).where(User.email == email)).scalar_one_or_none()
    if user is not None:
        m = db.execute(
            select(WorkspaceMembership.role).where(
                WorkspaceMembership.workspace_id == workspace.id,
                WorkspaceMembership.user_id == user.id,
            )
        ).first()
        if m is not None:
            return m[0]
    if _norm(workspace.creator_email) == email:
        return "owner"
    for c in (workspace.collaborators or []):
        if c.email == email:
            r = c.role or "editor"
            return "member" if r == "editor" else ("guest" if r == "guest" else "viewer")
    return None


def workspace_member_emails(db: Session, workspace: Workspace, emails: Iterable[str]) -> Set[str]:
    """Which of these addresses belong to the workspace: those role_for_email
    gives a role, for any number of people in one query."""
    emails = {_norm(e) for e in emails} - {None}
    if not emails:
        return set()
    joined = set(db.execute(
        select(User.email)
        .join(WorkspaceMembership, WorkspaceMembership.user_id == User.id)
        .where(WorkspaceMembership.workspace_id == workspace.id, User.email.in_(emails))
    ).scalars().all())
    return joined | (emails & {_norm(workspace.creator_email), *(c.email for c in workspace.collaborators or [])})


def can_manage_thread_settings(db, principal, channel):
    """Normal thread controls require ownership or an admin who has joined."""
    if principal.machine:
        return True
    email = principal.owner_email if principal.is_agent else principal.email
    if not email:
        return False
    if email == _norm(channel.owner_email):
        return True
    return principal.is_admin and email in channel_participant_emails(db, channel)


def resolve_principal(db: Session, workspace: Union[Workspace, str, None], token: Optional[str],
                      authorization: Optional[str], agent_name: Optional[str] = None) -> Principal:
    """A signed-in person is a person even when the client also sends the
    workspace token (the web app does). A machine credential with an agent
    identity (X-Agent-Name header / explicit `agent_name`) is that agent;
    without one it is a legacy machine. Neither → an anonymous visitor."""
    ws = _load_workspace(db, workspace)
    wid = str(ws.id) if ws is not None else (str(workspace) if isinstance(workspace, str) else None)
    email = caller_email(db, authorization)
    if email:
        role = None
        if ws is not None:
            from app.access import resolve_user_role
            role = resolve_user_role(db, ws, authorization)
        return Principal("human", email=email, role=role, workspace_id=wid)
    # A failed/expired person credential must never become a privileged machine.
    from app.access import repeats_machine_token
    if authorization and not repeats_machine_token(token, authorization):
        return Principal("human", email=None, workspace_id=wid)
    if token and is_machine_caller(ws, token, db):
        name = _clean_agent_name(agent_name) or get_request_agent_name()
        if name and wid:
            member = db.execute(
                select(WorkspaceMember).where(
                    WorkspaceMember.workspace_id == wid,
                    WorkspaceMember.agent_name == name,
                )
            ).scalar_one_or_none()
            if member is not None:
                if ws is not None and ws.legacy_machine_access and not member.owner_email:
                    return Principal("machine", agent_name=member.agent_name, workspace_id=wid)
                return Principal("agent", agent_name=member.agent_name, owner_email=member.owner_email,
                                 workspace_id=wid)
        return Principal("machine", workspace_id=wid)
    if ws is not None and ws.legacy_machine_access and not ws.password_hash and not ws.require_login:
        return Principal("machine", workspace_id=wid)
    return Principal("human", email=None, workspace_id=wid)


# ---------------------------------------------------------------------------
# Security groups
# ---------------------------------------------------------------------------

def get_or_create_builtin_groups(db: Session, workspace_id: str) -> Dict[str, SecurityGroup]:
    """{'everyone': group, 'guest': group} — created lazily per workspace."""
    workspace_id = str(workspace_id)
    rows = db.execute(
        select(SecurityGroup).where(
            SecurityGroup.workspace_id == workspace_id,
            SecurityGroup.kind.in_([k for k, _ in BUILTIN_GROUPS]),
        )
    ).scalars().all()
    out = {g.kind: g for g in rows}
    if all(kind in out for kind, _ in BUILTIN_GROUPS):
        return out
    # Race-safe creation (ON CONFLICT DO NOTHING) on the session's connection,
    # then re-read through the ORM.
    _ensure_builtin_groups_conn(db.connection(), workspace_id)
    rows = db.execute(
        select(SecurityGroup).where(
            SecurityGroup.workspace_id == workspace_id,
            SecurityGroup.kind.in_([k for k, _ in BUILTIN_GROUPS]),
        )
    ).scalars().all()
    return {g.kind: g for g in rows}


def builtin_group_ids(db: Session, workspace_id: str) -> Dict[str, str]:
    """Read-only {kind: id} of the builtins that exist (hot path: never
    writes; a workspace without them has no grants targeting them either)."""
    rows = db.execute(
        select(SecurityGroup.kind, SecurityGroup.id).where(
            SecurityGroup.workspace_id == str(workspace_id),
            SecurityGroup.kind.in_([k for k, _ in BUILTIN_GROUPS]),
        )
    ).all()
    return {k: i for k, i in rows}


def _insert_ignore(connection, table, values: dict, conflict_cols: Sequence[str]) -> None:
    """INSERT … ON CONFLICT DO NOTHING through Core (so column types — the
    UUID columns in particular — get their bind processing on every dialect)."""
    name = connection.dialect.name
    if name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as _insert
        stmt = _insert(table).values(**values).on_conflict_do_nothing(index_elements=list(conflict_cols))
    elif name == "sqlite":
        from sqlalchemy.dialects.sqlite import insert as _insert
        stmt = _insert(table).values(**values).on_conflict_do_nothing(index_elements=list(conflict_cols))
    else:  # pragma: no cover - other dialects: best effort
        from sqlalchemy import insert as _insert
        stmt = _insert(table).values(**values)
    connection.execute(stmt)


def _ensure_builtin_groups_conn(connection, workspace_id: str) -> Dict[str, str]:
    """Connection-level twin of get_or_create_builtin_groups (used inside the
    WorkspaceMember after_insert hook, where no Session is available).
    Race-safe via ON CONFLICT DO NOTHING."""
    t = SecurityGroup.__table__
    out: Dict[str, str] = {}
    for kind, name in BUILTIN_GROUPS:
        _insert_ignore(connection, t, {
            "id": str(uuid.uuid4()), "workspace_id": str(workspace_id), "name": name, "slug": kind,
            "kind": kind, "created_by": "system", "created_at": _now(),
        }, ("workspace_id", "slug"))
        row = connection.execute(
            select(t.c.id).where(t.c.workspace_id == str(workspace_id), t.c.slug == kind)
        ).first()
        if row is not None:
            out[kind] = row[0]
    return out



def workspace_human_roles(db: Session, workspace: Workspace) -> Dict[str, str]:
    """{email: role} for every human in the workspace (memberships ∪ legacy
    collaborators ∪ creator). Membership rows win."""
    out: Dict[str, str] = {}
    creator = _norm(workspace.creator_email)
    if creator:
        out[creator] = "owner"
    for c in (workspace.collaborators or []):
        if c.email and c.email not in out:
            r = c.role or "editor"
            out[c.email] = "member" if r == "editor" else ("guest" if r == "guest" else "viewer")
    rows = db.execute(
        select(User.email, WorkspaceMembership.role)
        .join(WorkspaceMembership, WorkspaceMembership.user_id == User.id)
        .where(WorkspaceMembership.workspace_id == workspace.id)
    ).all()
    for email, role in rows:
        if email:
            out[_norm(email)] = role
    return out


def workspace_human_role(db: Session, workspace: Workspace, email: Optional[str]) -> Optional[str]:
    """One person's entry from workspace_human_roles, without loading everyone."""
    email = _norm(email)
    if not email:
        return None
    role = db.execute(
        select(WorkspaceMembership.role)
        .join(User, WorkspaceMembership.user_id == User.id)
        .where(WorkspaceMembership.workspace_id == workspace.id, func.lower(User.email) == email)
        .limit(1)
    ).scalar()
    if role:
        return role
    for c in (workspace.collaborators or []):
        if _norm(c.email) == email:
            r = c.role or "editor"
            return "member" if r == "editor" else ("guest" if r == "guest" else "viewer")
    return "owner" if _norm(workspace.creator_email) == email else None


def group_members(db: Session, workspace: Workspace, group: SecurityGroup) -> List[dict]:
    """Members of a group: explicit rows for custom groups; derived for the
    builtins (everyone = all humans + all agents; guest = humans with role
    guest)."""
    if group.kind == "custom":
        rows = db.execute(
            select(SecurityGroupMember).where(SecurityGroupMember.group_id == group.id)
            .order_by(SecurityGroupMember.created_at.asc())
        ).scalars().all()
        return [{
            "principal_kind": r.principal_kind,
            "principal_id": r.principal_id,
            "added_by": r.added_by,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        } for r in rows]
    humans = workspace_human_roles(db, workspace)
    out = []
    for email, role in sorted(humans.items()):
        if group.kind == "guest" and role != "guest":
            continue
        out.append({"principal_kind": "human", "principal_id": email, "added_by": None, "created_at": None})
    if group.kind == "everyone":
        agents = db.execute(
            select(WorkspaceMember.agent_name).where(
                WorkspaceMember.workspace_id == workspace.id,
                WorkspaceMember.status != "removed",
            ).order_by(WorkspaceMember.agent_name.asc())
        ).scalars().all()
        out.extend({"principal_kind": "agent", "principal_id": a, "added_by": None, "created_at": None}
                   for a in agents)
    return out


def _explicit_group_ids(db: Session, workspace_id: str, pairs: Sequence[Tuple[str, str]]) -> Set[str]:
    pairs = [(k, i) for k, i in pairs if k and i]
    if not pairs:
        return set()
    conds = [
        (SecurityGroupMember.principal_kind == k) & (SecurityGroupMember.principal_id == i)
        for k, i in pairs
    ]
    return set(db.execute(
        select(SecurityGroupMember.group_id)
        .join(SecurityGroup, SecurityGroup.id == SecurityGroupMember.group_id)
        .where(SecurityGroup.workspace_id == str(workspace_id), or_(*conds))
    ).scalars().all())


def principal_group_ids(db: Session, workspace_id: str, principal: Principal) -> Set[str]:
    """Groups containing the principal: derived builtins + explicit rows. An
    agent also carries its owner's groups (inheritance). Cached on the
    principal for the request.

    `everyone` = everyone who is in the workspace. That includes a human the
    workspace let in but could not name (an open workspace's visitor, or a
    token-only client posting as ``human:user`` with no sender email — the
    Launcher/CLI path): they could already see every team agent in M1, and
    the `everyone` grant is the model's equivalent of "public" for agents.
    Only explicit (custom-group / direct) grants need an identity."""
    if principal._group_ids is not None:
        return principal._group_ids
    ids: Set[str] = set()
    if not principal.machine:
        builtin = builtin_group_ids(db, workspace_id)
        if builtin.get("everyone"):
            ids.add(builtin["everyone"])
        if principal.is_guest and builtin.get("guest"):
            ids.add(builtin["guest"])
        pairs: List[Tuple[str, str]] = []
        if principal.kind == "human" and principal.email:
            pairs.append(("human", principal.email))
        if principal.kind == "agent":
            pairs.append(("agent", principal.agent_name))
            if principal.owner_email:
                pairs.append(("human", principal.owner_email))
        if pairs:
            ids |= _explicit_group_ids(db, workspace_id, pairs)
    principal._group_ids = ids
    return ids


def _identity_pairs(db: Session, workspace_id: str, principal: Principal) -> List[Tuple[str, str]]:
    """Every grantee (kind, id) that reaches this principal: itself, its
    groups, and — for an agent — its owner and the owner's groups."""
    pairs: List[Tuple[str, str]] = []
    if principal.kind == "human" and principal.email:
        pairs.append(("human", principal.email))
    elif principal.kind == "agent":
        pairs.append(("agent", principal.agent_name))
        if principal.owner_email:
            pairs.append(("human", principal.owner_email))
    pairs.extend(("group", gid) for gid in principal_group_ids(db, workspace_id, principal))
    return pairs


# ---------------------------------------------------------------------------
# Resources
# ---------------------------------------------------------------------------

class Resource:
    __slots__ = ("kind", "id", "owner", "visibility", "channel_name", "obj")

    def __init__(self, kind: str, id: str, owner: Optional[str], visibility: Optional[str],
                 channel_name: Optional[str] = None, obj=None):
        self.kind = kind
        self.id = id
        self.owner = owner
        self.visibility = visibility
        self.channel_name = channel_name
        self.obj = obj


def owner_label_for(owner: Optional[str]) -> Optional[str]:
    """'human:<email>' → '<email>'; 'openagents:<agent>' → '@<agent>'."""
    if not owner:
        return None
    if owner.startswith("human:"):
        return owner[len("human:"):]
    if owner.startswith("openagents:"):
        return "@" + owner[len("openagents:"):]
    return owner


def principal_owner_string(principal: Principal) -> Optional[str]:
    if principal.kind == "agent":
        return f"openagents:{principal.agent_name}"
    if principal.email:
        return f"human:{principal.email}"
    return None


def resource_for_channel(channel: Channel) -> Resource:
    owner = f"human:{_norm(channel.owner_email)}" if _norm(channel.owner_email) else None
    return Resource("channel", channel.name, owner, normalize_visibility(channel.visibility, "public") or "public",
                    channel_name=channel.name, obj=channel)


def resource_for_agent(member: WorkspaceMember) -> Resource:
    owner = f"human:{_norm(member.owner_email)}" if _norm(member.owner_email) else None
    return Resource("agent", member.agent_name, owner, None, obj=member)


def _builtin_assistant_names(db: Session, workspace_id: str, principal: Principal) -> Set[str]:
    """Each signed-in member can use the server-managed assistant personally.

    Check both the provisioned member and its server-managed config; an agent
    merely calling itself Yumi or declaring a cloud type must not qualify.
    This grants use only, never management or access to other resources.
    """
    from app.models import CloudAgentConfig
    from app.services.yumi import YUMI_AGENT_NAME, YUMI_AGENT_TYPE, YUMI_PROVIDER
    wid = str(workspace_id)
    if principal.workspace_id != wid:
        return set()
    if principal.kind == "human":
        ws = db.get(Workspace, wid)
        if not principal.email or ws is None or not role_for_email(db, ws, principal.email):
            return set()
    elif principal.kind == "agent":
        caller = db.get(WorkspaceMember, (wid, principal.agent_name))
        if caller is None or caller.status == "removed":
            return set()
    else:
        return set()
    return set(db.execute(select(WorkspaceMember.agent_name).join(
        CloudAgentConfig,
        (CloudAgentConfig.workspace_id == WorkspaceMember.workspace_id)
        & (CloudAgentConfig.agent_name == WorkspaceMember.agent_name),
    ).where(
        WorkspaceMember.workspace_id == wid,
        WorkspaceMember.agent_name == YUMI_AGENT_NAME,
        WorkspaceMember.agent_type == YUMI_AGENT_TYPE,
        WorkspaceMember.status != "removed",
        CloudAgentConfig.provider == YUMI_PROVIDER,
    )).scalars().all())


def resource_for_file(record: FileRecord) -> Resource:
    owner = record.owner or record.uploaded_by
    vis = normalize_visibility(record.visibility, None)
    if vis is None and not record.channel_name:
        vis = "public"  # unattached legacy files stay reachable
    return Resource("file", record.id, owner, vis, channel_name=record.channel_name, obj=record)


_DM_WITH_PERSON = re.compile(r"dm:.*human:.*@", re.S)


def dm_file_parties(channel_name: Optional[str], owner: Optional[str]) -> Optional[Set[str]]:
    """Addresses a file attached in a direct message belongs to; None when the
    file is not from a private DM. DMs have no Channel row, so without this a
    file inheriting from `dm:...` would fall through to "the thread is gone,
    open to everyone". The web names a DM `dm:<a>,<b>`; the agent connector
    names its side after the peer alone (`dm:<peer>`), the agent being the
    owner. Like DM messages (events._dm_privacy_clause), a DM with no
    signed-in person in it — agent to agent, or a legacy `human:user` one —
    is not private. Nor is a file whose owner is a person nobody can be
    matched to (`human:user`, what the web uploaded as before files had
    owners): no rule could give it back to the two sides, so it keeps the
    access it always had instead of vanishing for both."""
    name = (channel_name or "").lower()
    who = (owner or "").lower()
    if not name.startswith("dm:"):
        return None
    if who.startswith("human:") and "@" not in who[6:]:
        return None
    if not _DM_WITH_PERSON.match(name) and not (who.startswith("human:") and "@" in who[6:]):
        return None
    # Read exactly as _dm_file_clause matches in SQL. The file's owner must be
    # one side of the DM; a file filed under someone else's DM (or a name that
    # is not a pair) belongs to its owner alone.
    pair = name[3:]
    if "," in pair:
        a, _, b = pair.partition(",")
        parties = {a, b} if "," not in b and who in (a, b) else {who}
    else:
        parties = {pair, who}
    parties.discard("")
    return parties


def _dm_file_clause(addresses: Set[str]):
    """SQL: the file's private DM (either naming) lists one of these addresses."""
    name = func.lower(FileRecord.channel_name)
    owner = func.lower(func.coalesce(func.nullif(FileRecord.owner, ""), FileRecord.uploaded_by))
    clauses = []
    for address in addresses:
        clauses += [
            # `dm:<a>,<b>`: the owner is one side and this address the other.
            # (An owner holding a comma is no side of a pair: dm_file_parties.)
            and_(name == literal(f"dm:{address},", String) + owner, ~owner.contains(",")),
            and_(name == literal("dm:", String) + owner + literal(f",{address}", String), ~owner.contains(",")),
            # `dm:<peer>` (connector naming): the peer.
            name == f"dm:{address}",
            # The owner is always a party.
            and_(name.like("dm:%"), owner == address),
        ]
    return or_(*clauses) if clauses else false()


def _dm_addresses(principal: "Principal", with_owner: bool = True) -> Set[str]:
    """The DM addresses a principal reads DM files as. An agent also reads as
    its owner, the same inheritance explain() applies; explain() itself asks
    without it and reaches the owner through its own recursion."""
    if principal.kind == "human" and principal.email:
        return {f"human:{principal.email.strip().lower()}"}
    if principal.kind == "agent" and principal.agent_name:
        addresses = {f"openagents:{principal.agent_name.strip().lower()}"}
        if with_owner and principal.owner_email:
            addresses.add(f"human:{principal.owner_email.strip().lower()}")
        return addresses
    return set()


def resource_for_knowledge(entry: KnowledgeEntry) -> Resource:
    owner = entry.owner or entry.created_by
    return Resource("knowledge", entry.id, owner, normalize_visibility(entry.visibility, "public") or "public",
                    obj=entry)


def load_resource(db: Session, workspace_id: str, kind: str, resource_id: str) -> Optional[Resource]:
    wid = str(workspace_id)
    if kind == "service":
        service = db.execute(select(AgentService).where(AgentService.workspace_id == wid, AgentService.id == resource_id)).scalar_one_or_none()
        return Resource("service", service.id, f"human:{service.owner_email}", None, obj=service) if service else None
    if kind == "channel":
        ch = db.execute(select(Channel).where(Channel.workspace_id == wid, Channel.name == resource_id,
                                              Channel.status != "deleted")).scalar_one_or_none()
        return resource_for_channel(ch) if ch else None
    if kind == "agent":
        m = db.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == wid,
                                                     WorkspaceMember.agent_name == resource_id,
                                                     WorkspaceMember.status != "removed")).scalar_one_or_none()
        return resource_for_agent(m) if m else None
    if kind == "file":
        f = db.execute(select(FileRecord).where(FileRecord.workspace_id == wid,
                                                FileRecord.id == resource_id)).scalar_one_or_none()
        return resource_for_file(f) if f else None
    if kind == "knowledge":
        k = db.execute(select(KnowledgeEntry).where(KnowledgeEntry.workspace_id == wid,
                                                    KnowledgeEntry.id == resource_id)).scalar_one_or_none()
        return resource_for_knowledge(k) if k else None
    if kind == "browser_context":
        return Resource("browser_context", resource_id, None, "public")
    return None


# ---------------------------------------------------------------------------
# Grants
# ---------------------------------------------------------------------------

def _grant_is_live(g: ResourceGrant, now: Optional[datetime] = None) -> bool:
    if g.revoked_at is not None:
        return False
    if g.expires_at is not None:
        exp = g.expires_at if g.expires_at.tzinfo else g.expires_at.replace(tzinfo=timezone.utc)
        if exp <= (now or _now()):
            return False
    return True


def active_grants(db: Session, workspace_id: str, resource_kind: Optional[str] = None,
                  resource_id: Optional[str] = None, grantee: Optional[Tuple[str, str]] = None) -> List[ResourceGrant]:
    q = select(ResourceGrant).where(
        ResourceGrant.workspace_id == str(workspace_id),
        ResourceGrant.revoked_at.is_(None),
    )
    if resource_kind:
        q = q.where(ResourceGrant.resource_kind == resource_kind)
    if resource_id is not None:
        q = q.where(ResourceGrant.resource_id == resource_id)
    if grantee:
        q = q.where(ResourceGrant.grantee_kind == grantee[0], ResourceGrant.grantee_id == grantee[1])
    now = _now()
    return [g for g in db.execute(q.order_by(ResourceGrant.created_at.asc())).scalars().all()
            if _grant_is_live(g, now)]


def grants_for_pairs(db: Session, workspace_id: str, pairs: Sequence[Tuple[str, str]],
                     resource_kind: Optional[str] = None,
                     resource_ids: Optional[Iterable[str]] = None) -> List[ResourceGrant]:
    """Active grants reaching any of the (grantee_kind, grantee_id) pairs."""
    pairs = [(k, i) for k, i in pairs if k and i]
    if not pairs:
        return []
    conds = [(ResourceGrant.grantee_kind == k) & (ResourceGrant.grantee_id == i) for k, i in pairs]
    q = select(ResourceGrant).where(
        ResourceGrant.workspace_id == str(workspace_id),
        ResourceGrant.revoked_at.is_(None),
        or_(*conds),
    )
    if resource_kind:
        q = q.where(ResourceGrant.resource_kind == resource_kind)
    if resource_ids is not None:
        ids = list(resource_ids)
        if not ids:
            return []
        q = q.where(ResourceGrant.resource_id.in_(ids))
    now = _now()
    return [g for g in db.execute(q).scalars().all() if _grant_is_live(g, now)]


def create_grant(db: Session, workspace_id: str, *, resource_kind: str, resource_id: str,
                 grantee_kind: str, grantee_id: str, rights: Optional[Iterable[str]] = None,
                 scope=None, expires_at: Optional[datetime] = None, budget=None,
                 granted_by: Optional[str] = None, note: Optional[str] = None) -> Tuple[ResourceGrant, bool]:
    """Idempotent on (resource, grantee, rights): returns (grant, created)."""
    from app.services.personal_assistant import require_group_agent, require_shareable_channel
    if resource_kind == "agent":
        require_group_agent(db, workspace_id, resource_id)
    elif resource_kind == "channel":
        resource = load_resource(db, workspace_id, "channel", resource_id)
        if resource is not None:
            require_shareable_channel(db, resource.obj)
    if grantee_kind == "human":
        grantee_id = _norm(grantee_id) or grantee_id
    rights = normalize_rights(rights)
    for g in active_grants(db, workspace_id, resource_kind, resource_id, (grantee_kind, grantee_id)):
        if sorted(g.rights or []) == sorted(rights) and g.expires_at == expires_at:
            return g, False
    g = ResourceGrant(
        id=str(uuid.uuid4()), workspace_id=str(workspace_id), resource_kind=resource_kind,
        resource_id=resource_id, grantee_kind=grantee_kind, grantee_id=grantee_id, rights=rights,
        scope=scope, expires_at=expires_at, budget=budget, granted_by=granted_by, note=note,
    )
    db.add(g)
    db.flush()
    return g, True


def revoke_grant(db: Session, grant: ResourceGrant, by: Optional[str]) -> None:
    if grant.revoked_at is None:
        grant.revoked_at = _now()
        grant.revoked_by = by
        db.flush()


def revoke_grants(db: Session, workspace_id: str, *, resource_kind: str, resource_id: str,
                  grantee_kind: str, grantee_id: str, by: Optional[str]) -> int:
    if grantee_kind == "human":
        grantee_id = _norm(grantee_id) or grantee_id
    n = 0
    for g in active_grants(db, workspace_id, resource_kind, resource_id, (grantee_kind, grantee_id)):
        revoke_grant(db, g, by)
        n += 1
    return n




# ---------------------------------------------------------------------------
# The rule
# ---------------------------------------------------------------------------

class Explanation:
    __slots__ = ("allowed", "reason", "text")

    def __init__(self, allowed: bool, reason: str, text: str):
        self.allowed = allowed
        self.reason = reason
        self.text = text

    def as_dict(self) -> dict:
        return {"allowed": self.allowed, "reason": self.reason, "text": self.text}


def _owner_matches(db: Session, workspace_id: str, principal: Principal, owner: Optional[str]) -> bool:
    if not owner:
        return False
    if owner.startswith("human:"):
        email = _norm(owner[len("human:"):])
        if not email or "@" not in email:
            return False
        # A person owns it. (Their agents reach it through inheritance, which
        # is reported as such — not as ownership.)
        return principal.kind == "human" and principal.email == email
    if owner.startswith("openagents:"):
        agent = owner[len("openagents:"):]
        if principal.kind == "agent":
            return principal.agent_name == agent
        if principal.kind == "human" and principal.email:
            m = db.execute(
                select(WorkspaceMember.owner_email).where(
                    WorkspaceMember.workspace_id == str(workspace_id),
                    WorkspaceMember.agent_name == agent,
                )
            ).first()
            return bool(m) and _norm(m[0]) == principal.email
    return False


def _is_participant(db: Session, principal: Principal, channel: Channel) -> bool:
    if principal.kind == "human" and principal.email:
        row = db.execute(
            select(ChannelHumanMember.user_email).where(
                ChannelHumanMember.channel_id == channel.id,
                ChannelHumanMember.user_email == principal.email,
            )
        ).first()
        return row is not None
    if principal.kind == "agent":
        row = db.execute(
            select(ChannelMember.agent_name).where(
                ChannelMember.channel_id == channel.id,
                ChannelMember.agent_name == principal.agent_name,
            )
        ).first()
        return row is not None
    return False


def _owner_principal(db: Session, workspace_id: str, principal: Principal) -> Optional[Principal]:
    """The agent's human owner as a principal (for inheritance)."""
    if principal.kind != "agent" or not principal.owner_email:
        return None
    ws = _load_workspace(db, workspace_id)
    role = role_for_email(db, ws, principal.owner_email) if ws is not None else None
    return Principal("human", email=principal.owner_email, role=role, workspace_id=str(workspace_id))


def thread_shared_agent_names(db: Session, workspace_id: str, principal: Principal) -> Set[str]:
    """Agents opted in by their owner, shared only with current thread members.

    This grants read/act, never share. Existing grants are independent. Removing
    either person or the agent from the thread ends this path to access.
    """
    from sqlalchemy.orm import aliased
    from app.models import ChannelAgentSharing
    email = principal.owner_email if principal.is_agent else principal.email
    if not email:
        return set()
    # Few workspaces opt in at all. Probe for that first: PostgreSQL spends far
    # longer planning the seven-way join below than executing it.
    if db.execute(
        select(ChannelAgentSharing.channel_id)
        .join(Channel, Channel.id == ChannelAgentSharing.channel_id)
        .where(Channel.workspace_id == str(workspace_id), ChannelAgentSharing.enabled.is_(True))
        .limit(1)
    ).first() is None:
        return set()
    recipient = aliased(ChannelHumanMember)
    owner = aliased(ChannelHumanMember)
    return set(db.execute(
        select(WorkspaceMember.agent_name)
        .join(ChannelMember, ChannelMember.agent_name == WorkspaceMember.agent_name)
        .join(Channel, Channel.id == ChannelMember.channel_id)
        .join(ChannelAgentSharing, ChannelAgentSharing.channel_id == Channel.id)
        .join(recipient, recipient.channel_id == Channel.id)
        .join(owner, owner.channel_id == Channel.id)
        .where(Channel.workspace_id == str(workspace_id),
               WorkspaceMember.workspace_id == str(workspace_id),
               WorkspaceMember.status != "removed",
               ChannelAgentSharing.enabled.is_(True),
               ChannelAgentSharing.owner_email == func.lower(WorkspaceMember.owner_email),
               owner.user_email == ChannelAgentSharing.owner_email,
               recipient.user_email == email)
    ).scalars().all())


def explain(db: Session, principal: Principal, resource: Resource, right: str = "read",
            workspace_id: Optional[str] = None, _depth: int = 0, include_thread_sharing: bool = True) -> Explanation:
    """Why may (or may not) the principal exercise `right` on `resource`."""
    wid = str(workspace_id or principal.workspace_id or "")
    if principal.machine:
        return Explanation(True, "machine", "Machine credential without agent identity (legacy full access).")

    from app.services.personal_assistant import is_personal_channel, is_yumi
    if resource.kind == "channel" and resource.obj is not None and is_personal_channel(db, resource.obj):
        own = principal.kind == "human" and principal.email == _norm(resource.obj.owner_email)
        # The assistant reads its conversations server-side; a token caller
        # naming itself "yumi" gets no more than that agent's owner could see.
        assistant = (principal.kind == "agent" and principal.agent_name == "yumi"
                     and bool(principal.owner_email) and principal.owner_email == _norm(resource.obj.owner_email))
        return Explanation(bool((own or assistant) and right in ("read", "act")), "personal", "This is a personal Yumi conversation.")
    if resource.kind == "agent" and is_yumi(db, wid, resource.id):
        usable = principal.kind == "human" and resource.id in _builtin_assistant_names(db, wid, principal)
        return Explanation(bool(usable and right in ("read", "act")), "personal", "Yumi is a personal assistant and cannot be shared.")

    if _owner_matches(db, wid, principal, resource.owner):
        return Explanation(True, "owner", "You own this.")


    if resource.visibility == "public" and right in ("read", "act"):
        return Explanation(True, "public", "This is public to everyone in the workspace.")

    if resource.kind == "channel" and resource.obj is not None and right in ("read", "act"):
        if _is_participant(db, principal, resource.obj):
            return Explanation(True, "participant", "You are a participant of this thread.")

    if wid:
        pairs = _identity_pairs(db, wid, principal)
        grants = grants_for_pairs(db, wid, pairs, resource.kind, [resource.id])
        direct = [g for g in grants if g.grantee_kind != "group" and _has_right(g.rights, right)]
        if direct:
            g = direct[0]
            if (principal.kind == "agent" and g.grantee_kind == "human"):
                return Explanation(True, "inherited_from_owner",
                                   f"Your owner ({g.grantee_id}) was granted access, and you inherit it.")
            return Explanation(True, "grant", f"You were granted access by {g.granted_by or 'the owner'}.")
        via_group = [g for g in grants if g.grantee_kind == "group" and _has_right(g.rights, right)]
        if via_group:
            g = via_group[0]
            grp = db.execute(select(SecurityGroup).where(SecurityGroup.id == g.grantee_id)).scalar_one_or_none()
            name = grp.name if grp else "a group"
            return Explanation(True, f"group:{name}", f"Granted to the group “{name}”, which includes you.")

    if include_thread_sharing and resource.kind == "agent" and right in ("read", "act") and wid:
        if resource.id in thread_shared_agent_names(db, wid, principal):
            return Explanation(True, "thread_sharing", "The owner shared this agent with the people in your thread.")

    if principal.kind == "agent" and _depth == 0:
        owner = _owner_principal(db, wid, principal)
        if owner is not None:
            inner = explain(db, owner, resource, right, wid, _depth=1, include_thread_sharing=include_thread_sharing)
            if inner.allowed:
                return Explanation(True, "inherited_from_owner",
                                   f"Your owner ({owner.email}) can access this ({inner.reason}); you inherit it.")

    dm_parties = dm_file_parties(resource.channel_name, resource.owner) if resource.kind == "file" else None
    if dm_parties is not None and resource.visibility is None:
        if right in ("read", "act") and dm_parties & _dm_addresses(principal, with_owner=False):
            return Explanation(True, "participant", "You are part of the direct message this file was sent in.")
    elif resource.kind == "file" and resource.visibility is None and resource.channel_name and _depth < 2:
        ch = db.execute(select(Channel).where(Channel.workspace_id == wid,
                                              Channel.name == resource.channel_name)).scalar_one_or_none()
        if ch is None:
            return Explanation(True, "inherited_from_channel", "The thread this file belonged to is gone; it is open.")
        inner = explain(db, principal, resource_for_channel(ch), right, wid, _depth=_depth + 1)
        if inner.allowed:
            return Explanation(True, "inherited_from_channel", f"Attached to a thread you can access ({inner.reason}).")

    if principal.is_admin and principal.kind == "human":
        return Explanation(False, "admin_metadata", "Admins see only metadata of private things; the owner can share it.")
    return Explanation(False, "denied", "You do not have access to this.")


def allowed(db: Session, principal: Principal, resource: Resource, right: str = "read",
            workspace_id: Optional[str] = None) -> bool:
    return explain(db, principal, resource, right, workspace_id).allowed


def can_manage(db: Session, principal: Principal, resource: Resource, workspace_id: Optional[str] = None) -> bool:
    """May the principal change visibility / grants of this resource: owner,
    admin, machine, or a holder of the `share` right."""
    wid = str(workspace_id or principal.workspace_id or "")
    from app.services.personal_assistant import is_yumi, is_personal_channel
    if resource.kind == "agent" and is_yumi(db, wid, resource.id):
        return False
    if resource.kind == "channel" and resource.obj is not None and is_personal_channel(db, resource.obj):
        return False
    if resource.kind in ("agent", "service"):
        return _owner_matches(db, wid, principal, resource.owner)
    if principal.machine or (principal.kind == "human" and principal.is_admin):
        return True
    if _owner_matches(db, wid, principal, resource.owner):
        return True
    if not wid:
        return False
    pairs = _identity_pairs(db, wid, principal)
    return any(_has_right(g.rights, "share") for g in grants_for_pairs(db, wid, pairs, resource.kind, [resource.id]))


# ---------------------------------------------------------------------------
# Hot-path helpers (bulk)
# ---------------------------------------------------------------------------

def can_view_channel(db: Session, workspace_id: str, principal: Principal, channel: Channel) -> bool:
    if principal.machine:
        return True
    return allowed(db, principal, resource_for_channel(channel), "read", workspace_id)


def hidden_channel_names(db: Session, workspace_id: str, principal: Principal) -> Set[str]:
    """Private channels this principal may NOT see. Empty for machines."""
    if principal.machine:
        return set()
    from app.services.permission_cache import cached
    # Every principal attribute the computation reads joins the key.
    identity = [principal.kind, principal.email, principal.role, principal.agent_name, principal.owner_email]
    return set(cached(db, "hidden-channels", workspace_id, identity,
                      lambda: sorted(_hidden_channel_names(db, workspace_id, principal))))


def _hidden_channel_names(db: Session, workspace_id: str, principal: Principal) -> Set[str]:
    wid = str(workspace_id)
    private = db.execute(
        select(Channel.id, Channel.name, Channel.owner_email).where(
            Channel.workspace_id == wid,
            Channel.visibility == "private",
        )
    ).all()
    from app.services.personal_assistant import personal_channels
    personal = personal_channels(db, wid)
    personal_hidden = {c.name for c in personal if not (
        principal.kind == "human" and principal.email == _norm(c.owner_email)
        or principal.kind == "agent" and principal.agent_name == "yumi"
    )}
    if not private:
        return personal_hidden
    visible_ids: Set[str] = set()
    visible_names: Set[str] = set()
    emails = set()
    if principal.kind == "human" and principal.email:
        emails.add(principal.email)
    if principal.kind == "agent" and principal.owner_email:
        emails.add(principal.owner_email)
    ids = [cid for cid, _, _ in private]
    if emails:
        visible_ids |= set(db.execute(
            select(ChannelHumanMember.channel_id).where(
                ChannelHumanMember.channel_id.in_(ids),
                ChannelHumanMember.user_email.in_(list(emails)),
            )
        ).scalars().all())
        for cid, name, owner in private:
            if _norm(owner) in emails:
                visible_ids.add(cid)
    if principal.kind == "agent":
        visible_ids |= set(db.execute(
            select(ChannelMember.channel_id).where(
                ChannelMember.channel_id.in_(ids),
                ChannelMember.agent_name == principal.agent_name,
            )
        ).scalars().all())
    pairs = _identity_pairs(db, wid, principal)
    for g in grants_for_pairs(db, wid, pairs, "channel"):
        if _has_right(g.rights, "read"):
            visible_names.add(g.resource_id)
    return personal_hidden | {name for cid, name, _ in private if cid not in visible_ids and name not in visible_names}


def can_start_agent_thread(db, workspace_id, principal, member):
    return explain(db, principal, resource_for_agent(member), "act", workspace_id, include_thread_sharing=False).allowed


def directly_usable_agents(db: Session, workspace_id: str, principal: Principal,
                           members: Iterable[WorkspaceMember]) -> Set[str]:
    """The agents a person may ask for work in any thread: their own, and those
    granted to them or to a group of theirs.

    can_start_agent_thread for many agents with a fixed number of queries. The
    built-in assistant follows its own rules; leave it out of `members`."""
    owned, others = set(), []
    for m in members:
        if _owner_matches(db, workspace_id, principal, resource_for_agent(m).owner):
            owned.add(m.agent_name)
        else:
            others.append(m.agent_name)
    if not others:
        return owned
    pairs = _identity_pairs(db, workspace_id, principal)
    return owned | {g.resource_id for g in grants_for_pairs(db, workspace_id, pairs, "agent", others)
                    if _has_right(g.rights, "act")}


def can_use_agent(db: Session, workspace_id: str, principal: Principal, member: WorkspaceMember) -> bool:
    """May this principal see/mention/start requests with the agent?"""
    if principal.machine:
        return True
    if principal.kind == "agent" and principal.agent_name == member.agent_name:
        return True
    return allowed(db, principal, resource_for_agent(member), "act", workspace_id)


def hidden_agent_names(db: Session, workspace_id: str, principal: Principal,
                       members: Optional[Iterable[WorkspaceMember]] = None) -> Set[str]:
    """Agents this principal may not see. Empty for machines."""
    if principal.machine:
        return set()
    wid = str(workspace_id)
    if members is None:
        members = db.execute(
            select(WorkspaceMember).where(
                WorkspaceMember.workspace_id == wid,
                WorkspaceMember.status != "removed",
            )
        ).scalars().all()
    members = list(members)
    if not members:
        return set()
    emails = set()
    if principal.kind == "human" and principal.email:
        emails.add(principal.email)
    if principal.kind == "agent" and principal.owner_email:
        emails.add(principal.owner_email)
    granted: Set[str] = thread_shared_agent_names(db, wid, principal)
    if any(m.agent_name == "yumi" for m in members):
        granted.update(_builtin_assistant_names(db, wid, principal))
    pairs = _identity_pairs(db, wid, principal)
    for g in grants_for_pairs(db, wid, pairs, "agent", [m.agent_name for m in members]):
        if _has_right(g.rights, "read"):
            granted.add(g.resource_id)
    hidden = set()
    for m in members:
        if m.agent_name in granted:
            continue
        if _norm(m.owner_email) and _norm(m.owner_email) in emails:
            continue
        if principal.kind == "agent" and principal.agent_name == m.agent_name:
            continue
        hidden.add(m.agent_name)
    return hidden


def can_read_file(db: Session, workspace_id: str, principal: Principal, record: FileRecord) -> bool:
    if principal.machine:
        return True
    return allowed(db, principal, resource_for_file(record), "read", workspace_id)


def can_read_knowledge(db: Session, workspace_id: str, principal: Principal, entry: KnowledgeEntry) -> bool:
    if principal.machine:
        return True
    return allowed(db, principal, resource_for_knowledge(entry), "read", workspace_id)


def _owned_file_agents(db: Session, workspace_id: str, principal: Principal) -> Set[str]:
    """Request-local ownership lookup; never cache authorization across requests."""
    if principal.kind != "human" or not principal.email:
        return set()
    return set(db.execute(select(WorkspaceMember.agent_name).where(
        WorkspaceMember.workspace_id == str(workspace_id),
        func.lower(func.trim(WorkspaceMember.owner_email)) == principal.email,
    )).scalars().all())


def file_read_clause(db: Session, workspace_id: str, principal: Principal):
    """SQL equivalent of filter_files, applied before counting and pagination."""
    if principal.machine:
        return true()
    wid = str(workspace_id)
    hidden = hidden_channel_names(db, wid, principal)
    pairs = _identity_pairs(db, wid, principal)
    granted = thread_shared_agent_names(db, wid, principal)
    granted.update(g.resource_id for g in grants_for_pairs(db, wid, pairs, "file")
                   if _has_right(g.rights, "read"))
    owner = func.coalesce(func.nullif(FileRecord.owner, ""), FileRecord.uploaded_by)
    visibility = func.lower(func.trim(FileRecord.visibility))
    inherited = or_(visibility.is_(None), visibility.not_in(list(_VISIBILITY_ALIASES) + ["private"]))
    dm_name = func.lower(FileRecord.channel_name)
    dm_owner = func.lower(func.coalesce(func.nullif(FileRecord.owner, ""), FileRecord.uploaded_by, ""))
    # Twin of dm_file_parties(): only a DM with a signed-in person is private.
    from_dm = and_(dm_name.like("dm:%"), or_(dm_name.like("dm:%human:%@%"), dm_owner.like("human:%@%")),
                   ~and_(dm_owner.like("human:%"), ~dm_owner.like("human:%@%")))
    clauses = [
        visibility.in_(["public", "workspace", "team"]),
        and_(inherited, or_(FileRecord.channel_name.is_(None), FileRecord.channel_name == "",
                            and_(~from_dm, FileRecord.channel_name.not_in(hidden)))),
        and_(inherited, from_dm, _dm_file_clause(_dm_addresses(principal))),
        FileRecord.id.in_(granted),
    ]
    if principal.kind == "human" and principal.email and "@" in principal.email:
        clauses.append(and_(func.substr(owner, 1, 6) == "human:",
                            func.lower(func.trim(func.substr(owner, 7))) == principal.email))
        clauses.append(owner.in_([f"openagents:{name}" for name in _owned_file_agents(db, wid, principal)]))
    elif principal.kind == "agent" and principal.agent_name:
        clauses.append(owner == f"openagents:{principal.agent_name}")
    return or_(*clauses)


def file_metadata_many(db: Session, workspace_id: str, principal: Principal,
                       records: Sequence[FileRecord]) -> Dict[str, dict]:
    """Equivalent to resource_meta for files, with bounded batch queries."""
    if not records:
        return {}
    wid = str(workspace_id)
    resources = [resource_for_file(r) for r in records]
    channels = {r.channel_name for r in resources if r.visibility is None and r.channel_name}
    channel_visibility = dict(db.execute(select(Channel.name, Channel.visibility).where(
        Channel.workspace_id == wid, Channel.name.in_(channels))).all()) if channels else {}
    manage_all = principal.machine or (principal.kind == "human" and principal.is_admin)
    owned_agents = _owned_file_agents(db, wid, principal) if not manage_all else set()
    shared = set()
    if not manage_all:
        pairs = _identity_pairs(db, wid, principal)
        shared = {g.resource_id for g in grants_for_pairs(db, wid, pairs, "file", [r.id for r in resources])
                  if _has_right(g.rights, "share")}
    result = {}
    for resource in resources:
        owner = resource.owner or ""
        owned = False
        if owner.startswith("human:"):
            email = _norm(owner[6:])
            owned = bool(email and "@" in email and principal.kind == "human" and principal.email == email)
        elif owner.startswith("openagents:"):
            name = owner[11:]
            owned = ((principal.kind == "agent" and principal.agent_name == name) or
                     (principal.kind == "human" and name in owned_agents))
        effective = resource.visibility
        if effective is None and dm_file_parties(resource.channel_name, resource.owner) is not None:
            effective = "private"
        elif effective is None:
            effective = normalize_visibility(channel_visibility.get(resource.channel_name), "public") or "public"
        result[resource.id] = {
            "owner": resource.owner, "owner_label": owner_label_for(resource.owner),
            "visibility": resource.visibility, "effective_visibility": effective,
            "can_manage": bool(manage_all or owned or resource.id in shared),
        }
    return result


def filter_files(db: Session, workspace_id: str, principal: Principal,
                 records: Sequence[FileRecord]) -> List[FileRecord]:
    """Bulk version of can_read_file for list endpoints: one pass over the
    hidden-channel set and the principal's file grants."""
    if principal.machine or not records:
        return list(records)
    wid = str(workspace_id)
    hidden_channels = hidden_channel_names(db, wid, principal)
    dm_addresses = _dm_addresses(principal)
    granted: Set[str] = thread_shared_agent_names(db, wid, principal)
    pairs = _identity_pairs(db, wid, principal)
    for g in grants_for_pairs(db, wid, pairs, "file", [r.id for r in records]):
        if _has_right(g.rights, "read"):
            granted.add(g.resource_id)
    out = []
    for r in records:
        res = resource_for_file(r)
        if _owner_matches(db, wid, principal, res.owner) or r.id in granted:
            out.append(r)
        elif res.visibility == "public":
            out.append(r)
        elif res.visibility is None:
            dm_parties = dm_file_parties(r.channel_name, res.owner)
            if dm_parties is not None:
                if dm_parties & dm_addresses:
                    out.append(r)
            elif r.channel_name not in hidden_channels:
                out.append(r)
        # private & not granted → hidden
    return out


def filter_knowledge(db: Session, workspace_id: str, principal: Principal,
                     entries: Sequence[KnowledgeEntry]) -> List[KnowledgeEntry]:
    if principal.machine or not entries:
        return list(entries)
    wid = str(workspace_id)
    granted: Set[str] = thread_shared_agent_names(db, wid, principal)
    pairs = _identity_pairs(db, wid, principal)
    for g in grants_for_pairs(db, wid, pairs, "knowledge", [e.id for e in entries]):
        if _has_right(g.rights, "read"):
            granted.add(g.resource_id)
    out = []
    for e in entries:
        res = resource_for_knowledge(e)
        if res.visibility == "public" or e.id in granted or _owner_matches(db, wid, principal, res.owner):
            out.append(e)
    return out


# ---------------------------------------------------------------------------
# Thread participants (the ACL rows; unchanged semantics from M1)
# ---------------------------------------------------------------------------

def channel_participant_emails(db: Session, channel: Channel) -> Set[str]:
    return set(db.execute(
        select(ChannelHumanMember.user_email).where(ChannelHumanMember.channel_id == channel.id)
    ).scalars().all())


def add_channel_participant(db: Session, channel: Channel, email: str) -> bool:
    from app.services.personal_assistant import require_shareable_channel
    if _norm(email) != _norm(channel.owner_email):
        require_shareable_channel(db, channel)
    email = _norm(email)
    if not email:
        return False
    existing = db.execute(
        select(ChannelHumanMember).where(
            ChannelHumanMember.channel_id == channel.id,
            ChannelHumanMember.user_email == email,
        )
    ).scalar_one_or_none()
    if existing:
        return False
    db.add(ChannelHumanMember(channel_id=channel.id, user_email=email))
    db.flush()
    return True


def remove_channel_participant(db: Session, channel: Channel, email: str) -> bool:
    email = _norm(email)
    row = db.execute(
        select(ChannelHumanMember).where(
            ChannelHumanMember.channel_id == channel.id,
            ChannelHumanMember.user_email == email,
        )
    ).scalar_one_or_none()
    if not row:
        return False
    db.delete(row)
    db.flush()
    return True


def add_channel_agent(db: Session, channel: Channel, agent_name: str) -> bool:
    from app.services.personal_assistant import require_group_agent, require_shareable_channel
    require_group_agent(db, channel.workspace_id, agent_name)
    require_shareable_channel(db, channel)
    existing = db.execute(
        select(ChannelMember).where(ChannelMember.channel_id == channel.id, ChannelMember.agent_name == agent_name)
    ).scalar_one_or_none()
    if existing:
        return False
    db.add(ChannelMember(channel_id=channel.id, agent_name=agent_name))
    db.flush()
    return True


# ---------------------------------------------------------------------------
# Agents: who may use them (directory), legacy helpers
# ---------------------------------------------------------------------------

def agent_usable_by(db: Session, workspace_id: str, agent_names: Iterable[str]) -> Dict[str, dict]:
    """{agent: {everyone, groups:[{id,name}], people, agents}} from the active
    agent grants, in one query."""
    names = list(agent_names)
    out = {n: {"everyone": False, "groups": [], "people": 0, "agents": 0} for n in names}
    if not names:
        return out
    wid = str(workspace_id)
    groups = {g.id: g for g in db.execute(
        select(SecurityGroup).where(SecurityGroup.workspace_id == wid)
    ).scalars().all()}
    now = _now()
    rows = db.execute(
        select(ResourceGrant).where(
            ResourceGrant.workspace_id == wid,
            ResourceGrant.resource_kind == "agent",
            ResourceGrant.resource_id.in_(names),
            ResourceGrant.revoked_at.is_(None),
        )
    ).scalars().all()
    seen = set()
    for g in rows:
        if not _grant_is_live(g, now) or not _has_right(g.rights, "act"):
            continue
        key = (g.resource_id, g.grantee_kind, g.grantee_id)
        if key in seen:
            continue
        seen.add(key)
        entry = out.setdefault(g.resource_id, {"everyone": False, "groups": [], "people": 0, "agents": 0})
        if g.grantee_kind == "group":
            grp = groups.get(g.grantee_id)
            if grp is None:
                continue
            if grp.kind == "everyone":
                entry["everyone"] = True
            else:
                entry["groups"].append({"id": grp.id, "name": grp.name})
        elif g.grantee_kind == "human":
            entry["people"] += 1
        elif g.grantee_kind == "agent":
            entry["agents"] += 1
    return out


def legacy_agent_visibility(usable: dict) -> str:
    """What old clients read as the personal/team flag: mirrors the
    `everyone` grant."""
    return "team" if usable.get("everyone") else "personal"


def grantee_emails(db: Session, workspace_id: str, agent_name: str) -> Set[str]:
    """People holding a direct grant on the agent (legacy name)."""
    return {g.grantee_id for g in active_grants(db, workspace_id, "agent", agent_name)
            if g.grantee_kind == "human"}


def granted_agent_names(db: Session, workspace_id: str, email: Optional[str]) -> Set[str]:
    email = _norm(email)
    if not email:
        return set()
    return {g.resource_id for g in active_grants(db, workspace_id, "agent", grantee=("human", email))}


def is_agent_owner(principal: Principal, member: WorkspaceMember) -> bool:
    owner = _norm(member.owner_email)
    if not owner:
        return False
    if principal.kind == "agent":
        return principal.owner_email == owner
    return bool(principal.email) and principal.email == owner


# ---------------------------------------------------------------------------
# Grantee picker / preview helpers
# ---------------------------------------------------------------------------

def grant_candidates(db: Session, workspace: Workspace, kinds: Optional[Iterable[str]] = None,
                     exclude: Optional[Iterable[str]] = None) -> dict:
    """Everything a grant can target in this workspace: humans (collaborators
    + members), agents, groups (builtins first)."""
    kinds = set(kinds or GRANTEE_KINDS)
    exclude = set(exclude or [])
    out = {"humans": [], "agents": [], "groups": []}
    if "human" in kinds:
        names = {}
        emails = workspace_human_roles(db, workspace)
        if emails:
            rows = db.execute(select(User.email, User.display_name).where(User.email.in_(list(emails)))).all()
            names = {e: n for e, n in rows}
        for email, role in sorted(emails.items()):
            if email in exclude:
                continue
            out["humans"].append({"kind": "human", "id": email, "label": names.get(email) or email, "role": role})
    if "agent" in kinds:
        agents = db.execute(
            select(WorkspaceMember).where(
                WorkspaceMember.workspace_id == workspace.id,
                WorkspaceMember.status != "removed",
            ).order_by(WorkspaceMember.agent_name.asc())
        ).scalars().all()
        for m in agents:
            if m.agent_name in exclude:
                continue
            out["agents"].append({"kind": "agent", "id": m.agent_name,
                                  "label": m.display_name or f"@{m.agent_name}", "owner_email": _norm(m.owner_email)})
    if "group" in kinds:
        get_or_create_builtin_groups(db, str(workspace.id))
        groups = db.execute(
            select(SecurityGroup).where(SecurityGroup.workspace_id == workspace.id)
        ).scalars().all()
        order = {"everyone": 0, "guest": 1, "custom": 2}
        for g in sorted(groups, key=lambda g: (order.get(g.kind, 9), g.name.lower())):
            if g.id in exclude:
                continue
            out["groups"].append({"kind": "group", "id": g.id, "label": g.name, "group_kind": g.kind,
                                  "builtin": g.kind != "custom"})
    return out


def grantee_label(db: Session, workspace_id: str, grantee_kind: str, grantee_id: str) -> str:
    if grantee_kind == "group":
        g = db.execute(select(SecurityGroup).where(SecurityGroup.id == grantee_id)).scalar_one_or_none()
        return g.name if g else grantee_id
    if grantee_kind == "agent":
        m = db.execute(select(WorkspaceMember.display_name).where(
            WorkspaceMember.workspace_id == str(workspace_id), WorkspaceMember.agent_name == grantee_id)).first()
        return (m[0] if m and m[0] else None) or f"@{grantee_id}"
    u = db.execute(select(User.display_name).where(User.email == _norm(grantee_id))).first()
    return (u[0] if u and u[0] else None) or grantee_id


def grant_preview(db: Session, workspace_id: str, resource: Resource) -> List[dict]:
    """What becomes accessible with a grant on `resource`: channels → the
    thread + its files + its tasks; agents → profile + example requests;
    files/knowledge → the item."""
    wid = str(workspace_id)
    items: List[dict] = []
    if resource.kind == "channel":
        ch: Channel = resource.obj
        items.append({"kind": "channel", "id": ch.name, "title": ch.title or ch.name})
        files = db.execute(
            select(FileRecord.id, FileRecord.filename).where(
                FileRecord.workspace_id == wid, FileRecord.channel_name == ch.name, FileRecord.status == "active",
            ).order_by(FileRecord.created_at.asc())
        ).all()
        items.extend({"kind": "file", "id": fid, "title": fname} for fid, fname in files)
        from app.models import KanbanTask
        tasks = db.execute(
            select(KanbanTask.id, KanbanTask.title).where(
                KanbanTask.workspace_id == wid, KanbanTask.channel_name == ch.name,
            )
        ).all()
        items.extend({"kind": "task", "id": tid, "title": title} for tid, title in tasks)
    elif resource.kind == "agent":
        m: WorkspaceMember = resource.obj
        items.append({"kind": "agent", "id": m.agent_name, "title": m.display_name or f"@{m.agent_name}"})
        for i, ex in enumerate(m.example_requests or []):
            items.append({"kind": "example_request", "id": f"{m.agent_name}#{i}", "title": ex})
    elif resource.kind == "file":
        f: FileRecord = resource.obj
        items.append({"kind": "file", "id": f.id, "title": f.filename})
    elif resource.kind == "knowledge":
        k: KnowledgeEntry = resource.obj
        items.append({"kind": "knowledge", "id": k.id, "title": k.title})
    else:
        items.append({"kind": resource.kind, "id": resource.id, "title": resource.id})
    return items


def resource_meta(db: Session, workspace_id: str, principal: Principal, resource: Resource) -> dict:
    """The owner/visibility block files and knowledge responses carry."""
    vis = resource.visibility
    effective = vis
    if resource.kind == "file" and vis is None:
        effective = "public"
        if dm_file_parties(resource.channel_name, resource.owner) is not None:
            effective = "private"
        elif resource.channel_name:
            ch = db.execute(select(Channel.visibility).where(
                Channel.workspace_id == str(workspace_id), Channel.name == resource.channel_name)).first()
            if ch is not None:
                effective = normalize_visibility(ch[0], "public") or "public"
    return {
        "owner": resource.owner,
        "owner_label": owner_label_for(resource.owner),
        "visibility": vis,
        "effective_visibility": effective,
        "can_manage": can_manage(db, principal, resource, workspace_id),
    }
