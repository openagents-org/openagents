'use strict';

// Optional, one-shot bridge. Only locally approved data can start a desktop turn.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { WorkspaceClient } = require('../src/workspace-client');

async function run(client, consume, argv, approval, env) {
  const [action, product] = argv;
  const { workspaceId, thread, eventId, sender, text } = approval;
  if (!['workbuddy', 'raccoon'].includes(product) ||
      !['doctor', 'send'].includes(action) ||
      !workspaceId || workspaceId !== env.CROSS_AGENT_OA_WORKSPACE ||
      !/^(channel|session)-[a-zA-Z0-9-]{4,64}$/.test(thread) ||
      ![thread, eventId, sender, text].every(v => typeof v === 'string' && v.trim()) ||
      (action === 'doctor' && (argv.length !== 2 || text !== 'doctor ' + product)) ||
      (action === 'send' && (approval.confirmed !== true || argv.length !== 5 ||
       argv[2] !== '--live' || argv[3] !== '--allow-dir' || !path.isAbsolute(argv[4])))) {
    throw new Error('Missing local approval');
  }

  const token = env.CROSS_AGENT_OA_TOKEN;
  const events = await client.getChannelEvents(workspaceId, thread, token);
  const matches = events.filter(e => e.id === eventId);
  const event = matches[0];
  if (matches.length !== 1 || event.target !== 'channel/' + thread ||
      event.type !== 'workspace.message.posted' || event.source !== sender ||
      event.metadata?.recalled || event.payload?.content !== text ||
      !['artifact', 'chat'].includes(event.payload?.message_type || 'chat')) {
    throw new Error('Reviewed event missing or changed');
  }

  // The consumer independently checks the event again and invokes local stdio MCP.
  const receipt = await consume(argv, approval, env);
  if (receipt.workspaceId !== workspaceId || receipt.thread !== thread ||
      receipt.eventId !== eventId || receipt.agent !== product ||
      receipt.tool !== 'cross_agent_' + action ||
      (action === 'doctor' ? typeof receipt.result?.compatible !== 'boolean' :
       receipt.result?.modelCheck !== 'verified' || receipt.result.runtimeSettingsCheck === 'mismatch')) {
    throw new Error('Unconfirmed desktop receipt');
  }
  // Never upload paths, prompts, native session IDs, model output or raw errors.
  const status = action === 'doctor' ? 'compatible = ' + receipt.result.compatible : 'turn completed';
  const summary = product + ' · ' + status;
  const bytes = createHash('sha256').update(JSON.stringify([workspaceId, thread, eventId, product, action])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const key = bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const reply = await client.sendMessage(workspaceId, thread, token, summary, {
    senderName: 'desktop-bridge', messageType: 'artifact', idempotencyKey: key,
    metadata: { target_agents: ['__no_response__'] },
  });
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(reply?.id) ||
      reply.type !== 'workspace.message.posted' || reply.metadata?.recalled ||
      !Array.isArray(reply.metadata?.target_agents) || reply.target !== event.target || reply.payload?.content !== summary ||
      reply.payload.message_type !== 'artifact' || reply.source !== 'openagents:desktop-bridge' ||
      reply.metadata?.target_agents?.length !== 1 || reply.metadata.target_agents[0] !== '__no_response__') {
    throw new Error('Unconfirmed workspace receipt');
  }
  return { thread, messageId: reply.id, summary };
}

async function main() {
  const env = process.env;
  const endpoint = new URL(env.CROSS_AGENT_OA_URL);
  if (endpoint.origin !== env.CROSS_AGENT_OA_URL ||
      !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' &&
        ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname))) ||
      !env.CROSS_AGENT_OA_TOKEN || env.CROSS_AGENT_OA_BEARER ||
      !path.isAbsolute(env.CROSS_AGENT_ROOT)) throw new Error('Check local settings');
  const approval = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
  const { consumer } = require(path.join(env.CROSS_AGENT_ROOT, 'integrations/openagents/consumer.cjs'));
  const client = new WorkspaceClient(endpoint.origin, { agentName: 'desktop-bridge' });
  console.log(JSON.stringify(await run(client, consumer, process.argv.slice(2), approval, env)));
}

module.exports = { run };
if (require.main === module) main().catch(() => {
  console.error('Unconfirmed. Inspect the original desktop turn and workspace before any retry.');
  process.exitCode = 1;
});
