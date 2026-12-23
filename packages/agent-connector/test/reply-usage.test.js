'use strict';

/**
 * Each reply carries the tokens it cost, so the workspace can show them.
 *
 * The two CLIs count differently (measured 2026-12-18):
 *  - Claude Code: the `result` event's `usage` is this turn's, while
 *    `total_cost_usd` keeps growing for the life of the process.
 *  - Codex: `turn.completed` carries the running total of the whole thread,
 *    and its input count already contains the cached part.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/temp-home').useTempHome();

const { buildUsage, usageFromClaudeResult, codexTotals, usageFromCodexTotals } = require('../src/usage');
const CodexAdapter = require('../src/adapters/codex');
const BaseAdapter = require('../src/adapters/base');
const ClaudeAdapter = require('../src/adapters/claude');

describe('usage of a Claude turn', () => {
  // Two turns of one process; the second handed a sum to a sub-agent.
  const first = {
    usage: { input_tokens: 6, output_tokens: 147, cache_read_input_tokens: 20831, cache_creation_input_tokens: 40259 },
    modelUsage: { 'claude-opus-5-5': { inputTokens: 6, outputTokens: 147, cacheReadInputTokens: 20831, cacheCreationInputTokens: 40259 } },
    total_cost_usd: 0.2084,
  };
  const second = {
    usage: { input_tokens: 6, output_tokens: 192, cache_read_input_tokens: 41869, cache_creation_input_tokens: 1129 },
    modelUsage: {
      'claude-opus-5-5': { inputTokens: 12, outputTokens: 339, cacheReadInputTokens: 62700, cacheCreationInputTokens: 41388 },
      'claude-haiku-5-5': { inputTokens: 2, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 14839 },
    },
    total_cost_usd: 0.3006,
  };

  it('counts a new session\'s first turn, whose two counts agree, with its cost', () => {
    const { usage, totals } = usageFromClaudeResult(first);
    assert.deepEqual(usage, {
      input_tokens: 6, output_tokens: 147, cache_read_tokens: 20831, cache_write_tokens: 40259,
      total_tokens: 61243, cost_usd: 0.2084,
    });
    assert.equal(totals.cacheCreationInputTokens, 40259);
  });

  it('counts a later turn as the growth, with the sub-agent\'s tokens', () => {
    const { usage } = usageFromClaudeResult(second, usageFromClaudeResult(first).totals);
    assert.deepEqual(usage, {
      input_tokens: 8, output_tokens: 195, cache_read_tokens: 41869, cache_write_tokens: 15968,
      total_tokens: 58040, cost_usd: 0.0922,
    });
  });

  it('does not book a resumed session\'s history to the first turn seen of it', () => {
    // No totals on record: the running counts hold both turns, the turn's own only the second.
    const { usage, totals } = usageFromClaudeResult(second);
    assert.deepEqual(usage, {
      input_tokens: 6, output_tokens: 192, cache_read_tokens: 41869, cache_write_tokens: 1129, total_tokens: 43196,
    });
    assert.equal(totals.cacheCreationInputTokens, 56227, 'and the next turn has a base');
  });

  it('falls back to the turn\'s own counts, without a cost, when the running counts went backwards', () => {
    const { usage } = usageFromClaudeResult(first, usageFromClaudeResult(second).totals);
    assert.deepEqual(usage, {
      input_tokens: 6, output_tokens: 147, cache_read_tokens: 20831, cache_write_tokens: 40259, total_tokens: 61243,
    });
  });

  it('uses the turn\'s own counts when the CLI gives no per-model totals', () => {
    const { usage, totals } = usageFromClaudeResult({ usage: first.usage, total_cost_usd: 1 });
    assert.equal(usage.total_tokens, 61243);
    assert.equal(usage.cost_usd, undefined);
    assert.equal(totals, null);
  });

  it('reports nothing for a result without counts', () => {
    assert.equal(usageFromClaudeResult({}).usage, null);
    assert.equal(usageFromClaudeResult(null).usage, null);
    assert.equal(usageFromClaudeResult({ usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {} }).usage, null);
    assert.equal(usageFromClaudeResult({ usage: 'x', modelUsage: { m: null }, total_cost_usd: 'y' }).usage, null);
  });
});

describe('Claude session totals', () => {
  it('are kept per session and survive a restart', () => {
    const options = { workspaceId: `test-ws-${Math.random().toString(36).slice(2)}`, channelName: 'general', token: 'tok', agentName: 'agent' };
    const a = new ClaudeAdapter(options);
    a._saveSessionUsage('s1', { inputTokens: 5, costUsd: 0.1 });
    const b = new ClaudeAdapter(options);
    assert.deepEqual(b._sessionUsage().s1, { inputTokens: 5, costUsd: 0.1 });
    assert.equal(b._sessionUsage().other, undefined);
  });
});

describe('usage of a Codex turn', () => {
  const turn1 = { input_tokens: 13345, cached_input_tokens: 0, cache_write_input_tokens: 13342, output_tokens: 5 };
  const turn2 = { input_tokens: 26707, cached_input_tokens: 13342, cache_write_input_tokens: 13359, output_tokens: 10 };

  it('takes a new thread\'s totals as the first reply', () => {
    assert.deepEqual(usageFromCodexTotals(codexTotals(turn1), null), {
      input_tokens: 3, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 13342, total_tokens: 13350,
    });
  });

  it('takes the growth since the turn before for a later reply', () => {
    assert.deepEqual(usageFromCodexTotals(codexTotals(turn2), codexTotals(turn1)), {
      input_tokens: 3, output_tokens: 5, cache_read_tokens: 13342, cache_write_tokens: 17, total_tokens: 13367,
    });
  });

  it('gives no number when the totals went down', () => {
    assert.equal(usageFromCodexTotals(codexTotals(turn1), codexTotals(turn2)), null);
  });

  function adapter() {
    const a = new CodexAdapter({
      workspaceId: `test-ws-${Math.random().toString(36).slice(2)}`,
      channelName: 'general', token: 'tok', agentName: 'agent',
    });
    a._log = () => {};
    return a;
  }

  it('remembers a thread\'s totals between turns', () => {
    const a = adapter();
    a._channelThreads.general = 't1';
    assert.equal(a._replyUsage(turn1, null, 't1').total_tokens, 13350);
    assert.equal(a._replyUsage(turn2, 't1', 't1').total_tokens, 13367);
  });

  it('gives no number for a resumed thread it has no totals for', () => {
    const a = adapter();
    a._channelThreads.general = 't1';
    assert.equal(a._replyUsage(turn2, 't1', 't1'), null);
    // The totals are on record now, so the next turn is counted.
    const turn3 = { ...turn2, input_tokens: 40000, cached_input_tokens: 26000, output_tokens: 18 };
    assert.equal(a._replyUsage(turn3, 't1', 't1').output_tokens, 8);
  });

  it('counts a turn that ended in another thread than the one resumed as new', () => {
    const a = adapter();
    a._channelThreads.general = 't2';
    a._threadUsage.t1 = codexTotals(turn2);
    assert.equal(a._replyUsage(turn1, 't1', 't2').total_tokens, 13350);
    assert.equal(a._threadUsage.t1, undefined, 'totals of a thread no channel uses are dropped');
  });

  it('gives no number, and does not throw, when counting fails', () => {
    const a = adapter();
    a._countReplyUsage = () => { throw new Error('boom'); };
    assert.equal(a._replyUsage(turn1, null, 't1'), null);
  });

  it('counts a guest turn, which never resumes', () => {
    assert.equal(adapter()._replyUsage(turn1, null, null).total_tokens, 13350);
  });
});

describe('usage on the reply', () => {
  async function metadataFor(options) {
    const a = new BaseAdapter({
      workspaceId: `test-ws-${Math.random().toString(36).slice(2)}`,
      channelName: 'general', token: 'tok', agentName: 'agent',
    });
    a._log = () => {};
    let entry = null;
    a._responseOutbox = { enqueue: async (e) => { entry = e; } };
    await a.sendResponse('general', 'done', options);
    return entry.metadata;
  }

  it('travels in the reply metadata', async () => {
    const usage = buildUsage({ input: 10, output: 5 });
    assert.deepEqual((await metadataFor({ usage })).usage, usage);
  });

  it('is left out when the agent reported none', async () => {
    assert.equal('usage' in await metadataFor({}), false);
    assert.equal('usage' in await metadataFor({ usage: null }), false);
  });
});
