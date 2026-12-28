'use strict';

/**
 * A stored Antigravity conversation that is dead must not be resumed forever.
 * The only place that dropped one was the retry for a failure agy gives no
 * name to; a dead conversation whose error reads as a timeout or a dropped
 * connection, or whose resume hangs until the idle watchdog, was kept and
 * resumed again on every later message. Two resumed runs in a row that fail
 * before any output now drop it, so the next message starts a fresh one.
 *
 * No real `agy` binary or workspace. child_process.spawn is swapped before the
 * adapter loads (the ../wsl bridge binds it at require time), as in
 * gemini.test.js.
 */

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const os = require('node:os');
const cp = require('node:child_process');

const realSpawn = cp.spawn;
let spawns = [];
let script = []; // one step per expected spawn: { events, stderr, code, hang }

cp.spawn = (cmd, args, opts) => {
  const step = script.shift() || { events: [], code: 0 };
  const proc = new EventEmitter();
  proc.pid = 999999;
  proc.exitCode = null;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.finish = (code, signal = null) => {
    proc.exitCode = code;
    proc.emit('exit', code, signal);
  };
  spawns.push({ cmd, args, opts, proc });
  setImmediate(() => {
    for (const ev of step.events || []) {
      proc.stdout.emit('data', Buffer.from(JSON.stringify(ev) + '\n', 'utf-8'));
    }
    if (step.stderr) proc.stderr.emit('data', Buffer.from(step.stderr, 'utf-8'));
    if (!step.hang) proc.finish(step.code ?? 0);
  });
  return proc;
};

const AntigravityAdapter = require('../src/adapters/antigravity');
const { agyCountsAsDeadResume } = require('../src/adapters/antigravity-stream');

after(() => { cp.spawn = realSpawn; });

beforeEach(() => {
  spawns = [];
  script = [];
});

const CHANNEL = 'chan-1';
const MSG = { content: 'hi', sessionId: CHANNEL, senderName: 'you' };

function makeAdapter({ conversation = 'C-old', toolActivity } = {}) {
  const a = new AntigravityAdapter({
    workspaceId: `ws-agy-stuck-test-${process.pid}`,
    channelName: 'general',
    token: 'tok',
    agentName: 'agy-bot',
    endpoint: 'https://example.invalid',
    agentEnv: {},
    workingDir: os.tmpdir(),
    toolActivity,
  });
  a._findAgyBinary = () => '/nonexistent/agy';
  a._ensureAgyAuth = () => {};
  a._saveSessions = () => {};
  a.logs = [];
  a._log = (line) => { a.logs.push(line); };
  // Never kill a real pid from a test: finish the fake process instead.
  a._stopProcess = async (proc) => { if (!proc.ended) { proc.ended = true; proc.finish(null, 'SIGTERM'); } };
  a._channelConversations = conversation ? { [CHANNEL]: conversation } : {};
  a.posted = { response: [], error: [] };
  a.client = { getSession: async () => ({}), updateSession: async () => {}, sendMessage: async () => {} };
  a.cleanupTodos = async () => {};
  a.sendResponse = async (_c, text) => { a.posted.response.push(text); };
  a.sendError = async (_c, text) => { a.posted.error.push(text); };
  a.sendStatus = async () => {};
  a.sendThinking = async () => {};
  return a;
}

const resumedWith = (spawned) => {
  const at = spawned.args.indexOf('--conversation');
  return at === -1 ? null : spawned.args[at + 1];
};
const droppedLines = (a) => a.logs.filter((l) => /dropping it so the next message starts a fresh one/.test(l));

const TIMEOUT = { code: 1, stderr: 'conversation C-old not found: request timed out\n' };
const NETWORK = { code: 1, stderr: 'failed to load conversation: Get "https://x/v1internal:loadConversation": unexpected EOF\n' };
const REPLY = {
  events: [
    { event: 'init', conversation_id: 'C-old' },
    { event: 'result', result: { status: 'SUCCESS', response: 'Hello there' } },
  ],
};

