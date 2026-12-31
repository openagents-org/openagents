'use strict';
// Computer tools: listed only when the workspace says this agent has a cloud computer, and relayed
// through the workspace's /v1/computers endpoints.
const test = require('node:test');
const assert = require('node:assert');
const { McpServer } = require('../src/mcp-server');

function server(ws) {
  const s = new McpServer({ wsClient: ws, workspaceId: 'ws1', channelName: 'ch', agentName: 'bot', token: 'tok' });
  const out = [];
  s._write = (m) => out.push(JSON.parse(m));
  return { s, out };
}

test('no computer tools without a computer (self-hosted 404, or none)', async () => {
  for (const ws of [{ computersForAgent: async () => { const e = new Error('HTTP 404'); e.status = 404; throw e; } },
                    { computersForAgent: async () => ({ available: true, computers: [] }) }]) {
    const { s, out } = server(ws);
    await s._handleRequest({ id: 1, method: 'tools/list' });
    assert.ok(!out[0].result.tools.some((t) => t.name.startsWith('workspace_computer_')));
  }
});

test('computer tools listed and relayed to the owner\'s first own computer', async () => {
  const calls = [];
  const ws = {
    computersForAgent: async () => ({ available: true, computers: [
      { id: 'agentbox', name: 'helper-computer', ofAgent: 'helper', online: true, control: 'agent' },
      { id: 'c1', name: 'desk', ofAgent: null, online: true, control: 'agent' }] }),
    computerCall: async (...a) => { calls.push(a); return { tab_id: 't1', url: 'https://example.com/', title: 'Example' }; },
  };
  const { s, out } = server(ws);
  await s._handleRequest({ id: 1, method: 'tools/list' });
  assert.ok(out[0].result.tools.some((t) => t.name === 'workspace_computer_act'));
  await s._handleRequest({ id: 2, method: 'tools/call', params: { name: 'workspace_computer_navigate', arguments: { url: 'https://example.com' } } });
  assert.deepStrictEqual(calls[0].slice(0, 7), ['ws1', 'tok', 'bot', 'c1', 'POST', 'browser/navigate', { url: 'https://example.com' }]);
  assert.match(out[1].result.content[0].text, /Example/);
  await s._handleRequest({ id: 3, method: 'tools/call', params: { name: 'workspace_computer_list', arguments: {} } });
  assert.match(out[2].result.content[0].text, /c1: desk/);
  assert.match(out[2].result.content[0].text, /computer of agent helper/);
});
