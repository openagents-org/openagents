'use strict';

/**
 * `opencode run` that read an empty message on stdin: "Error: You must
 * provide a message or a command". Five agents on one Mac failed this way at
 * once, twice in an hour, and it read as "failed for an undetermined reason"
 * (daily errors dashboard, 2026-12-14). It fails before any model call, so
 * the turn runs once more.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const OpenCodeAdapter = require('../src/adapters/opencode');
const MiMoCodeAdapter = require('../src/adapters/mimo-code');
const CodeArtsAdapter = require('../src/adapters/codearts');

const EMPTY = '\x1b[91m\x1b[1mError: \x1b[0mYou must provide a message or a command';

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

function failureFrom(adapter, stderr, stdout = '') {
  const cls = OpenCodeAdapter._classifyFailure({ code: 1, stdout, stderr });
  return adapter._failure(cls.category, cls.diagnostic, cls.detail, cls.explained);
}

describe('OpenCode — an empty message on stdin', () => {
  it('classifies the refusal as prompt_not_received', () => {
    assert.equal(OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr: EMPTY }).category, 'prompt_not_received');
  });

  it('is not that once the turn had started, or when only quoted', () => {
    const started = '{"type":"step_start","part":{}}\n';
    assert.notEqual(OpenCodeAdapter._classifyFailure({ code: 1, stdout: started, stderr: EMPTY }).category, 'prompt_not_received');
    const quoted = 'Error: tool bash failed: opencode said "You must provide a message or a command"';
    assert.notEqual(OpenCodeAdapter._classifyFailure({ code: 1, stdout: '', stderr: quoted }).category, 'prompt_not_received');
  });

  it('runs the turn once more, without a status, and keeps the session', async () => {
    const adapter = makeAdapter();
    adapter._channelSessions.thread = 'ses_1';
    const sessions = [];
    adapter._runOpencode = async (_content, channel) => {
      sessions.push(adapter._channelSessions[channel]);
      if (sessions.length === 1) throw failureFrom(adapter, EMPTY);
      return 'done';
    };

    await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });

    assert.deepEqual(sessions, ['ses_1', 'ses_1']);
    assert.deepEqual(adapter.posted.response, ['done']);
    assert.deepEqual(adapter.posted.status.filter((t) => t !== 'thinking...'), []);
    assert.deepEqual(adapter.posted.errors, []);
  });

  it('retries only once, then says what happened', async () => {
    const adapter = makeAdapter();
    let runs = 0;
    adapter._runOpencode = async () => { runs++; throw failureFrom(adapter, EMPTY); };

    await adapter._handleMessage({ content: 'hi', sessionId: 'thread', senderName: 'human:alice' });

    assert.equal(runs, 2);
    assert.equal(adapter.posted.errors.length, 1);
    assert.equal(adapter.posted.errors[0].category, 'prompt_not_received');
  });

  it("a routine's rerun still starts a new session", async () => {
    const adapter = makeAdapter();
    adapter._channelSessions.thread = 'ses_last_fire';
    const fresh = [];
    adapter._runOpencode = async (_content, channel) => {
      // What the real _runOpencode does with the flag.
      fresh.push(adapter._freshChannels.delete(channel));
      if (fresh.length === 1) throw failureFrom(adapter, EMPTY);
      return 'done';
    };

    await adapter._handleMessage({ content: 'daily report', sessionId: 'thread', senderName: 'system:routine' });

    assert.deepEqual(fresh, [true, true]);
    assert.deepEqual(adapter.posted.response, ['done']);
  });

  it('every OpenCode-based adapter has words for it', () => {
    for (const Adapter of [OpenCodeAdapter, MiMoCodeAdapter, CodeArtsAdapter]) {
      assert.match(Adapter.prototype._failureMessages().prompt_not_received || '', /empty message/, Adapter.name);
    }
  });
});
