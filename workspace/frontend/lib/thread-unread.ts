import type { WorkspaceSession } from './types';

/** `muted`: threads the person muted. They carry no count and no finished mark: nothing there asks for attention. */
export function threadUnreadState(sessions: WorkspaceSession[], readAt: Record<string, number>, open: string | null, muted: ReadonlySet<string> = new Set()) {
  const counts: Record<string, number> = {};
  const completed = new Set<string>();
  for (const session of sessions) {
    const id = session.sessionId;
    if (id === open || readAt[id] === undefined || muted.has(id)) continue;
    // An in-flight poll may still be based on the marker from before opening.
    if (session.readAt === readAt[id] && session.unreadCount) counts[id] = session.unreadCount;
    if ((session.completionAt || 0) > readAt[id]) completed.add(id);
  }
  return { counts, completed };
}

/**
 * The thread the person is looking at. On the monitor wall the selected
 * thread is hidden behind the tiles; only one opened full screen is shown.
 */
export function threadOnScreen(monitorMode: boolean, monitorOpen: string | null, selected: string | null) {
  return monitorMode ? monitorOpen : selected;
}
