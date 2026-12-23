'use strict';

/**
 * Workspace-picked reasoning effort: reported per model by the CLI, synced
 * like the workspace model, and handed to the CLI as its own native setting.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const ClaudeAdapter = require('../src/adapters/claude');
const CodexAdapter = require('../src/adapters/codex');
const { parseCodexModels, parseClaudeModels } = require('../src/cli-models');

describe('effort levels reported by the CLIs', () => {
  it('keeps the levels Codex lists for each model', () => {
    const models = parseCodexModels(JSON.stringify({ models: [
      { slug: 'a', display_name: 'A', visibility: 'list', priority: 1,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }] },
      { slug: 'b', display_name: 'B', visibility: 'list', priority: 2 },
    ] }));
    assert.deepEqual(models, [
      { id: 'a', label: 'A', efforts: ['low', 'ultra'] },
      { id: 'b', label: 'B' },
    ]);
  });

  it('keeps the levels Claude Code lists, and marks its default model', () => {
    const reply = { type: 'control_response', response: { subtype: 'success', response: { models: [
      { value: 'default', resolvedModel: 'opus-x', supportsEffort: true, supportedEffortLevels: ['low'] },
      { value: 'opus', resolvedModel: 'opus-x', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low', 'xhigh'] },
      { value: 'haiku', resolvedModel: 'haiku-x', displayName: 'Haiku' },
    ] } } };
    assert.deepEqual(parseClaudeModels(JSON.stringify(reply)), [
      { id: 'opus', label: 'Opus', efforts: ['low', 'xhigh'], cliDefault: true },
      { id: 'haiku', label: 'Haiku' },
    ]);
  });

  it('drops levels that are not safe to put on a command line', () => {
    const [model] = parseCodexModels(JSON.stringify({ models: [{
      slug: 'a', visibility: 'list',
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'x; rm -rf /' }, { effort: 7 }, null],
    }] }));
    assert.deepEqual(model.efforts, ['high']);
  });
});

function claude() {
  const a = new ClaudeAdapter({
    workspaceId: `test-ws-${Math.random().toString(36).slice(2)}`,
    channelName: 'general', token: 'tok', agentName: 'claude',
    agentEnv: { PATH: process.env.PATH, CLAUDE_CODE_EFFORT_LEVEL: 'low' },
  });
  a._saveSessions = () => {};
  a._log = () => {};
  a.sendStatus = async () => {};
  a.sendResponse = async () => {};
  a.sendError = async () => {};
  a.sendThinking = async () => {};
  a.getRemainingTodos = async () => [];
  a.getBrowserEnabled = async () => false;
  a._resetIdleTimer = () => {};
  a._titledSessions.add('general');
  a._fetchGlossary = async () => ({ available: true, state: 'absent', entryId: null, content: null, error: false });
  a._findClaudeBinary = () => process.execPath;
  return a;
}

/** Run one message up to the spawn and return what would have been spawned. */
async function spawnFor(a) {
  let spawned = null;
  a._spawnPersistentProc = (channel, cmd, env) => {
    spawned = { cmd, env };
    return { alive: true, userStopped: true };
  };
  a._sendToPersistentProc = async () => ({ resultEvent: {} });
  a._finishUserStop = async () => {};
  a._buildChannelRecap = async () => '';
  a._prepareSession = async () => {};
  await a._handleMessage({ content: 'hi', sessionId: 'general', senderType: 'human' });
  return spawned;
}

const effortArg = (cmd) => (cmd.includes('--effort') ? cmd[cmd.indexOf('--effort') + 1] : null);

