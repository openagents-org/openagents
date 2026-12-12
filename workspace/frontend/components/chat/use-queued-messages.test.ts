import { describe, expect, it } from 'vitest';
import type { WorkspaceMessage } from '@/lib/types';
import { agentBusyInThread, agentRunningInThread, arrangeQueuedMessages, deriveQueuedMessages, queueHolder, unresolvedPending, waitingRequests } from './use-queued-messages';

const human = (id: string, content: string, messageType = 'chat'): WorkspaceMessage => ({
  messageId: id, senderId: 'me', senderAddress: 'human:me@example.com', sessionId: 't', senderType: 'human', senderName: 'me',
  content, mentions: [], targetAgents: null, messageType, metadata: {}, createdAt: '',
});
const agent = (id: string, content: string): WorkspaceMessage => ({ ...human(id, content), senderId: null, senderAddress: 'openagents:a', senderType: 'agent', senderName: 'a' });
const status = (id: string, metadata: Record<string, unknown>): WorkspaceMessage => ({
  messageId: id, senderId: null, senderAddress: 'openagents:a', sessionId: 't', senderType: 'agent', senderName: 'a',
  content: 'message queued', mentions: [], targetAgents: null, messageType: 'status', metadata, createdAt: '',
});

describe('deriveQueuedMessages', () => {
  it('lists unprocessed queued messages oldest first', () => {
    const messages = [
      status('1', { queue_id: 'q1', queued_message: 'first' }),
      status('2', { queue_id: 'q2', queued_message: 'second' }),
      status('3', { queue_id: 'q3', queued_message: 'third' }),
      status('4', { queue_id: 'q2', queue_status: 'processed' }),
    ];
    expect(deriveQueuedMessages(messages)).toEqual([
      { queueId: 'q1', content: 'first' },
      { queueId: 'q3', content: 'third' },
    ]);
  });

  it('drops messages the user cancelled', () => {
    const messages = [status('1', { queue_id: 'q1', queued_message: 'first' })];
    expect(deriveQueuedMessages(messages, new Set(['q1']))).toEqual([]);
  });
});

describe('cancelled queue entries', () => {
  it('treats a posted queue_cancel as cancelled', () => {
    const messages = [status('1', { queue_id: 'q1', queued_message: 'first' }), human('2', '__queue_cancel:q1', 'queue_cancel')];
    expect(deriveQueuedMessages(messages)).toEqual([]);
  });
});

