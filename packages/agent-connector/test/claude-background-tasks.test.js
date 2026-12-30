'use strict';
/**
 * Background work and session restarts in the Claude adapter.
 *
 * Regression for a thread where, right after the agent answered, a
 * decision-log edit restarted its process (killing a background sub-agent),
 * the resumed session's leftover empty result was posted as "the agent hit an
 * error", and the plan nudge made it re-launch the work.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/temp-home').useTempHome(); // keep session records out of the real ~/.openagents
const { EventEmitter } = require('node:events');

// claude.js destructures `spawn` from ../wsl at load time, so install a
// swappable spawn before requiring it; tests point it at a fake CLI.
const wsl = require('../src/wsl');
let spawnImpl = null;
const realWslSpawn = wsl.spawn;
wsl.spawn = (...args) => (spawnImpl ? spawnImpl(...args) : realWslSpawn(...args));

const ClaudeAdapter = require('../src/adapters/claude');

function mkAdapter() {
  const adapter = new ClaudeAdapter({
    workspaceId: `test-ws-${Math.random().toString(36).slice(2)}`,
    channelName: 'general',
    token: 'tok',
    agentName: 'claude',
  });
  adapter._saveSessions = () => {};
  adapter.responses = [];
  adapter.errors = [];
  adapter.statuses = [];
  adapter.sendStatus = async (ch, t) => { adapter.statuses.push(t); };
  adapter.sendResponse = async (ch, t) => { adapter.responses.push(t); };
  adapter.sendError = async (ch, t) => { adapter.errors.push(t); };
  adapter.sendThinking = async () => {};
  adapter.sendTodos = async () => {};
  adapter.getBrowserEnabled = async () => false;
  adapter._resetIdleTimer = () => {};
  adapter._titledSessions.add('general');
  adapter._fetchGlossary = async () => ({ available: false });
  return adapter;
}

/** A fake CLI process whose stdout we drive line by line. */
function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { written: [], write(s) { this.written.push(s); } };
  proc.kill = () => {};
  proc.pid = 4242;
  proc.emitLine = (obj) => proc.stdout.emit('data', Buffer.from(JSON.stringify(obj) + '\n'));
  return proc;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (pp) => { await tick(); await pp.pendingLines; await tick(); };

describe('plan nudge vs background work', () => {
  it('holds the nudge while background tasks run', async () => {
    const adapter = mkAdapter();
    adapter.getRemainingTodos = async () => [{ content: 'merge and deploy', status: 'in_progress' }];
    adapter._persistentProcs.general = { alive: true, backgroundTasks: 1 };

    await adapter._queueTodoNudge('general', { content: 'do the work' });

    assert.equal((adapter._channelQueues.general || []).length, 0);
  });

  it('nudges as before when nothing runs in the background', async () => {
    const adapter = mkAdapter();
    adapter.getRemainingTodos = async () => [{ content: 'merge and deploy', status: 'in_progress' }];
    adapter._persistentProcs.general = { alive: true, backgroundTasks: 0 };

    await adapter._queueTodoNudge('general', { content: 'do the work' });

    assert.equal(adapter._channelQueues.general.length, 1);
    assert.equal(adapter._channelQueues.general[0]._todoNudge, true);
  });

  it('never queues two nudges for the same channel', async () => {
    const adapter = mkAdapter();
    adapter.getRemainingTodos = async () => [{ content: 'x', status: 'in_progress' }];

    await adapter._queueTodoNudge('general', { content: 'a' });
    await adapter._queueTodoNudge('general', { content: 'b' });

    assert.equal(adapter._channelQueues.general.length, 1);
  });

  it('resumes the plan as its own turn once background work finishes on an idle channel', async () => {
    const adapter = mkAdapter();
    adapter.getRemainingTodos = async () => [{ content: 'merge and deploy', status: 'in_progress' }];
    adapter._persistentProcs.general = { alive: true, backgroundTasks: 0 };
    const started = [];
    adapter._channelWorker = (ch, msg) => { started.push([ch, msg]); };

    await adapter._resumePlanAfterBackground('general');

    assert.equal(started.length, 1);
    assert.equal(started[0][1]._todoNudge, true);
    assert.match(started[0][1].content, /merge and deploy/);
  });

  it('queues the resumed plan behind a busy channel instead of starting a second worker', async () => {
    const adapter = mkAdapter();
    adapter.getRemainingTodos = async () => [{ content: 'merge', status: 'in_progress' }];
    adapter._channelBusy.add('general');
    let workers = 0;
    adapter._channelWorker = () => { workers++; };

    await adapter._resumePlanAfterBackground('general');

    assert.equal(workers, 0);
    assert.equal(adapter._channelQueues.general.length, 1);
  });
});