describe('Antigravity: a dead conversation is not resumed forever', () => {
  it('drops the conversation after two timeouts in a row before any output; the next run is cold', async () => {
    const a = makeAdapter();
    script = [TIMEOUT, TIMEOUT, { events: [{ event: 'init', conversation_id: 'C-new' }, REPLY.events[1]] }];

    await a._handleMessage(MSG);
    assert.equal(a._channelConversations[CHANNEL], 'C-old', 'one failure keeps the conversation');
    assert.equal(droppedLines(a).length, 0);

    await a._handleMessage(MSG);
    assert.equal(a._channelConversations[CHANNEL], undefined);
    assert.equal(droppedLines(a).length, 1, 'says why, once');
    // Neither failure replayed its prompt: one run per message.
    assert.equal(spawns.length, 2);
    assert.deepEqual(spawns.map(resumedWith), ['C-old', 'C-old']);
    assert.equal(a.posted.error.length, 2);

    await a._handleMessage(MSG);
    assert.equal(spawns.length, 3);
    assert.equal(resumedWith(spawns[2]), null, 'starts a fresh conversation');
    assert.deepEqual(a.posted.response, ['Hello there']);
    assert.equal(a._channelConversations[CHANNEL], 'C-new');
  });

  it('counts a network-classified failure the same way', async () => {
    const a = makeAdapter();
    script = [NETWORK, TIMEOUT];
    await a._handleMessage(MSG);
    await a._handleMessage(MSG);
    assert.equal(a._channelConversations[CHANNEL], undefined);
  });

  it('a resumed run that answers resets the count and keeps the conversation', async () => {
    const a = makeAdapter();
    script = [TIMEOUT, REPLY, TIMEOUT];
    await a._handleMessage(MSG);
    await a._handleMessage(MSG);
    await a._handleMessage(MSG);
    assert.deepEqual(spawns.map(resumedWith), ['C-old', 'C-old', 'C-old']);
    assert.deepEqual(a.posted.response, ['Hello there']);
    assert.equal(a._channelConversations[CHANNEL], 'C-old');
    assert.equal(droppedLines(a).length, 0);
  });

  it('a failure after output began neither counts nor leaves an earlier count standing', async () => {
    const a = makeAdapter();
    const afterTool = {
      code: 1,
      stderr: TIMEOUT.stderr,
      events: [
        { event: 'init', conversation_id: 'C-old' },
        { event: 'step_update', step_update: { step_type: 'tool', step_index: 1, state: 'DONE', tool_info: { name: 'run', parameters: { command: 'ls' } } } },
      ],
    };
    script = [TIMEOUT, afterTool, TIMEOUT];
    for (let i = 0; i < 3; i++) await a._handleMessage(MSG);
    assert.equal(a._channelConversations[CHANNEL], 'C-old');
  });

  it('drops the conversation after two idle kills in a row', async (t) => {
    const a = makeAdapter();
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    script = [{ hang: true }, { hang: true }];

    for (const expected of ['C-old', undefined]) {
      const handled = a._handleMessage(MSG);
      while (!a._channelProcesses[CHANNEL]) await new Promise((r) => setImmediate(r));
      // 5 minutes of silence, in the watchdog's 15-second ticks.
      for (let tick = 0; tick < 20; tick++) {
        t.mock.timers.tick(15000);
        await new Promise((r) => setImmediate(r));
      }
      await handled;
      assert.equal(a._channelConversations[CHANNEL], expected);
    }
    assert.equal(spawns.length, 2);
    assert.ok(a.posted.error.every((m) => /was stopped after 300s with no output/.test(m)));
    assert.equal(droppedLines(a).length, 1);
  });

  it('a run the user stopped does not count', async () => {
    const a = makeAdapter();
    for (let i = 0; i < 3; i++) {
      script = [{ hang: true }];
      const handled = a._handleMessage(MSG);
      while (!a._channelProcesses[CHANNEL]) await new Promise((r) => setImmediate(r));
      await a._handleUserStop(CHANNEL);
      await handled;
    }
    assert.equal(spawns.length, 3, 'a stopped run is not replayed either');
    assert.equal(a._channelConversations[CHANNEL], 'C-old');
    assert.equal(droppedLines(a).length, 0);
  });

  it('the exit-3 wait on background tasks and account failures do not count', async () => {
    const a = makeAdapter();
    script = [
      { code: 3, stderr: 'root agent idle; waiting for 2 background task(s) to finish\n' },
      { code: 3, stderr: 'root agent idle; waiting for 2 background task(s) to finish\n' },
      { code: 1, stderr: 'Individual quota reached. Resets in 3h.\n' },
      { code: 1, stderr: 'Individual quota reached. Resets in 3h.\n' },
    ];
    for (let i = 0; i < 4; i++) await a._handleMessage(MSG);
    assert.equal(a._channelConversations[CHANNEL], 'C-old');
  });

  it('keeps one count per channel', async () => {
    const a = makeAdapter();
    a._channelConversations['chan-2'] = 'C-two';
    script = [TIMEOUT, TIMEOUT];
    await a._handleMessage(MSG);
    await a._handleMessage({ ...MSG, sessionId: 'chan-2' });
    assert.equal(a._channelConversations[CHANNEL], 'C-old');
    assert.equal(a._channelConversations['chan-2'], 'C-two');
  });
});

