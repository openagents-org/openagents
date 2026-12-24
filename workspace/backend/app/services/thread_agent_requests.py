"""Per-thread permission to request work from another person's agent."""
from sqlalchemy import select
from app.models import ChannelAgentSharing, ChannelMember
from app.services.access_model import Principal, channel_participant_emails, directly_usable_agents, grants_for_pairs


def sharing_mode(setting):
    if setting and getattr(setting, "enabled", False):
        return "yes"
    return setting.mode if setting and setting.mode in ("yes", "approval") else "no"


def request_access(db, workspace_id, channel, member, email):
    if not member:
        return "no"
    return request_access_many(db, workspace_id, channel, [member], email)[member.agent_name]


def request_access_many(db, workspace_id, channel, members, email):
    """{agent name: "yes" | "approval" | "no"}: may this person ask each agent for work here?

    The number of queries does not depend on how many agents are asked about:
    a message is checked against every agent in the workspace.
    """
    from app.services.personal_assistant import is_personal_channel
    access, members, yumi = _direct_access(db, workspace_id, members, email)
    if yumi and channel and is_personal_channel(db, channel) and email.lower() == (channel.owner_email or "").lower():
        access[yumi] = "yes"
    if not members or not channel or channel.service_id:
        return access
    people = channel_participant_emails(db, channel)
    here = []
    if email in people:
        joined = set(db.execute(select(ChannelMember.agent_name).where(
            ChannelMember.channel_id == channel.id)).scalars())
        here = [m for m in members if m.agent_name in joined and _owner(m) in people]
    if here and channel.status != "deleted":
        by_grant = {f"{channel.id}:{m.agent_name}": m for m in here}
        for grant in grants_for_pairs(db, str(workspace_id), [("human", email)], "thread_agent", by_grant):
            member = by_grant[grant.resource_id]
            if "act" in (grant.rights or []) and grant.granted_by == f"human:{_owner(member)}":
                access[member.agent_name] = "yes"
    issue = issue_for_work(db, channel)
    if issue:
        members = [m for m in members if access[m.agent_name] != "yes"]
        return access | _shared_on_issue(db, issue, members, email)
    here = [m for m in here if access[m.agent_name] != "yes"]
    modes = _sharing_modes(db, ChannelAgentSharing, ChannelAgentSharing.channel_id == channel.id, here)
    return access | {m.agent_name: modes.get(_owner(m), "no") for m in here}


def _owner(member):
    return (member.owner_email or "").strip().lower()


def _direct_access(db, workspace_id, members, email):
    """What holds in every thread and issue: a person's own agents, and those granted to them.

    Returns the access so far, the agents still undecided, and Yumi's name if
    the built-in assistant is among `members` (it is personal, never shared).
    """
    from app.services.personal_assistant import is_yumi
    access = {m.agent_name: "no" for m in members}
    members = [m for m in members if m.status != "removed"] if email else []
    yumi = next((m.agent_name for m in members if is_yumi(db, workspace_id, m.agent_name)), None)
    members = [m for m in members if m.agent_name != yumi]
    # Explicit agent grants remain independent of thread and issue sharing.
    principal = Principal("human", email=email, workspace_id=str(workspace_id))
    usable = directly_usable_agents(db, str(workspace_id), principal, members)
    access.update(dict.fromkeys(usable, "yes"))
    return access, [m for m in members if m.agent_name not in usable], yumi


def _sharing_modes(db, model, scope, members):
    """{owner email: sharing mode} saved by the owners of these agents."""
    owners = {_owner(m) for m in members}
    if not owners:
        return {}
    return {setting.owner_email: sharing_mode(setting) for setting in db.execute(
        select(model).where(scope, model.owner_email.in_(owners))).scalars()}


def blocked_notice(db, workspace, channel, member):
    from app.mods.workspace_mod import _post_system_notice
    from app.models import User
    owner = (member.owner_email or "").strip().lower()
    person = db.execute(select(User).where(User.email == owner)).scalar_one_or_none() if owner else None
    owner_label = (person.display_name if person else None) or owner or "the agent's owner"
    _post_system_notice(db, workspace, channel.name,
        f"Your message was posted, but {member.display_name or member.agent_name} wasn’t asked to work. "
        f"Ask {owner_label} to enable sharing or require approval in this thread’s settings.",
        notice="agent_access_required")


