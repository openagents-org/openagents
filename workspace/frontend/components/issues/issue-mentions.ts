import type {
  IssueDetail,
  OnlineUser,
  TeamMember,
  WorkspaceAgent,
  WorkspaceIssue,
} from '@/lib/types';
import { agentLabel } from '@/lib/helpers';

export interface IssueMention {
  source: string;
  name: string;
  token: string;
  kind: 'human' | 'agent';
  /** On the workspace's team, not just seen in the discussion or online. */
  member?: boolean;
}

export function issueMention(source: string, name: string): IssueMention {
  const kind = source.startsWith('openagents:') ? 'agent' : 'human';
  const id = source.replace(/^(human:|openagents:)/, '');
  // Email identities are readable and unambiguous. Guests need a namespace
  // so a human and an agent can never accidentally share the same handle.
  const token = kind === 'agent' || id.includes('@') ? id : `human:${id}`;
  return { source, name, token, kind };
}

export function issueMentionOptions({
  team = [],
  agents = [],
  onlineUsers = [],
  currentUser,
  issue,
}: {
  team?: TeamMember[];
  agents?: WorkspaceAgent[];
  onlineUsers?: OnlineUser[];
  currentUser: { id: string; name: string };
  issue?:
    | (WorkspaceIssue & Partial<Pick<IssueDetail, 'comments' | 'threads' | 'participants'>>)
    | null;
}): IssueMention[] {
  const people = new Map<string, IssueMention>();
  const add = (source: string, name: string) =>
    people.set(source, issueMention(source, name));
  if (issue) {
    issue.participants?.forEach((p) => add(p.source, p.name));
    add(
      issue.created_by,
      issue.created_by_name ||
        issue.created_by.replace(/^(human:|openagents:)/, ''),
    );
    issue.comments?.forEach((c) =>
      add(
        c.author,
        c.author_name || c.author.replace(/^(human:|openagents:)/, ''),
      ),
    );
    issue.threads?.forEach((thread) =>
      thread.agents.forEach((name) => add(`openagents:${name}`, name)),
    );
  }
  onlineUsers.forEach((user) => add(`human:${user.id}`, user.name));
  add(`human:${currentUser.id}`, currentUser.name);
  team.forEach((user) => {
    const source = `human:${user.email}`;
    people.set(source, { ...issueMention(source, user.displayName || user.email), member: true });
  });
  agents.forEach((agent) =>
    add(`openagents:${agent.agentName}`, agentLabel(agent)),
  );
  return Array.from(people.values()).sort(
    (a, b) => a.kind.localeCompare(b.kind) * -1 || a.name.localeCompare(b.name),
  );
}

/** Workspace members an issue can be assigned to, plus whoever holds it now. */
export function issueAssigneeChoices(
  mentions: IssueMention[],
  issue?: Pick<WorkspaceIssue, 'assignee' | 'assignee_name'> | null,
): { id: string; name: string }[] {
  const choices = new Map<string, string>();
  // The server refuses guests and former members, failing the whole save.
  // Saved assignees are lowercase.
  for (const { member, source, name } of mentions) if (member) choices.set(source.toLowerCase(), name);
  const held = issue?.assignee;
  if (held && !choices.has(held)) {
    choices.set(held, mentions.find((m) => m.source === held)?.name
      || issue.assignee_name || held.replace(/^(human:|openagents:)/, ''));
  }
  return Array.from(choices, ([id, name]) => ({ id, name }));
}

/** Same exact-handle rule the server uses to route agent work; code and quotes are passive. */
export function mentionsAgent(content: string, name: string): boolean {
  const prose = content.replace(/```[\s\S]*?```|`[^`\n]*`|^>.*$/gm, '');
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w@])@${escaped}(?![\\w@-]|\\.[\\w-])`).test(prose);
}

export function mentionQuery(value: string, cursor: number) {
  // Any fresh @ opens the picker, including one typed straight after CJK text
  // or punctuation ("吗@", "，@"): CJK writing puts no space before it. Only an
  // @ right after an ASCII word or address character stays plain, so typing an
  // email address ("alice@example.com") never pops the picker.
  const match = /(?<![A-Za-z0-9._%+@-])@([^\s@]*)$/.exec(value.slice(0, cursor));
  if (!match) return null;
  return { start: cursor - match[1].length - 1, end: cursor, query: match[1] };
}

export function insertIssueMention(
  value: string,
  range: { start: number; end: number },
  option: IssueMention,
) {
  const insertion = `@${option.token} `;
  return {
    value: value.slice(0, range.start) + insertion + value.slice(range.end),
    cursor: range.start + insertion.length,
  };
}