describe('agyCountsAsDeadResume', () => {
  const base = { failed: true, resumed: true, producedOutput: false, stopped: false, idleKilled: false, code: 1, stderr: TIMEOUT.stderr };

  it('counts a resumed run that failed before any output, whatever the failure is called', () => {
    assert.equal(agyCountsAsDeadResume(base), true);
    assert.equal(agyCountsAsDeadResume({ ...base, stderr: NETWORK.stderr }), true);
    assert.equal(agyCountsAsDeadResume({ ...base, stderr: 'error: interrupted', idleKilled: true }), true);
    assert.equal(agyCountsAsDeadResume({ ...base, stderr: 'boom' }), true);
  });

  it('does not count a cold run, a success, output, a user stop or the background-task wait', () => {
    assert.equal(agyCountsAsDeadResume({ ...base, resumed: false }), false);
    assert.equal(agyCountsAsDeadResume({ ...base, failed: false }), false);
    assert.equal(agyCountsAsDeadResume({ ...base, producedOutput: true }), false);
    assert.equal(agyCountsAsDeadResume({ ...base, stopped: true }), false);
    assert.equal(agyCountsAsDeadResume({ ...base, code: 3, stderr: 'root agent idle; waiting for 1 background task to finish' }), false);
  });

  it('does not count a failure of the account or the setup', () => {
    assert.equal(agyCountsAsDeadResume({ ...base, stderr: 'Individual quota reached. Resets in 3h.' }), false);
    assert.equal(agyCountsAsDeadResume({ ...base, stderr: 'request failed: UNAUTHENTICATED' }), false);
  });
});

describe('Antigravity: tool commands posted to the channel', () => {
  it('mask the workspace token', async () => {
    const a = makeAdapter({ conversation: null, toolActivity: 'full' });
    a.token = 'wsTokenValue1234567890';
    const status = [];
    a.sendStatus = async (_c, text) => { status.push(text); };
    const CommandLine = `curl -H "X-Workspace-Token: ${a.token}" https://x`;
    script = [{ events: [
      REPLY.events[0],
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine } } } },
      REPLY.events[1],
    ] }];
    await a._handleMessage(MSG);
    const posted = status.find((t) => t.includes('curl'));
    assert.ok(posted && !posted.includes(a.token), JSON.stringify(status));
  });

  it('holds the command line back by default (tool-activity privacy)', async () => {
    const a = makeAdapter({ conversation: null });
    a.token = 'wsTokenValue1234567890';
    const status = [];
    a.sendStatus = async (_c, text) => { status.push(text); };
    const CommandLine = `curl -H "X-Workspace-Token: ${a.token}" https://x`;
    script = [{ events: [
      REPLY.events[0],
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine } } } },
      REPLY.events[1],
    ] }];
    await a._handleMessage(MSG);
    assert.deepEqual(status.filter((t) => t.includes('curl')), []);
    assert.ok(status.includes('run_command'), JSON.stringify(status));
  });
});
