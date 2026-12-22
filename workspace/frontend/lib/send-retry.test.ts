import { describe, expect, it, vi } from 'vitest';
import { failedSend, forgetFailedSend, newIdempotencyKey, registerFailedSend, retryFailedSend } from './send-retry';
import { OPTIMISTIC_EXPIRY_MS, pendingOptimisticMessages } from './optimistic-messages';
import type { WorkspaceMessage } from './types';

describe('retryFailedSend', () => {
  it('runs one attempt at a time however often Retry is clicked', async () => {
    let finish!: () => void;
    const retry = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    registerFailedSend('optimistic-user-1', { retry, edit: vi.fn() });
    const first = retryFailedSend('optimistic-user-1');
    void retryFailedSend('optimistic-user-1');
    void retryFailedSend('optimistic-user-1');
    expect(retry).toHaveBeenCalledTimes(1);
    finish();
    await first;
    // Settled and still failing: Retry works again.
    void retryFailedSend('optimistic-user-1');
    expect(retry).toHaveBeenCalledTimes(2);
    finish();
    forgetFailedSend('optimistic-user-1');
    expect(failedSend('optimistic-user-1')).toBeUndefined();
  });

  it('makes a fresh UUID key per message', () => {
    const a = newIdempotencyKey();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newIdempotencyKey()).not.toBe(a);
  });
});

describe('a failed send in the optimistic list', () => {
  const sentAt = Date.parse('2026-12-07T10:00:00Z');
  const failed = {
    messageId: 'optimistic-user-9', sessionId: 't', senderType: 'human', senderName: 'Ann', content: 'hello',
    messageType: 'chat', mentions: [], targetAgents: null, createdAt: new Date(sentAt).toISOString(),
    metadata: { send_status: 'failed' },
  } as unknown as WorkspaceMessage;

  it('stays past the usual expiry, waiting for Retry or Edit', () => {
    expect(pendingOptimisticMessages([failed], [], sentAt + OPTIMISTIC_EXPIRY_MS * 10)).toEqual([failed]);
  });

  it('goes once the server turns out to have stored it after all', () => {
    const stored = { ...failed, messageId: 'real-1', metadata: {} } as WorkspaceMessage;
    expect(pendingOptimisticMessages([failed], [stored], sentAt + 1000)).toEqual([]);
  });
});
