'use strict';
/**
 * Queued messages that will never run are closed out, and a thread's queue is
 * bounded (issue #492: a multi-agent workspace after restart).
 *
 * The workspace lists a message as "Queued" from the agent's "message queued"
 * status until a status with the same queue_id closes it. A stop dropped the
 * queue without one, so those messages stayed "Queued" for good.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/temp-home').useTempHome();

const BaseAdapter = require('../src/adapters/base');
const { MAX_CHANNEL_QUEUE } = BaseAdapter;

const tick = () => new Promise((r) => setTimeout(r, 0));

function mkAdapter() {
  const adapter = new BaseAdapter({ workspaceId: 'ws', channelName: 'thread', token: 'token', agentName: 'agent' });
  adapter.sent = [];
  adapter.client = {
    sendMessage: async (_ws, channel, _token, content, opts) => {
      adapter.sent.push({ channel, content, type: opts && opts.messageType, meta: (opts && opts.metadata) || {} });
    },
  };
  adapter._schedulePresenceHeartbeat = () => {};
  adapter._wakeControlPoller = () => {};
  return adapter;
}

const droppedIds = (adapter) => adapter.sent
  .filter((m) => m.type === 'status' && m.meta.queue_status === 'dropped')
  .map((m) => `${m.channel}:${m.meta.queue_id}`);

describe('queued messages a stop drops', () => {
  it('reports each one as dropped, past the stopped thread\'s mute', async () => {
    const adapter = mkAdapter();
    adapter._channelQueues.thread = [{ content: 'a', _queueId: 'q1' }, { content: 'b', _queueId: 'q2' }];
    adapter._channelQueues.other = [{ content: 'c', _queueId: 'q3' }];
    adapter._mutedChannels.add('thread');

    adapter._markStopRequested('thread');
    await tick();

    assert.deepEqual(droppedIds(adapter), ['thread:q1', 'thread:q2']);
    assert.equal(adapter._channelQueues.thread, undefined);
    assert.equal(adapter._channelQueues.other.length, 1, 'another thread keeps its queue');
  });

  it('a workspace-wide stop reports every thread\'s queue', async () => {
    const adapter = mkAdapter();
    adapter._channelQueues.thread = [{ content: 'a', _queueId: 'q1' }];
    adapter._channelQueues.other = [{ content: 'c', _queueId: 'q3' }];

    adapter._markStopRequested(null);
    await tick();

    assert.deepEqual(droppedIds(adapter).sort(), ['other:q3', 'thread:q1']);
    assert.deepEqual(adapter._channelQueues, {});
  });

  it('does not report the adapter\'s own follow-ups, which were never listed', async () => {
    const adapter = mkAdapter();
    adapter._channelQueues.thread = [{ content: 'continue your plan', _todoNudge: true }];
    adapter._markStopRequested('thread');
    await tick();
    assert.deepEqual(droppedIds(adapter), []);
  });

  it('reports a queued message accepted before a stop that the drain loop reaches', async () => {
    const adapter = mkAdapter();
    const handled = [];
    adapter._handleMessage = async (m) => { handled.push(m.content); };
    const queued = { content: 'queued', _queueId: 'q1', _acceptedGeneration: adapter._stopGenerationFor('thread') };
    adapter._channelQueues.thread = [queued];
    // A stop that moved the generation on without reaching this queue.
    adapter._channelStopGeneration.thread = 1;

    await adapter._channelWorker('thread', { content: 'first' });
    await tick();

    assert.deepEqual(handled, ['first']);
    assert.deepEqual(droppedIds(adapter), ['thread:q1']);
    assert.ok(!adapter.sent.some((m) => m.meta.queue_status === 'processed'));
  });

  it('does not report a message as dropped once it was reported as processed', async () => {
    const adapter = mkAdapter();
    adapter._handleMessage = async () => {};
    const queued = { content: 'queued', messageId: 'm2', _queueId: 'q1', _acceptedGeneration: adapter._stopGenerationFor('thread') };
    adapter._channelQueues.thread = [queued];
    // The stop lands after "processing queued message" went out, while the
    // thread's history is fetched for it.
    adapter._applyThreadHistory = async (_ch, m) => { if (m.messageId === 'm2') adapter._markStopRequested('thread'); };
    adapter.client.getRecentMessages = async () => [];

    await adapter._channelWorker('thread', { content: 'first', messageId: 'm1' });
    await tick();

    assert.ok(adapter.sent.some((m) => m.meta.queue_status === 'processed'));
    assert.deepEqual(droppedIds(adapter), []);
  });

  it('a send that fails does not break the stop', async () => {
    const adapter = mkAdapter();
    adapter.client.sendMessage = async () => { throw new Error('offline'); };
    adapter._channelQueues.thread = [{ content: 'a', _queueId: 'q1' }];
    assert.doesNotThrow(() => adapter._markStopRequested('thread'));
    await tick();
    assert.equal(adapter._channelQueues.thread, undefined);
  });
});

describe('a thread\'s queue is bounded', () => {
  it(`queues up to ${MAX_CHANNEL_QUEUE} messages, then turns the next one away with a notice`, async () => {
    const adapter = mkAdapter();
    adapter._mutedChannels.add('thread'); // a stop still winding down must not swallow the notice
    adapter._channelBusy.add('thread');
    for (let i = 0; i < MAX_CHANNEL_QUEUE; i++) {
      await adapter._dispatchMessage({ content: `m${i}`, sessionId: 'thread' });
    }
    assert.equal(adapter._channelQueues.thread.length, MAX_CHANNEL_QUEUE);
    const before = adapter.sent.length;

    await adapter._dispatchMessage({ content: 'one too many', sessionId: 'thread' });

    assert.equal(adapter._channelQueues.thread.length, MAX_CHANNEL_QUEUE);
    const after = adapter.sent.slice(before);
    assert.equal(after.length, 1);
    assert.match(after[0].content, /was not queued/);
    assert.equal(after[0].meta.status_kind, 'error');
    assert.equal(after[0].meta.queue_id, undefined, 'not listed as queued');
  });
});
