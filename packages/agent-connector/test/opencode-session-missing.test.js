'use strict';

/**
 * A channel bound to a session OpenCode no longer has: `--session` fails with
 * "Session not found" on every message, which read as "OpenCode failed for an
 * undetermined reason" (daily errors dashboard, 2026-12-09). The binding is
 * dropped and the turn runs once more in a new session.
 *
 * And a full disk: the run's own error, or a write this adapter makes, is
 * reported as one instead of an undetermined reason.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const OpenCodeAdapter = require('../src/adapters/opencode');
const MiMoCodeAdapter = require('../src/adapters/mimo-code');
const CodeArtsAdapter = require('../src/adapters/codearts');
const { DISK_FULL_GUIDANCE } = require('../src/adapters/run-failure');

function makeAdapter() {
  const adapter = new OpenCodeAdapter({ workspaceId: 'ws', channelName: 'thread', token: 'token', agentName: 'opencode-test' });
  adapter._log = () => {};
  adapter._findOpencodeV2Cli = () => null;
  adapter._autoTitleChannel = async () => {};
  adapter._saveSessions = () => {};
  adapter.posted = { response: [], status: [], errors: [] };
  adapter.sendStatus = async (_c, text) => { adapter.posted.status.push(text); };
  adapter.sendResponse = async (_c, text) => { adapter.posted.response.push(text); };
  adapter._sendClassifiedError = async (_c, category, detail) => { adapter.posted.errors.push({ category, detail }); };
  return adapter;
}

/** What `_failure` builds for a run that failed with `stderr`. */
function failureFrom(adapter, stderr) {
  const cls = OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr });
  return adapter._failure(cls.category, cls.diagnostic, cls.detail, cls.explained);
}

