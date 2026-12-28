'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../examples/cross-agent');
const replyId = require('node:crypto').randomUUID();
const env = { CROSS_AGENT_OA_WORKSPACE: 'workspace' };
const approval = { workspaceId: 'workspace', thread: 'channel-demo', eventId: 'event', sender: 'human:reviewer', text: 'doctor raccoon' };
const event = { id: 'event', type: 'workspace.message.posted', source: approval.sender, target: 'channel/channel-demo', payload: { content: approval.text } };
const receipt = { ...approval, agent: 'raccoon', tool: 'cross_agent_doctor', result: { compatible: true, answer: 'private' } };

test('a reviewed check publishes only a non-routing compatibility status', async () => {
  const client = {
    getChannelEvents: async () => [event],
    async sendMessage(w, thread, token, content, options) {
      assert.equal(content, 'raccoon · compatible = true');
      assert.deepEqual(options.metadata.target_agents, ['__no_response__']);
      assert.equal(thread, approval.thread);
      assert.match(options.idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      return { id: replyId, type: event.type, target: event.target, source: 'openagents:desktop-bridge',
        payload: { content, message_type: options.messageType }, metadata: options.metadata };
    },
  };
  const result = await run(client, async () => receipt, ['doctor', 'raccoon'], approval, env);
  assert.equal(result.messageId, replyId);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('no execution for changed or recalled messages or missing local consent', async () => {
  for (const changed of [{ source: 'other' }, { target: 'channel/other' }, { metadata: { recalled: true } }, { payload: { content: 'edited' } }]) {
    const client = { getChannelEvents: async () => [{ ...event, ...changed }] };
    await assert.rejects(run(client, assert.fail, ['doctor', 'raccoon'], approval, env), /missing or changed/);
  }
  await assert.rejects(run({}, assert.fail, ['send', 'raccoon'], approval, env), /approval/);
});

test('a mismatched receipt never goes back to the workspace', async () => {
  const client = { getChannelEvents: async () => [event] };
  await assert.rejects(run(client, async () => ({ ...receipt, eventId: 'other' }), ['doctor', 'raccoon'], approval, env), /desktop receipt/);
});
test('live mode publishes only the completion marker and rejects inconsistent evidence', async () => {
  const input = { ...approval, text: 'review', confirmed: true, title: 'Review' };
  const args = ['send', 'workbuddy', '--live', '--allow-dir', __dirname];
  const result = { ...receipt, agent: 'workbuddy', tool: 'cross_agent_send',
    result: { modelCheck: 'verified', answer: 'private' } };
  const client = {
    getChannelEvents: async () => [{ ...event, payload: { content: input.text } }],
    async sendMessage(w, thread, token, content, options) {
      assert.equal(content, 'workbuddy · turn completed');
      return { type: event.type, id: replyId, target: event.target, source: 'openagents:desktop-bridge',
        payload: { content, message_type: 'artifact' }, metadata: options.metadata };
    },
  };
  await run(client, async () => result, args, input, env);
  await assert.rejects(run(client, async () => ({ ...result,
    result: { ...result.result, runtimeSettingsCheck: 'mismatch' } }), args, input, env), /desktop receipt/);
  const post = client.sendMessage;
  for (const change of [{ type: 'other' }, { metadata: { recalled: true, target_agents: ['__no_response__'] } }]) {
    client.sendMessage = async (...params) => ({ ...await post(...params), ...change });
    await assert.rejects(run(client, async () => result, args, input, env), /workspace receipt/);
  }
});
