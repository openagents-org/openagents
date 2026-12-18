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

describe('usage of a Claude turn', () => {
  const first = {
    usage: { input_tokens: 2, output_tokens: 3, cache_creation_input_tokens: 19268, cache_read_input_tokens: 0 },
    total_cost_usd: 0.0964,
  };
  const second = {
    usage: { input_tokens: 2, output_tokens: 3, cache_creation_input_tokens: 1827, cache_read_input_tokens: 19268 },
    total_cost_usd: 0.2020,
  };

  it('adds the four counts up', () => {
    assert.deepEqual(usageFromClaudeResult(first), {
      input_tokens: 2, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 19268,
      total_tokens: 19273, cost_usd: 0.0964,
    });
  });

  it('books only the growth in cost to a later turn', () => {
    const usage = usageFromClaudeResult(second, first.total_cost_usd);
    assert.equal(usage.cost_usd, 0.1056);
    assert.equal(usage.total_tokens, 21100);
  });

  it('leaves the cost out when the running cost went backwards', () => {
    assert.equal(usageFromClaudeResult(first, 5).cost_usd, undefined);
  });

  it('reports nothing for a result without counts', () => {
    assert.equal(usageFromClaudeResult({}), null);
    assert.equal(usageFromClaudeResult({ usage: { input_tokens: 0, output_tokens: 0 } }), null);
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