describe('OpenCode — a session it no longer has', () => {
  it('classifies the resume failure as session_missing', () => {
    const cls = OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr: 'Error: Session not found' });
    assert.equal(cls.category, 'session_missing');
  });

  it('is not a refused resume once the turn had started', () => {
    // A tool or sub-task printing the same line mid-turn: rerunning would repeat its tool calls.
    const stdout = '{"type":"step_start","sessionID":"ses_1"}\n{"type":"tool_use","part":{"tool":"bash"}}';
    assert.notEqual(OpenCodeAdapter._classifyFailure({ code: 1, stdout, stderr: 'Error: Session not found' }).category, 'session_missing');
    const onlyError = '{"type":"error","error":{"name":"NotFoundError","message":"Session not found"}}';
    assert.equal(OpenCodeAdapter._classifyFailure({ code: 1, stdout: onlyError, stderr: '' }).category, 'session_missing');
  });

  it('leaves a remote MCP server\'s expired session to its own category', () => {
    // Rerunning that turn in a new session would repeat the tool calls it made.
    const stderr = 'Streamable HTTP error: Error POSTing to endpoint (HTTP 404): Session not found';
    assert.notEqual(OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr }).category, 'session_missing');
  });

  it('a retry that then meets a converted shared database still moves to its own', async () => {
    const adapter = makeAdapter();
    adapter._channelSessions.thread = 'ses_gone';
    let moved = 0;
    adapter._moveToOwnDatabase = () => { moved++; return true; };
    const failures = ['Error: Session not found', 'Error: Database is not empty and has no session table'];
    adapter._runOpencode = async () => {
      if (failures.length) throw failureFrom(adapter, failures.shift());
      return 'ok';
    };

    await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });

    assert.equal(moved, 1);
    assert.deepEqual(adapter.posted.response, ['ok']);
    assert.deepEqual(adapter.posted.errors, []);
  });

  it('runs a MiMo Code turn at most twice', async () => {
    // MiMo retries a missing session itself; the outer retry must not add a third run.
    const adapter = new MiMoCodeAdapter({ workspaceId: 'ws', channelName: 'thread', token: 'token', agentName: 'mimo-test' });
    adapter._log = () => {};
    adapter._findOpencodeV2Cli = () => null;
    adapter._autoTitleChannel = async () => {};
    adapter._saveSessions = () => {};
    adapter.sendStatus = async () => {};
    adapter.sendResponse = async () => {};
    const errors = [];
    adapter._sendClassifiedError = async (_c, category) => { errors.push(category); };
    adapter.getBrowserEnabled = async () => false;
    adapter._ensureFallbackModel = async () => {};
    adapter._writeInstructions = () => {};
    adapter._channelSessions.thread = 'ses_gone';
    let runs = 0;
    OpenCodeAdapter.prototype._runOpencodeOriginal = OpenCodeAdapter.prototype._runOpencode;
    OpenCodeAdapter.prototype._runOpencode = async function (_content, channel) {
      runs++;
      // A run saves the session it starts as soon as the CLI names it.
      this._channelSessions[channel] = `ses_new_${runs}`;
      const cls = MiMoCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr: 'Error: Session not found' });
      throw this._failure(cls.category, cls.diagnostic, cls.detail, cls.explained);
    };
    try {
      await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });
    } finally {
      OpenCodeAdapter.prototype._runOpencode = OpenCodeAdapter.prototype._runOpencodeOriginal;
      delete OpenCodeAdapter.prototype._runOpencodeOriginal;
    }

    assert.equal(runs, 2);
    assert.deepEqual(errors, ['session_missing']);
  });

  it('drops the binding and runs the turn once more in a new session', async () => {
    const adapter = makeAdapter();
    adapter._channelSessions.thread = 'ses_gone';
    const sessions = [];
    adapter._runOpencode = async (_content, channel) => {
      sessions.push(adapter._channelSessions[channel]);
      if (sessions.length === 1) throw failureFrom(adapter, 'Error: Session not found');
      return 'hello again';
    };

    await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });

    assert.deepEqual(sessions, ['ses_gone', undefined]);
    assert.deepEqual(adapter.posted.response, ['hello again']);
    assert.match(adapter.posted.status.join('\n'), /Earlier context in this thread is not carried over/);
    assert.deepEqual(adapter.posted.errors, []);
  });

  it('retries only once, and says so when the new session fails the same way', async () => {
    const adapter = makeAdapter();
    adapter._channelSessions.thread = 'ses_gone';
    let runs = 0;
    adapter._runOpencode = async () => { runs++; throw failureFrom(adapter, 'Error: Session not found'); };

    await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });

    assert.equal(runs, 2);
    assert.equal(adapter.posted.errors.length, 1);
    assert.equal(adapter.posted.errors[0].category, 'session_missing');
    assert.match(adapter._failureMessages().session_missing, /no longer has this conversation's session/);
  });

  it('does not retry when no session was bound', async () => {
    const adapter = makeAdapter();
    let runs = 0;
    adapter._runOpencode = async () => { runs++; throw failureFrom(adapter, 'Error: Session not found'); };

    await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });

    assert.equal(runs, 1);
    assert.equal(adapter.posted.errors[0].category, 'session_missing');
  });
});

describe('OpenCode — a full disk', () => {
  it('classifies the run\'s own out-of-space error as disk_full', () => {
    for (const stderr of ['Error: ENOSPC: no space left on device, write',
      'Failed to execute statement (cause: SQLiteError: database or disk is full)']) {
      assert.equal(OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr }).category, 'disk_full', stderr);
    }
    const watchers = 'Error: ENOSPC: System limit for number of file watchers reached';
    assert.notEqual(OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr: watchers }).category, 'disk_full');
    // A tool's output about a container, under a provider's 401.
    const docker = 'write /var/lib/docker/tmp: no space left on device\nError: 401 Unauthorized';
    assert.equal(OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr: docker }).category, 'auth_failed');
  });

  it('reports a write of its own that hit a full disk as disk_full', async () => {
    const adapter = makeAdapter();
    adapter._runOpencode = async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };

    await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });

    assert.equal(adapter.posted.errors[0].category, 'disk_full');
  });

  it('every OpenCode-based adapter has words for both categories', () => {
    for (const Adapter of [OpenCodeAdapter, MiMoCodeAdapter, CodeArtsAdapter]) {
      const messages = Adapter.prototype._failureMessages();
      assert.equal(messages.disk_full, DISK_FULL_GUIDANCE, Adapter.name);
      assert.ok(messages.session_missing, Adapter.name);
    }
  });
});
