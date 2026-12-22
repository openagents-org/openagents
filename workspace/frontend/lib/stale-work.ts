import type { WorkspaceAgent } from './types';

/**
 * How long a thread's last progress update is taken at its word. Covers the
 * agent's 30-second presence report and this client's own refresh of it, so a
 * turn that has only just started is never mistaken for a dead one.
 */
export const STALE_WORK_GRACE_MS = 3 * 60 * 1000;

/**
 * Whether a thread's last progress update no longer means its agent is working.
 *
 * "Working" used to rest on one thing: the newest message in the thread is a
 * progress update. Nothing takes that back when the run behind it dies — the
 * agent's process is killed, its service restarts, a notice is posted with no
 * turn behind it — so the thread kept its Working label, shimmer and Stop
 * button until someone wrote in it again.
 *
 * An agent's connector also reports, every 30 seconds, the threads it has a
 * run in. Once an update is older than the grace period and the agent that
 * sent it is offline, or says it is not busy in this thread, the update is
 * stale.
 *
 * Deliberately narrow, because calling live work finished is the worse error:
 * - an agent that reports no presence at all (an old connector, an agent that
 *   is not run by a connector) is always believed;
 * - direct messages are left alone: the connector names those threads
 *   differently, so its list cannot be matched against them.
 */
export function workLooksStale(
  agent: Pick<WorkspaceAgent, 'status' | 'presenceState' | 'busyChannels'> | undefined,
  sessionId: string,
  lastUpdateAt: number | null | undefined,
  now: number,
): boolean {
  if (!agent || !lastUpdateAt || !Number.isFinite(lastUpdateAt)) return false;
  if (now - lastUpdateAt < STALE_WORK_GRACE_MS) return false;
  if (agent.status === 'offline') return true;
  if (agent.presenceState == null) return false;
  if (sessionId.startsWith('dm:')) return false;
  return !(agent.busyChannels ?? []).includes(sessionId);
}
