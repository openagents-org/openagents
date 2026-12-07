import { describe, expect, it } from 'vitest';
import { settleStop, type StopRequest } from './agent-stop-store';
import type { WorkspaceMessage } from './types';

const AT = Date.parse('2026-12-07T10:00:00Z');
const notice = (agent: string, at: number, content: string): WorkspaceMessage => ({
  messageId: `n-${agent}-${at}`, sessionId: 'thread', senderName: agent, senderType: 'agent', content,
  messageType: 'chat', mentions: [], targetAgents: null, createdAt: new Date(at).toISOString(), metadata: { stop_notice: true },
} as WorkspaceMessage);

describe('settleStop', () => {
  const pending: StopRequest = { at: AT, phase: 'stopping' };

  it('confirms from the agent own notice after the request', () => {
    expect(settleStop(pending, 'gpt', [notice('gpt', AT + 2000, 'Execution stopped by user.')]).phase).toBe('stopped');
    const failed = settleStop(pending, 'gpt', [notice('gpt', AT + 2000, 'Stopping failed — the agent process did not exit.')]);
    expect(failed.phase).toBe('failed');
    expect(failed.reason).toMatch(/Stopping failed/);
  });

  it('ignores another agent and notices from before the request', () => {
    expect(settleStop(pending, 'gpt', [notice('kimi', AT + 2000, 'Execution stopped by user.')])).toBe(pending);
    expect(settleStop(pending, 'gpt', [notice('gpt', AT - 60_000, 'Execution stopped by user.')])).toBe(pending);
  });

  it('a late notice still settles an unconfirmed stop', () => {
    expect(settleStop({ at: AT, phase: 'unconfirmed' }, 'gpt', [notice('gpt', AT + 40_000, 'Execution stopped by user.')]).phase).toBe('stopped');
  });

  it('is not confirmed by a progress step that says it stopped something', () => {
    const step = { ...notice('gpt', AT + 2000, 'Stopped the dev server'), messageType: 'status', metadata: {} } as WorkspaceMessage;
    expect(settleStop(pending, 'gpt', [step])).toBe(pending);
  });
});