describe('stream handling (fake CLI)', () => {
  function attach(adapter, forkSourceId) {
    const proc = fakeProc();
    spawnImpl = () => proc;
    try {
      const pp = adapter._spawnPersistentProc('general', ['claude'], process.env, forkSourceId);
      return { pp, proc };
    } finally {
      spawnImpl = null;
    }
  }

  it('only reports a rate limit when the CLI rejects a request', async () => {
    const adapter = mkAdapter();
    const { pp, proc } = attach(adapter);
    const logs = [];
    adapter._log = (message) => logs.push(message);

    for (const status of ['allowed', 'allowed_warning']) {
      proc.emitLine({ type: 'rate_limit_event', rate_limit_info: { status } });
    }
    proc.emitLine({ type: 'rate_limit_event' });
    await settle(pp);
    assert.equal(logs.some((line) => line.startsWith('Rate limited')), false);

    proc.emitLine({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } });
    await settle(pp);
    assert.equal(logs.filter((line) => line.startsWith('Rate limited')).length, 1);
  });

  it('keeps the fork source personal and guest results out of the owner session on normal and stopped turns', async (t) => {
    const fs = require('fs'), path = require('path'), os = require('os');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-fork-ids-'));
    const saved = process.env.OPENAGENTS_HOME;
    process.env.OPENAGENTS_HOME = home;
    t.after(() => {
      if (saved === undefined) delete process.env.OPENAGENTS_HOME; else process.env.OPENAGENTS_HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    });
    const adapter = mkAdapter();
    const { pp, proc } = attach(adapter, 'personal-id');
    const ids = path.join(home, 'sessions', 'workspace-claude.ids');
    for (const stopped of [false, true]) {
      pp.userStopped = stopped;
      pp.messageResolve = () => {};
      proc.emitLine({ type: 'system', subtype: 'init', session_id: 'personal-id' });
      proc.emitLine({ type: 'result', session_id: 'personal-id' });
      await settle(pp);
      assert.equal(adapter._channelSessions.general, undefined);
      assert.equal(fs.existsSync(ids), false);
    }
    proc.emitLine({ type: 'system', subtype: 'init', session_id: 'fork-id' });
    proc.emitLine({ type: 'result', session_id: 'fork-id' });
    await settle(pp);
    assert.equal(adapter._channelSessions.general, 'fork-id');
    assert.equal(fs.readFileSync(ids, 'utf8').trim(), 'fork-id');

    // A guest process can finish after the channel has returned to its owner.
    const guest = attach(adapter);
    guest.pp.spawnMode = 'guest';
    for (const [sessionId, stopped] of [['guest-id', false], ['stopped-guest-id', true]]) {
      guest.pp.userStopped = stopped;
      guest.pp.messageResolve = () => {};
      guest.proc.emitLine({ type: 'result', session_id: sessionId });
      await settle(guest.pp);
      assert.equal(adapter._channelSessions.general, 'fork-id');
    }
    assert.deepEqual(fs.readFileSync(ids, 'utf8').trim().split('\n'), ['fork-id', 'guest-id', 'stopped-guest-id']);
  });

  it('posts a matching final answer once, including across stdout chunks', async () => {
    const adapter = mkAdapter();
    const progress = [];
    adapter.sendThinking = async (_, text) => progress.push(text);
    const { pp, proc } = attach(adapter);
    proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } });
    await tick();
    proc.emitLine({ type: 'result', result: 'Done.' });
    await pp.pendingLines;
    assert.deepEqual(progress, []);
    assert.deepEqual(adapter.responses, ['Done.']);
  });

  it('publishes interim text on timeout and before subsequent tools', async () => {
    const adapter = mkAdapter();
    const progress = [];
    adapter.sendThinking = adapter.sendStatus = async (_, text) => progress.push(text);
    const { pp, proc } = attach(adapter);
    const text = (value) => proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: value }] } });
    text('Starting.');
    await pp.pendingLines;
    assert.deepEqual(progress, ['Starting.']);
    text('Reading.');
    proc.emitLine({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } });
    await pp.pendingLines;
    assert.deepEqual(progress, ['Starting.', 'Reading.', 'Read › README.md']);
  });

  it('keeps the preview when the following result is an error', async () => {
    const adapter = mkAdapter();
    const progress = [];
    adapter.sendThinking = async (_, text) => progress.push(text);
    const { pp, proc } = attach(adapter);
    proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'Partial output.' }] } });
    proc.emitLine({ type: 'result', is_error: true, result: 'Partial output.' });
    await pp.pendingLines;
    assert.deepEqual(progress, ['Partial output.']);
  });

  it('drops a pending preview when the turn is stopped', async () => {
    const adapter = mkAdapter();
    const progress = [];
    adapter.sendThinking = async (_, text) => progress.push(text);
    const { pp, proc } = attach(adapter);
    proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working.' }] } });
    await tick();
    pp.userStopped = true;
    proc.emitLine({ type: 'result', result: 'Cancelled', is_error: true });
    await pp.pendingLines;
    assert.deepEqual(progress, []);
    assert.deepEqual(adapter.responses, []);
  });

  it('attaches the CLI-reported response model and clears it for the next turn', async () => {
    const adapter = mkAdapter();
    const replies = [];
    adapter.sendResponse = async (channel, content, options) => replies.push({ channel, content, options });
    const { pp, proc } = attach(adapter);
    try {
      const turn = adapter._sendToPersistentProc(pp, 'hello');
      proc.emitLine({ type: 'assistant', message: { model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Hello.' }] } });
      proc.emitLine({ type: 'result', session_id: 's1' });
      await turn;
      await adapter._postTurnOutcome(pp, 'general', adapter._composeFinalResponse(pp));
      assert.equal(replies[0].options.model, 'claude-sonnet-4-6');
      const next = adapter._sendToPersistentProc(pp, 'again');
      assert.equal(pp.responseModel, null);
      proc.emitLine({ type: 'result', session_id: 's1' });
      await next;
    } finally {
      adapter._stopWatchdog(pp);
      if (pp.idleTimer) clearTimeout(pp.idleTimer);
    }
  });

  it('tracks background_tasks_changed and holds then resumes the plan', async () => {
    const adapter = mkAdapter();
    const remaining = [{ content: 'merge and deploy', status: 'in_progress' }];
    adapter.getRemainingTodos = async () => remaining;
    const started = [];
    adapter._channelWorker = (ch, msg) => { started.push(msg); };
    const { pp, proc } = attach(adapter);
    assert.equal(pp.proc, proc);

    proc.emitLine({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1' }] });
    await settle(pp);
    assert.equal(pp.backgroundTasks, 1);

    await adapter._queueTodoNudge('general', { content: 'turn' });
    assert.equal((adapter._channelQueues.general || []).length, 0);

    // The task finishes; the CLI runs its own wrap-up turn.
    proc.emitLine({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'Background build finished.' }] } });
    proc.emitLine({ type: 'result', is_error: false, result: 'Background build finished.', session_id: 's1' });
    await settle(pp);

    assert.equal(pp.backgroundTasks, 0);
    assert.deepEqual(adapter.responses, ['Background build finished.']);
    assert.equal(started.length, 1);
    assert.equal(started[0]._todoNudge, true);
    adapter._stopWatchdog(pp);
    if (pp.idleTimer) clearTimeout(pp.idleTimer);
  });

  it('does not replay the completed answer when a background task reports later', async () => {
    const adapter = mkAdapter();
    adapter.getRemainingTodos = async () => [];
    const { pp, proc } = attach(adapter);
    try {
      const turn = adapter._sendToPersistentProc(pp, 'Fix the issue');
      proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'The fix is committed.' }] } });
      proc.emitLine({ type: 'result', session_id: 's1' });
      await turn;
      await adapter._postTurnOutcome(pp, 'general', adapter._composeFinalResponse(pp));
      // No new user message resets the buffer before this background turn.
      proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'The background search timed out.' }] } });
      proc.emitLine({ type: 'result', session_id: 's1' });
      await settle(pp);
      assert.deepEqual(adapter.responses, ['The fix is committed.', 'The background search timed out.']);
      proc.emitLine({ type: 'result', session_id: 's1' });
      await settle(pp);
      assert.equal(adapter.responses.length, 2);
    } finally {
      adapter._stopWatchdog(pp);
      if (pp.idleTimer) clearTimeout(pp.idleTimer);
    }
  });

  it('waits past a leftover after resume that only carries `errors`, and posts the real answer as an answer', async () => {
    const adapter = mkAdapter();
    const kinds = [];
    adapter.sendResponse = async (ch, t, options) => { adapter.responses.push(t); kinds.push(options && options.statusKind); };
    adapter._channelSessions.general = 'sess-1';
    adapter.getRemainingTodos = async () => [];
    const proc = fakeProc();
    adapter._buildClaudeCmd = () => ({ cmd: ['claude'], mcpConfigFile: null });
    spawnImpl = () => proc;
    let pp;
    const realSpawnPP = adapter._spawnPersistentProc.bind(adapter);
    adapter._spawnPersistentProc = (...a) => { pp = realSpawnPP(...a); return pp; };
    try {
      const done = adapter._handleMessage({ content: 'continue', sessionId: 'general' });
      for (let i = 0; i < 50 && !pp; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(pp, 'process spawned');
      proc.emitLine({ type: 'result', is_error: true, subtype: 'error_during_execution', errors: ['Background task was killed'], session_id: 'sess-1' });
      await settle(pp);
      proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'Back on it.' }] } });
      proc.emitLine({ type: 'result', is_error: false, result: 'Back on it.', session_id: 'sess-1' });
      await done;
    } finally {
      spawnImpl = null;
    }

    assert.deepEqual(adapter.errors, []);
    assert.deepEqual(adapter.responses, ['Back on it.']);
    // The leftover's error is not carried into the real turn.
    assert.deepEqual(kinds, ['completed']);
    adapter._stopWatchdog(pp);
    if (pp.idleTimer) clearTimeout(pp.idleTimer);
  });

  it('waits past an empty leftover result after resume instead of posting an error', async () => {
    const adapter = mkAdapter();
    adapter._channelSessions.general = 'sess-1';
    adapter.getRemainingTodos = async () => [];
    const proc = fakeProc();
    adapter._buildClaudeCmd = () => ({ cmd: ['claude'], mcpConfigFile: null });
    spawnImpl = () => proc;
    let pp;
    const realSpawnPP = adapter._spawnPersistentProc.bind(adapter);
    adapter._spawnPersistentProc = (...a) => { pp = realSpawnPP(...a); return pp; };
    try {
      const done = adapter._handleMessage({ content: 'continue', sessionId: 'general' });
      for (let i = 0; i < 50 && !pp; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(pp, 'process spawned');
      assert.equal(pp.proc, proc);
      // Leftover from before the restart: a result with no text, no error.
      proc.emitLine({ type: 'result', is_error: true, result: '', session_id: 'sess-1' });
      await settle(pp);
      // Then the real turn.
      proc.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'Resumed the frontend agent.' }] } });
      proc.emitLine({ type: 'result', is_error: false, result: 'Resumed the frontend agent.', session_id: 'sess-1' });
      await done;
    } finally {
      spawnImpl = null;
    }

    assert.deepEqual(adapter.errors, []);
    assert.deepEqual(adapter.responses, ['Resumed the frontend agent.']);
    // The session survives, so the next restart still resumes the conversation.
    assert.equal(adapter._channelSessions.general, 'sess-1');
    adapter._stopWatchdog(pp);
    if (pp.idleTimer) clearTimeout(pp.idleTimer);
  });
});
