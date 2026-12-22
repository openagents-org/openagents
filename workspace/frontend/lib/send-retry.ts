/**
 * Failed sends that can be tried again, by their optimistic message id.
 *
 * A message that could not be sent stays in the thread marked as failed
 * (metadata.send_status) instead of disappearing. Its row offers Retry, which
 * re-runs the same send with the same idempotency key, so a retry after a
 * reply that was merely lost stores the message once. Kept outside React so a
 * failed send survives leaving and reopening the thread, like the optimistic
 * messages themselves.
 */

export interface FailedSend {
  /** Send again. Resolves when the attempt settles; a second call meanwhile is ignored. */
  retry: () => Promise<void>;
  /** Drop the failed message and put its text back in the composer. */
  edit: () => void;
}

const failed = new Map<string, FailedSend>();
const inflight = new Set<string>();

export function registerFailedSend(messageId: string, entry: FailedSend) {
  failed.set(messageId, entry);
}

export function forgetFailedSend(messageId: string) {
  failed.delete(messageId);
  inflight.delete(messageId);
}

export function failedSend(messageId: string): FailedSend | undefined {
  return failed.get(messageId);
}

/** Retry once at a time: a double click, or a click while the last attempt is pending, sends nothing more. */
export async function retryFailedSend(messageId: string): Promise<void> {
  const entry = failed.get(messageId);
  if (!entry || inflight.has(messageId)) return;
  inflight.add(messageId);
  try {
    await entry.retry();
  } finally {
    inflight.delete(messageId);
  }
}

/** A fresh idempotency key for one message (shared by all its attempts). */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // RFC 4122 v4 from Math.random — only for old browsers without randomUUID.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