def shared_agent_names(db, workspace_id):
    """Agents whose owners have enabled sharing in a thread they still belong to."""
    from sqlalchemy import or_, func
    from app.models import WorkspaceMember, Channel, ChannelHumanMember
    shared = set(db.execute(select(WorkspaceMember.agent_name)
        .join(ChannelMember, ChannelMember.agent_name == WorkspaceMember.agent_name)
        .join(Channel, Channel.id == ChannelMember.channel_id)
        .join(ChannelAgentSharing, ChannelAgentSharing.channel_id == Channel.id)
        .join(ChannelHumanMember, ChannelHumanMember.channel_id == Channel.id)
        .where(WorkspaceMember.workspace_id == str(workspace_id), Channel.workspace_id == str(workspace_id),
               WorkspaceMember.status != "removed", Channel.service_id.is_(None),
               ChannelAgentSharing.owner_email == func.lower(WorkspaceMember.owner_email),
               ChannelHumanMember.user_email == ChannelAgentSharing.owner_email,
               or_(ChannelAgentSharing.enabled.is_(True), ChannelAgentSharing.mode == "approval"))
    ).scalars().all())

    from app.models import Issue, IssueAgentSharing
    from app.routers.issues import _participant_sources
    settings = db.execute(select(IssueAgentSharing, Issue).join(Issue, Issue.id == IssueAgentSharing.issue_id)
        .where(Issue.workspace_id == str(workspace_id), IssueAgentSharing.mode.in_(["yes", "approval"]))).all()
    if not settings:
        return shared
    members = db.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == str(workspace_id), WorkspaceMember.status != "removed")).scalars().all()
    rosters = _participant_sources(db, {issue.id: issue for _, issue in settings}.values())
    for setting, issue in settings:
        roster = rosters[issue.id]
        if f"human:{setting.owner_email}" not in roster:
            continue
        shared.update(member.agent_name for member in members
            if (member.owner_email or "").lower() == setting.owner_email and f"openagents:{member.agent_name}" in roster)
    return shared


def issue_for_work(db, channel):
    from app.models import Issue, IssueThread
    if not channel:
        return None
    if channel.name.startswith("task:"):
        from app.models import KanbanTask
        return db.execute(select(Issue).join(KanbanTask, KanbanTask.issue_id == Issue.id)
            .where(KanbanTask.channel_name == channel.name,
                   KanbanTask.workspace_id == channel.workspace_id,
                   Issue.workspace_id == channel.workspace_id)).scalars().first()
    if not channel.name.startswith("issue-work-"):
        return None
    return db.execute(select(Issue).join(IssueThread, IssueThread.issue_id == Issue.id)
        .where(IssueThread.channel_id == channel.id, Issue.workspace_id == channel.workspace_id)).scalars().first()


def issue_request_access(db, workspace_id, issue, member, email):
    if not member:
        return "no"
    return issue_request_access_many(db, workspace_id, issue, [member], email)[member.agent_name]


def issue_request_access_many(db, workspace_id, issue, members, email):
    """`request_access_many` for agents asked from an issue instead of a thread."""
    access, members, _ = _direct_access(db, workspace_id, members, email)
    return access | _shared_on_issue(db, issue, members, email)


def _shared_on_issue(db, issue, members, email):
    from app.models import IssueAgentSharing
    from app.routers.issues import _participant_sources
    if not members:
        return {}
    roster = _participant_sources(db, [issue])[issue.id]
    here = [m for m in members if {f"human:{_owner(m)}", f"human:{email}", f"openagents:{m.agent_name}"} <= roster]
    modes = _sharing_modes(db, IssueAgentSharing, IssueAgentSharing.issue_id == issue.id, here)
    return {m.agent_name: modes.get(_owner(m), "no") for m in here}
