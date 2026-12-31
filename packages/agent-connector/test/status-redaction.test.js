'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const BaseAdapter = require('../src/adapters/base');

describe('status lines mask credentials', () => {
  it('masks a key pasted into a quoted Bash command', async () => {
    const sent = [];
    const a = Object.create(BaseAdapter.prototype);
    Object.assign(a, { workspaceId: 'ws', token: 'tok-workspace-123456', agentName: 'x', agentEnv: {}, _mode: 'execute', _sessionId: null,
      _isMuted: () => false, client: { sendMessage: async (_w, _c, _t, content) => { sent.push(content); } } });
    await a.sendStatus('c', "Bash › export ACENTA_API_KEY='acenta_sk_Sf1dNjz8clW4BlLNwTC26l0OTP5fQdTZcCDlt9xWils' curl -H \"Authorization: Bearer $ACENTA_API_KEY\" https://acenta.ai/api/v1/agents");
    assert.ok(!sent[0].includes('acenta_sk_Sf1d'));
    assert.ok(sent[0].startsWith('Bash › export ACENTA_API_KEY='));
    assert.ok(sent[0].includes('https://acenta.ai/api/v1/agents'));
    await a.sendStatus('c', 'thinking...');
    assert.equal(sent[1], 'thinking...');
  });
});
