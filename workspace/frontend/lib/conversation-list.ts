import type { DMConversation, WorkspaceSession } from './types';

/** Last activity in ms: the backend's last_event_at, else creation time. */
export function sessionActivityTime(session: Pick<WorkspaceSession, 'lastEventAt' | 'createdAt'>): number {
  return session.lastEventAt || (session.createdAt ? new Date(session.createdAt).getTime() : 0);
}
/**
 * The order of the monitor view, which is watched rather than read: threads
 * where an agent has finished and the answer has not been looked at come
 * first, because they are waiting for the person; threads still being worked
 * on come next; everything else follows. Within each group the most recently
 * active thread is first.
 */
export function monitorOrder<T extends Pick<WorkspaceSession, 'sessionId' | 'lastEventAt' | 'createdAt'>>(
  sessions: T[], waitingForYou: ReadonlySet<string>, working: ReadonlySet<string>,
): T[] {
  const rank = (s: T) => (working.has(s.sessionId) ? 1 : waitingForYou.has(s.sessionId) ? 0 : 2);
  return [...sessions].sort((a, b) => rank(a) - rank(b) || sessionActivityTime(b) - sessionActivityTime(a));
}
/**
 * Threads for the ⌘K palette, most recently active first, the way the thread
 * list orders them. The palette used to show workspace state as it came:
 * load order, with deleted threads and task and direct-message channels in it.
 * Archived threads stay findable but sort after every active one. Pins are
 * ignored: this is a "where was I" list, not the sidebar.
 */
export function searchMenuThreads(sessions: WorkspaceSession[]): WorkspaceSession[] {
  return sessions
    .filter((s) =>
      s.status !== 'deleted' && !isIssueWorkSession(s) && !isRoutineSession(s) &&
      !s.sessionId.startsWith('task:') && !s.sessionId.startsWith('dm:'))
    .sort((a, b) =>
      Number(a.status === 'archived') - Number(b.status === 'archived') ||
      sessionActivityTime(b) - sessionActivityTime(a));
}

/** Issue execution channels use this reserved, server-generated ID prefix.
 * Keep them in workspace state for issue links and direct URLs, but out of
 * conversation navigation. Linking an ordinary thread never changes its ID. */
export function isIssueWorkSession(session: Pick<WorkspaceSession, 'sessionId'>) {
  return session.sessionId.startsWith('issue-work-');
}

export type ConversationRow = { kind: 'thread'; id: string; thread: WorkspaceSession; time: number; title: string } | { kind: 'dm'; id: string; dm: DMConversation; time: number; title: string };
export function mergeConversationRows(threads: WorkspaceSession[], dms: DMConversation[], order: 'recent' | 'oldest' | 'title', dmTitle: (dm: DMConversation) => string): ConversationRow[] {
  const rows: ConversationRow[] = [
    ...threads.filter(s => !isIssueWorkSession(s) && !isRoutineSession(s) && !s.sessionId.startsWith('dm:')).map(thread => ({ kind: 'thread' as const, id: thread.sessionId, thread, time: sessionActivityTime(thread), title: thread.title || '' })),
    ...dms.map(dm => ({ kind: 'dm' as const, id: `dm:${dm.agents[0]},${dm.agents[1]}`, dm, time: dm.lastMessage.timestamp, title: dmTitle(dm) })),
  ];
  return rows.sort((a, b) => {
    const aPinned = a.kind === 'thread' ? !!a.thread.pinned : !!a.dm.pinned;
    const bPinned = b.kind === 'thread' ? !!b.thread.pinned : !!b.dm.pinned;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    return order === 'title' ? a.title.localeCompare(b.title) : order === 'oldest' ? a.time - b.time : b.time - a.time;
  });
}

/** The project group a row is filed under. Direct messages are filed like
 *  threads: in the project they were moved to, otherwise under Unorganized. */
export function rowsInProject(rows: ConversationRow[], assignments: Record<string, string>, projectId: string): ConversationRow[] {
  return rows.filter(row => (assignments[row.id] || 'unorganized') === projectId);
}

/** Channels are a label on active threads, not a separate conversation type. */
export function channelSessions(sessions: WorkspaceSession[]) {
  return sessions.filter((s) => !isIssueWorkSession(s) && !isRoutineSession(s) && s.isChannel && s.status === 'active' && !s.sessionId.startsWith('dm:'));
}

/** Channels in the order their group lists them: by name, so a channel keeps
 * its place however busy the threads around it are. */
export function sortChannels<T extends Pick<WorkspaceSession, 'sessionId' | 'title'>>(channels: T[]): T[] {
  return [...channels].sort((a, b) => (a.title || '').localeCompare(b.title || '') || a.sessionId.localeCompare(b.sessionId));
}

/** Dedicated routine queues belong in Routines, even while one is open. */
export function isRoutineSession(session: Pick<WorkspaceSession, 'sessionId'>): boolean {
  return /^routines?:/.test(session.sessionId);
}
