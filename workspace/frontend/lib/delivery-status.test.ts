import { describe, expect, it } from 'vitest';
import { deliveryState, observeServerClock, NO_PICKUP_MS, STALE_RUN_MS } from './delivery-status';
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

  it('lets a real reply after an error win, but not a reply to a newer request', () => {
    const error = from('gpt', T0 + 1000, { messageType: 'error', content: 'rate limited' });
    const retrying = from('gpt', T0 + 2000, { messageType: 'status', content: 'Retrying' });
    const reply = from('gpt', T0 + 3000, { content: 'Here is the review' });
    expect(deliveryState([ask, error], ask, 'gpt', { now: T0 + 4000 })).toBe('failed');
    expect(deliveryState([ask, error, retrying], ask, 'gpt', { now: T0 + 4000, busyHere: true })).toBe('failed');
    expect(deliveryState([ask, error, retrying, reply], ask, 'gpt', { now: T0 + 4000 })).toBe('done');
    // The next request to the same agent is answered; the failed one stays failed.
    const next = msg({ at: T0 + 2500, content: 'Try something else', targetAgents: ['gpt'] });
    expect(deliveryState([ask, error, next, reply], ask, 'gpt', { now: T0 + 4000 })).toBe('failed');
    expect(deliveryState([ask, error, next, reply], next, 'gpt', { now: T0 + 4000 })).toBe('done');
    // A message to someone else in between does not close the window.
    const other = msg({ at: T0 + 2500, content: 'And you?', targetAgents: ['kimi'] });
    expect(deliveryState([ask, error, other, reply], ask, 'gpt', { now: T0 + 4000 })).toBe('done');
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

describe('observeServerClock', () => {
  const MIN = 60_000;
  const history = msg({ at: T0 - 3 * 24 * 60 * MIN, content: 'Days ago' });
  /** Open a thread holding `history`, then see `ask` arrive two seconds after the server stamped it. */
  function sendWithSkew(skew: number) {
    const opened = observeServerClock(null, [history], T0 - MIN + skew);
    const clock = observeServerClock(opened, [history, ask], T0 + 2000 + skew)!;
    const stateAt = (serverTime: number, corrected = true) =>
      deliveryState([history, ask], ask, 'kimi', { now: serverTime + skew + (corrected ? clock.offset : 0) });
    return { opened, clock, stateAt };
  }

  it('does not call a message just sent unanswered when the browser runs 4 minutes fast', () => {
    const { clock, stateAt } = sendWithSkew(4 * MIN);
    expect(stateAt(T0 + 2000, false)).toBe('no_response'); // the browser's own clock gets it wrong
    expect(stateAt(T0 + 2000)).toBe('waiting');
    // Three quiet minutes, nothing new arriving: the verdict still comes.
    expect(observeServerClock(clock, [history, ask], T0 + NO_PICKUP_MS + 5000 + 4 * MIN)).toBe(clock);
    expect(stateAt(T0 + NO_PICKUP_MS - 5000)).toBe('waiting');
    expect(stateAt(T0 + NO_PICKUP_MS + 5000)).toBe('no_response');
  });

  it('still reaches no response on time when the browser runs 4 minutes slow', () => {
    const { stateAt } = sendWithSkew(-4 * MIN);
    expect(stateAt(T0 + NO_PICKUP_MS + 5000, false)).toBe('waiting'); // the browser's own clock gets it wrong
    expect(stateAt(T0 + 2000)).toBe('waiting');
    expect(stateAt(T0 + NO_PICKUP_MS + 5000)).toBe('no_response');
  });

  it('leaves a browser with the right clock alone', () => {
    const { opened, clock, stateAt } = sendWithSkew(0);
    // Old history on arrival is no evidence of anything.
    expect(opened?.offset).toBe(0);
    expect(clock.offset).toBe(0);
    expect(stateAt(T0 + NO_PICKUP_MS - 1000)).toBe('waiting');
    expect(stateAt(T0 + NO_PICKUP_MS + 1)).toBe('no_response');
    // Messages that arrive late (a reconnect's backfill) do not read as a fast clock.
    const late = msg({ at: T0 + 60 * MIN, content: 'While you were away' });
    expect(observeServerClock(clock, [history, ask, late], T0 + 120 * MIN)?.offset).toBe(0);
  });

  it('ignores optimistic messages and starts over, keeping the offset, in another thread', () => {
    const { clock } = sendWithSkew(4 * MIN);
    const optimistic = msg({ at: T0 + 10 * MIN + 4 * MIN, messageId: 'optimistic-1', content: 'Sending' });
    expect(observeServerClock(clock, [history, ask, optimistic], T0 + 10 * MIN + 4 * MIN)).toBe(clock);
    const elsewhere = msg({ at: T0 - 30 * MIN, sessionId: 'other-thread', content: 'Older, in another thread' });
    const switched = observeServerClock(clock, [elsewhere], T0 + 11 * MIN + 4 * MIN)!;
    expect(switched.offset).toBe(clock.offset);
    expect(switched.newestAt).toBe(T0 - 30 * MIN);
  });
});
