/**
 * Where a message stands with each agent it went to, read off the thread
 * itself — what the agent posted after the message, its queue reports and
 * whether it is busy here — so a sender can tell from the message alone
 * whether to wait, retry or hand it to someone else.
 *
 * Framework-free so it can be unit-tested (see delivery-status.test.ts).
 */
import type { WorkspaceMessage } from './types';

export type DeliveryState =
  /** Sent, nothing from the agent yet. */
  | 'waiting'
  /** The agent is busy with earlier work here, or reported this message queued. */
  | 'queued'
  /** The agent has posted steps for it and not finished. */
  | 'working'
  /** The agent replied. */
  | 'done'
  /** The agent reported an error instead of a reply. */
  | 'failed'
  /** The run was stopped. */
  | 'stopped'
  /** Nothing from the agent for too long, and it is not busy here. */
  | 'no_response';

/** No sign of the agent this long after the message: it has not picked it up. */
export const NO_PICKUP_MS = 3 * 60_000;
/** A run whose last step is this old, with the agent no longer busy, has gone quiet. */
export const STALE_RUN_MS = 10 * 60_000;

const STEP_TYPES = new Set(['status', 'thinking', 'todos']);
/** The whole of an older connector's stop status — not any step that mentions "stopped". */
const STOP_STATUS_RE = /^\s*(?:execution\s+)?stopped(?:\s+by\s+user)?\.?\s*$/i;
const STOP_FAILED_RE = /^\s*stopping failed\b/i;

/**
 * Whether a message is an agent's notice that its run was stopped ("Execution
 * stopped by user." / "Stopping failed …"), and which. The connector marks it
 * with `stop_notice`; a progress step that merely says it stopped a dev server
 * is not one.
 */
export function stopNoticeOutcome(message: WorkspaceMessage): 'stopped' | 'failed' | null {
  const notice = message.metadata?.stop_notice === true
    || (message.messageType === 'status' && (STOP_STATUS_RE.test(message.content) || STOP_FAILED_RE.test(message.content)));
  if (!notice) return null;
  return STOP_FAILED_RE.test(message.content) ? 'failed' : 'stopped';
}

function timeOf(message: WorkspaceMessage): number | null {
  const at = message.createdAt ? Date.parse(message.createdAt) : NaN;
  return Number.isFinite(at) ? at : null;
}

function queueReport(message: WorkspaceMessage): { text: string; processed: boolean } | null {
  if (message.messageType !== 'status') return null;
  const meta = message.metadata as Record<string, unknown> | undefined;
  if (typeof meta?.queue_id !== 'string') return null;
  return {
    text: typeof meta.queued_message === 'string' ? meta.queued_message.trim() : '',
    processed: meta.queue_status === 'processed',
  };
}

/**
 * The state of `message` with `agent`, given the thread's messages (oldest
 * first, `message` among them) and whether the agent is busy in the thread now.
 *
 * `anchor` is where the message reached this agent when that was later than
 * the message itself: handed to more agents afterwards, each is timed and
 * read from its own assignment, not from when the message was first sent.
 * `index` is the anchor's position in `messages`, when the caller has it.
 */
export function deliveryState(
  messages: WorkspaceMessage[],
  message: WorkspaceMessage,
  agent: string,
  { busyHere = false, now = Date.now(), anchor = message, index: knownIndex }:
    { busyHere?: boolean; now?: number; anchor?: WorkspaceMessage; index?: number } = {},
): DeliveryState {
  const index = knownIndex ?? messages.findIndex((m) => m.messageId === anchor.messageId);
  const content = message.content.trim();
  let working = false;
  let queued = false;
  let lastStepAt: number | null = null;
  for (const m of index >= 0 ? messages.slice(index + 1) : []) {
    if (m.senderType !== 'agent' || m.senderName !== agent || m.messageType === 'loading') continue;
    const report = queueReport(m);
    if (report) {
      // The report quotes the message's first characters; another message's report is not ours.
      if (report.text && content.startsWith(report.text)) {
        queued = !report.processed;
        if (report.processed) working = true;
      }
      continue;
    }
    // While this message waits in the agent's queue, what it posts is about the work before it.
    if (queued) continue;
    if (m.messageType === 'error') return 'failed';
    if (stopNoticeOutcome(m)) return 'stopped';
    if (STEP_TYPES.has(m.messageType)) {
      working = true;
      lastStepAt = timeOf(m) ?? lastStepAt;
      continue;
    }
    // A reply (any other posted type) closes the turn.
    return 'done';
  }
  if (queued) return 'queued';
  if (working) {
    if (!busyHere && lastStepAt !== null && now - lastStepAt > STALE_RUN_MS) return 'no_response';
    return 'working';
  }
  if (busyHere) {
    // Busy with nothing posted since: still on unfinished earlier work (this
    // one waits), or already on this one (its last turn here had ended).
    const before = index > 0 ? messages.slice(0, index) : [];
    for (let i = before.length - 1; i >= 0; i--) {
      const m = before[i];
      if (m.senderType !== 'agent' || m.senderName !== agent || m.messageType === 'loading' || queueReport(m)) continue;
      return STEP_TYPES.has(m.messageType) && !stopNoticeOutcome(m) ? 'queued' : 'working';
    }
    return 'working';
  }
  const sentAt = timeOf(anchor);
  if (sentAt !== null && now - sentAt > NO_PICKUP_MS) return 'no_response';
  return 'waiting';
}

/** Settled: nothing more will happen without the user. */
export function isSettled(state: DeliveryState): boolean {
  return state === 'done' || state === 'failed' || state === 'stopped' || state === 'no_response';
}