describe('Claude Code adapter', () => {
  it('passes no effort by default', async () => {
    const { cmd } = await spawnFor(claude());
    assert.equal(effortArg(cmd), null);
  });

  // Claude Code puts CLAUDE_CODE_EFFORT_LEVEL above --effort.
  it('passes --effort, without the env var that would override it', async () => {
    const a = claude();
    await a._onControlAction('model.set', { model: 'opus', reasoning_effort: 'xhigh' });
    const { cmd, env } = await spawnFor(a);
    assert.equal(effortArg(cmd), 'xhigh');
    assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  });

  it('keeps the resume id when spawning with a new effort', () => {
    const a = claude();
    a._channelSessions.general = 'session-1';
    a.workspaceEffort = 'high';
    const { cmd } = a._buildClaudeCmd('hi', 'general');
    assert.equal(effortArg(cmd), 'high');
    assert.equal(cmd[cmd.indexOf('--resume') + 1], 'session-1');
  });

  for (const [name, spawned, selected, restarts] of [
    ['raising the effort', 'low', 'high', true],
    ['going back to Default', 'high', null, true],
    ['leaving Default', null, 'low', true],
    ['no change', 'high', 'high', false],
  ]) {
    it(`${name} ${restarts ? 'respawns' : 'reuses'} the running process`, async () => {
      const a = claude();
      a.workspaceEffort = selected;
      a._persistentProcs.general = {
        alive: true, spawnMode: a._effectiveMode('general'), spawnModel: null, spawnEffort: spawned,
      };
      let killed = false;
      a._killPersistentProc = async () => { killed = true; delete a._persistentProcs.general; };
      a._composeFinalResponse = () => 'ok';
      a._postTurnOutcome = async () => ({});
      a._queueTodoNudge = async () => {};
      a._spawnPersistentProc = () => ({ alive: true, userStopped: true });
      a._sendToPersistentProc = async () => ({ resultEvent: {} });
      a._finishUserStop = async () => {};
      a._buildChannelRecap = async () => '';
      a._prepareSession = async () => {};
      await a._handleMessage({ content: 'hi', sessionId: 'general', senderType: 'human' });
      assert.equal(killed, restarts);
    });
  }

  it('ignores a value that is not an effort level', async () => {
    const a = claude();
    await a._onControlAction('model.set', { model: null, reasoning_effort: '--dangerous flag' });
    assert.equal(a.workspaceEffort, null);
  });
});

describe('Codex adapter', () => {
  function codex(extra = {}) {
    const calls = [];
    const a = Object.assign(Object.create(CodexAdapter.prototype), {
      agentEnv: {}, workspaceModel: null, workspaceEffort: null,
      _directModel: '', _directApiKey: '', _directBaseUrl: '',
      _codexBin: 'codex', _channelThreads: {}, workingDir: '',
      _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context',
      _log: () => {},
      _adoptImportedThread: () => {},
      _spawnCodex: async (cmd) => { calls.push(cmd); return { responseText: 'ok', exitCode: 0 }; },
      sendResponse: async () => {},
    }, extra);
    const run = async () => { await a._handleViaSubprocess('hello', 'general'); return calls.at(-1); };
    return { a, run };
  }
  const efforts = (cmd) => cmd.filter((arg) => arg.startsWith('model_reasoning_effort='));

  it('passes nothing by default', async () => {
    assert.deepEqual(efforts(await codex().run()), []);
  });

  it('applies a selection on the next exec, resuming the same thread', async () => {
    const { a, run } = codex({ _channelThreads: { general: 'thread-1' } });
    await a._onControlAction('model.set', { model: null, reasoning_effort: 'high' });
    let cmd = await run();
    assert.deepEqual(efforts(cmd), ['model_reasoning_effort="high"']);
    assert.deepEqual(cmd.slice(-2), ['resume', 'thread-1']);
    await a._onControlAction('model.set', { model: null, reasoning_effort: null });
    cmd = await run();
    assert.deepEqual(efforts(cmd), []);
    assert.deepEqual(cmd.slice(-2), ['resume', 'thread-1']);
  });

  it('wins over the effort configured for a custom provider', async () => {
    const provider = { baseUrl: 'https://relay.example/v1', reasoningEffort: 'low' };
    const { a, run } = codex({ _customProvider: provider });
    assert.deepEqual(efforts(await run()), ['model_reasoning_effort="low"']);
    a.workspaceEffort = 'xhigh';
    assert.deepEqual(efforts(await run()), ['model_reasoning_effort="xhigh"']);
  });
});