describe('arrangeQueuedMessages', () => {
  const ids = (messages: WorkspaceMessage[]) => messages.map((m) => m.messageId);

  it('hides a queued message and its queue status while it waits', () => {
    const messages = [
      human('u1', 'Build the page'), agent('a1', 'working on it'),
      human('u2', 'Also add pricing'), status('s1', { queue_id: 'q1', queued_message: 'Also add pricing' }),
    ];
    expect(ids(arrangeQueuedMessages(messages))).toEqual(['u1', 'a1']);
  });

  it('shows the message where the agent starts processing it', () => {
    const messages = [
      human('u1', 'Build the page'), human('u2', 'Also add pricing'),
      status('s1', { queue_id: 'q1', queued_message: 'Also add pricing' }),
      agent('a1', 'Page is done'), status('s2', { queue_id: 'q1', queue_status: 'processed' }), agent('a2', 'Adding pricing'),
    ];
    expect(ids(arrangeQueuedMessages(messages))).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('drops cancelled messages and the cancel signal', () => {
    const messages = [
      human('u1', 'Also add pricing'), status('s1', { queue_id: 'q1', queued_message: 'Also add pricing' }),
      human('c1', '__queue_cancel:q1', 'queue_cancel'), agent('a1', 'done'),
    ];
    expect(ids(arrangeQueuedMessages(messages))).toEqual(['a1']);
  });

  it('matches long messages on the reported prefix and leaves other messages alone', () => {
    const long = 'x'.repeat(300);
    const messages = [human('u0', 'unrelated'), human('u1', long), status('s1', { queue_id: 'q1', queued_message: long.slice(0, 200) })];
    expect(ids(arrangeQueuedMessages(messages))).toEqual(['u0']);
  });

  it('returns the same array when nothing is queued', () => {
    const messages = [human('u1', 'hi'), agent('a1', 'hello')];
    expect(arrangeQueuedMessages(messages)).toBe(messages);
  });
});

describe('pending queue entries', () => {
  const ids = (messages: WorkspaceMessage[]) => messages.map((m) => m.messageId);
  const entry = { id: 'p1', content: 'Also add pricing', sentAt: 0 };

  it('hides a message sent to a busy agent before its queue report arrives', () => {
    const messages = [human('u1', 'Build the page'), human('u2', 'Also add pricing')];
    expect(ids(arrangeQueuedMessages(messages, [entry]))).toEqual(['u1']);
    expect(deriveQueuedMessages(messages, new Set(), [entry])).toEqual([{ queueId: 'p1', content: 'Also add pricing', pending: true }]);
  });

  it('hands over to the agent queue report once it arrives', () => {
    const messages = [human('u2', 'Also add pricing'), status('s1', { queue_id: 'q1', queued_message: 'Also add pricing' })];
    expect(unresolvedPending(messages, [entry])).toEqual([]);
    expect(deriveQueuedMessages(messages, new Set(), [entry])).toEqual([{ queueId: 'q1', content: 'Also add pricing' }]);
    expect(ids(arrangeQueuedMessages(messages, [entry]))).toEqual([]);
  });
});

describe('agentBusyInThread', () => {
  const at = (msg: WorkspaceMessage, iso: string) => ({ ...msg, createdAt: iso });
  const now = Date.parse('2026-11-08T12:00:00Z');
  const working = status('s1', {});

  it('trusts presence until the agent posts a finished reply', () => {
    expect(agentBusyInThread({ agentName: 'a', busyChannels: ['t'] }, 't', [human('u1', 'go')], now)).toBe(true);
    expect(agentBusyInThread({ agentName: 'a', busyChannels: ['t'] }, 't', [human('u1', 'go'), working], now)).toBe(true);
    expect(agentBusyInThread({ agentName: 'a', busyChannels: ['t'] }, 't', [working, agent('a1', 'Done.')], now)).toBe(false);
  });

  it('counts a fresh working step as busy when presence lags', () => {
    expect(agentBusyInThread({ agentName: 'a', busyChannels: [] }, 't', [at(working, '2026-11-08T11:59:30Z')], now)).toBe(true);
    expect(agentBusyInThread({ agentName: 'a', busyChannels: [] }, 't', [at(working, '2026-11-08T11:50:00Z')], now)).toBe(false);
    expect(agentBusyInThread({ agentName: 'a', busyChannels: [] }, 't', [agent('a1', 'Done.')], now)).toBe(false);
  });
});

describe('waitingRequests', () => {
  it('pairs each waiting request with its queue id, in answer order', () => {
    const messages = [
      human('m1', '@a first'), status('s1', { queue_id: 'q1', queued_message: '@a first' }),
      human('m2', '@a second'), status('s2', { queue_id: 'q2', queued_message: '@a second' }),
    ];
    expect(waitingRequests(messages).map((w) => [w.queueId, w.message.messageId])).toEqual([['q1', 'm1'], ['q2', 'm2']]);
  });

  it('leaves out requests the agent started on and requests taken back', () => {
    const messages = [
      human('m1', '@a first'), status('s1', { queue_id: 'q1', queued_message: '@a first' }),
      human('m2', '@a second'), status('s2', { queue_id: 'q2', queued_message: '@a second' }),
      human('m3', '@a third'), status('s3', { queue_id: 'q3', queued_message: '@a third' }),
      status('s4', { queue_id: 'q1', queue_status: 'processed' }),
      human('c1', '__queue_cancel:q2', 'queue_cancel'),
    ];
    expect(waitingRequests(messages).map((w) => w.queueId)).toEqual(['q3']);
    // The cancelled request stays out of the thread too.
    expect(arrangeQueuedMessages(messages).map((m) => m.messageId)).toEqual(['m1']);
  });
});

describe('agentRunningInThread', () => {
  const now = Date.parse('2026-11-08T12:00:00Z');
  const busy = { agentName: 'a', busyChannels: ['t'] };
  const to = (id: string, ...targetAgents: string[]): WorkspaceMessage => ({ ...human(id, 'go on'), targetAgents });
  const stopNotice = { ...agent('a2', 'Execution stopped by user.'), metadata: { stop_notice: true } };

  it('shows the run of an agent that posts no steps, once it is asked again', () => {
    const asked = [human('u1', 'go'), agent('a1', 'Done.'), to('u2', 'a')];
    // The thread alone says it finished; presence says it is on the new request.
    expect(agentBusyInThread(busy, 't', asked, now)).toBe(false);
    expect(agentRunningInThread(busy, 't', asked, now)).toBe(true);
    expect(agentRunningInThread(busy, 't', [human('u1', 'go'), stopNotice, to('u2', 'a')], now)).toBe(true);
  });

  it('still lets a finished reply overrule lagging presence', () => {
    expect(agentRunningInThread(busy, 't', [to('u1', 'a'), agent('a1', 'Done.')], now)).toBe(false);
    // What came after was for someone else.
    expect(agentRunningInThread(busy, 't', [to('u1', 'a'), agent('a1', 'Done.'), to('u2', 'b'), to('u3', '__no_response__')], now)).toBe(false);
    // Not busy here at all.
    expect(agentRunningInThread({ agentName: 'a', busyChannels: [] }, 't', [agent('a1', 'Done.'), to('u2', 'a')], now)).toBe(false);
  });

  it('agrees with agentBusyInThread wherever that already says busy', () => {
    expect(agentRunningInThread(busy, 't', [human('u1', 'go')], now)).toBe(true);
    expect(agentRunningInThread(busy, 't', [human('u1', 'go'), status('s1', {})], now)).toBe(true);
  });
});

// Issue #492: queued messages that will never run must not stay "Queued".
describe('queued messages that will never run', () => {
  const ids = (messages: WorkspaceMessage[]) => messages.map((m) => m.messageId);
  const now = Date.parse('2026-12-08T12:00:00Z');
  const queuedAt = (createdAt: string) => ({ ...status('s1', { queue_id: 'q1', queued_message: 'Also add pricing' }), createdAt });

  it('closes an entry the agent reports as dropped, and puts the message back where it was sent', () => {
    const messages = [
      human('u1', 'Build the page'), human('u2', 'Also add pricing'),
      status('s1', { queue_id: 'q1', queued_message: 'Also add pricing' }),
      agent('a1', 'Stopped.'), status('s2', { queue_id: 'q1', queue_status: 'dropped' }),
    ];
    expect(deriveQueuedMessages(messages)).toEqual([]);
    expect(ids(arrangeQueuedMessages(messages))).toEqual(['u1', 'u2', 'a1']);
  });

  it('drops the entries of an agent no longer busy in the thread (its daemon restarted)', () => {
    const messages = [human('u2', 'Also add pricing'), queuedAt('2026-12-08T10:00:00Z')];
    const holds = queueHolder([{ agentName: 'a', status: 'online', presenceState: 'idle', busyChannels: [], queueDepth: 0 }], 't', messages, now);
    expect(deriveQueuedMessages(messages, new Set(), [], holds)).toEqual([]);
    expect(ids(arrangeQueuedMessages(messages, [], holds))).toEqual(['u2']);
    const offline = queueHolder([{ agentName: 'a', status: 'offline', presenceState: 'working', busyChannels: ['t'], queueDepth: 1 }], 't', messages, now);
    expect(deriveQueuedMessages(messages, new Set(), [], offline)).toEqual([]);
  });

  it('keeps them while presence says the agent still has work, however long it has been silent', () => {
    const messages = [human('u2', 'Also add pricing'), queuedAt('2026-12-08T10:00:00Z')];
    for (const presence of [
      { presenceState: 'working', busyChannels: ['t'], queueDepth: 0 },
      { presenceState: 'working', busyChannels: ['other'], queueDepth: 1 },
    ]) {
      const holds = queueHolder([{ agentName: 'a', status: 'online', ...presence }], 't', messages, now);
      expect(deriveQueuedMessages(messages, new Set(), [], holds)).toHaveLength(1);
    }
  });

  it('keeps them for a connector that reports no presence', () => {
    const messages = [queuedAt('2026-12-08T10:00:00Z')];
    const holds = queueHolder([{ agentName: 'a', status: 'online', presenceState: null, busyChannels: [], queueDepth: 0 }], 't', messages, now);
    expect(deriveQueuedMessages(messages, new Set(), [], holds)).toHaveLength(1);
  });

  it('shows a message once when a stop lands after it was reported as processed', () => {
    const messages = [
      human('u1', 'Build the page'), human('u2', 'Also add pricing'),
      status('s1', { queue_id: 'q1', queued_message: 'Also add pricing' }),
      agent('a1', 'Page is done'), status('s2', { queue_id: 'q1', queue_status: 'processed' }),
      status('s3', { queue_id: 'q1', queue_status: 'dropped' }),
    ];
    expect(ids(arrangeQueuedMessages(messages))).toEqual(['u1', 'a1', 'u2']);
  });

  it('keeps them while the agent is busy here, by presence or a fresh step', () => {
    const old = [human('u2', 'Also add pricing'), queuedAt('2026-12-08T10:00:00Z')];
    const busy = queueHolder([{ agentName: 'a', status: 'online', presenceState: 'working', busyChannels: ['t'], queueDepth: 1 }], 't', old, now);
    expect(deriveQueuedMessages(old, new Set(), [], busy)).toEqual([{ queueId: 'q1', content: 'Also add pricing' }]);
    expect(ids(arrangeQueuedMessages(old, [], busy))).toEqual([]);

    const fresh = [human('u2', 'Also add pricing'), queuedAt('2026-12-08T11:59:50Z')];
    const lagging = queueHolder([{ agentName: 'a', status: 'online', presenceState: 'idle', busyChannels: [], queueDepth: 0 }], 't', fresh, now);
    expect(deriveQueuedMessages(fresh, new Set(), [], lagging)).toEqual([{ queueId: 'q1', content: 'Also add pricing' }]);
  });

  it('counts every agent as holding its queue until the agent list has loaded', () => {
    const messages = [queuedAt('2026-12-08T10:00:00Z')];
    expect(deriveQueuedMessages(messages, new Set(), [], queueHolder([], 't', messages, now))).toHaveLength(1);
  });
});
