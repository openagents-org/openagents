'use client';

import { useMemo } from 'react';
import { channelSessions, isIssueWorkSession, isRoutineSession, sessionActivityTime } from '@/lib/conversation-list';
import { useHiddenThreads } from '@/lib/hidden-threads';
import type { WorkspaceSession } from '@/lib/types';
import type { SortOrder } from './thread-list-utils';

/** The threads the sidebar lists, sorted, and split the way its filters show them. */
export function useThreadListSessions(sessions: WorkspaceSession[], sortOrder: SortOrder, workspaceId: string, userId: string) {
  // Sort by backend last_event_at so rows don't jump around client-side
  const sortedSessions = useMemo(() => {
    return [...sessions]
      .filter((s) =>
        s.status !== 'deleted' && !isIssueWorkSession(s) &&
        // Task working threads live on the Kanban board, not the thread list.
        !s.sessionId.startsWith('task:') && !s.sessionId.startsWith('dm:') &&
        !isRoutineSession(s))
      .sort((a, b) => {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        if (sortOrder === 'title') return (a.title || '').localeCompare(b.title || '');
        if (sortOrder === 'oldest') return sessionActivityTime(a) - sessionActivityTime(b);
        return sessionActivityTime(b) - sessionActivityTime(a);
      });
  }, [sessions, sortOrder]);

  // Threads hidden on this device appear only under their own filter.
  const { hidden } = useHiddenThreads(workspaceId, userId);
  const shownSessions = useMemo(() => sortedSessions.filter((s) => !hidden.has(s.sessionId)), [sortedSessions, hidden]);
  const hiddenSessions = useMemo(() => sortedSessions.filter((s) => hidden.has(s.sessionId)), [sortedSessions, hidden]);

  const activeSessions = useMemo(() => shownSessions.filter((s) => s.status === 'active'), [shownSessions]);
  const channels = useMemo(() => channelSessions(shownSessions), [shownSessions]);
  const starredSessions = useMemo(() => activeSessions.filter((s) => s.starred), [activeSessions]);
  const archivedSessions = useMemo(() => shownSessions.filter((s) => s.status === 'archived'), [shownSessions]);

  return { sortedSessions, shownSessions, hiddenSessions, activeSessions, channels, starredSessions, archivedSessions };
}
