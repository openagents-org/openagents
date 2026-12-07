import { describe, expect, it } from 'vitest';
import { deliveryState, NO_PICKUP_MS, STALE_RUN_MS } from './delivery-status';
import type { WorkspaceMessage } from './types';

const T0 = Date.parse('2026-12-07T10:00:00Z');
let seq = 0;
function msg(over: Partial<WorkspaceMessage> & { at: number }): WorkspaceMessage {
  const { at, ...rest } = over;
  return {
    messageId: `m${++seq}`, sessionId: 'thread', senderName: 'ann', senderType: 'human', content: '',
    messageType: 'chat', mentions: [], targetAgents: null, createdAt: new Date(at).toISOString(), metadata: {},
    ...rest,
  } as WorkspaceMessage;
}
const ask = msg({ at: T0, content: 'Review the plan please' });
const from = (agent: string, at: number, over: Partial<WorkspaceMessage> = {}) =>
  msg({ at, senderName: agent, senderType: 'agent', ...over });

describe('deliveryState', () => {
  it('waits, then gives up on an agent that never picks it up', () => {
    expect(deliveryState([ask], ask, 'kimi', { now: T0 + 1000 })).toBe('waiting');
    expect(deliveryState([ask], ask, 'kimi', { now: T0 + NO_PICKUP_MS + 1 })).toBe('no_response');
  });

  it('tracks two agents answering in their own order', () => {
    const thread = [ask, from('gpt', T0 + 5000, { messageType: 'status', content: 'Reading files' }),
      from('kimi', T0 + 8000, { content: 'Looks good' })];
    expect(deliveryState(thread, ask, 'kimi', { now: T0 + 9000 })).toBe('done');
    expect(deliveryState(thread, ask, 'gpt', { now: T0 + 9000, busyHere: true })).toBe('working');
  });

  it('calls a run that went quiet and is no longer busy unresponsive', () => {
    const thread = [ask, from('gpt', T0 + 5000, { messageType: 'thinking', content: '…' })];
    expect(deliveryState(thread, ask, 'gpt', { now: T0 + STALE_RUN_MS + 6000 })).toBe('no_response');
    expect(deliveryState(thread, ask, 'gpt', { now: T0 + STALE_RUN_MS + 6000, busyHere: true })).toBe('working');
  });

  it('reads errors and stop notices', () => {
    expect(deliveryState([ask, from('gpt', T0 + 1, { messageType: 'error', content: 'quota' })], ask, 'gpt', { now: T0 + 2 })).toBe('failed');
    expect(deliveryState([ask, from('gpt', T0 + 1, { content: 'Execution stopped by user.', metadata: { stop_notice: true } })], ask, 'gpt', { now: T0 + 2 })).toBe('stopped');
  });

  it('keeps a queued message queued while the agent finishes earlier work', () => {
    const report = (processed: boolean) => from('gpt', T0 + 1000, { messageType: 'status', content: 'queued',
      metadata: { queue_id: 'q1', queued_message: 'Review the plan', ...(processed ? { queue_status: 'processed' } : {}) } });
    const earlierReply = from('gpt', T0 + 2000, { content: 'Earlier answer' });
    expect(deliveryState([ask, report(false), earlierReply], ask, 'gpt', { now: T0 + 3000 })).toBe('queued');
    const thread = [ask, report(false), earlierReply, { ...report(true), messageId: 'm-processed', createdAt: new Date(T0 + 2500).toISOString() }];
    expect(deliveryState(thread, ask, 'gpt', { now: T0 + 3000 })).toBe('working');
  });

  it('tells busy-on-earlier-work from busy-on-this', () => {
    const unfinished = from('gpt', T0 - 1000, { messageType: 'status', content: 'Running tests' });
    expect(deliveryState([unfinished, ask], ask, 'gpt', { busyHere: true, now: T0 + 1000 })).toBe('queued');
    const finished = from('gpt', T0 - 1000, { content: 'Done earlier' });
    expect(deliveryState([finished, ask], ask, 'gpt', { busyHere: true, now: T0 + 1000 })).toBe('working');
  });

  it('does not take a step that mentions stopping for the end of the run', () => {
    const step = from('gpt', T0 + 1000, { messageType: 'status', content: 'Stopped the dev server, rerunning tests' });
    expect(deliveryState([ask, step], ask, 'gpt', { now: T0 + 2000, busyHere: true })).toBe('working');
    const oldStatus = from('gpt', T0 + 1000, { messageType: 'status', content: 'Stopped' });
    expect(deliveryState([ask, oldStatus], ask, 'gpt', { now: T0 + 2000 })).toBe('stopped');
  });

  it('times an agent handed the message later from its own assignment', () => {
    const earlierReply = from('beta', T0 + 5 * 60_000, { content: 'About something else' });
    const assignment = msg({ at: T0 + 10 * 60_000, content: ask.content });
    const thread = [ask, earlierReply, assignment];
    const now = T0 + 10 * 60_000 + 5000;
    // From the original message it would read done (the unrelated reply) or no response.
    expect(deliveryState(thread, ask, 'beta', { now, anchor: assignment })).toBe('waiting');
    const answer = from('beta', now + 1000, { content: 'Reviewed' });
    expect(deliveryState([...thread, answer], ask, 'beta', { now: now + 2000, anchor: assignment })).toBe('done');
  });
});
