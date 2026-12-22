'use strict';
/**
 * A Claude turn that ends with neither text nor error.
 *
 * Daily errors dashboard, 2026-12-07/08: each such turn cleared the channel's
 * Claude session ("The session was reset — please send the message again"),
 * so one user's agents lost their whole conversation five times in a day. The
 * session is now kept on the first one and reset only on a second in a row,
 * and an error result without `result` text is read from its `errors`.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/temp-home').useTempHome(); // keep session records out of the real ~/.openagents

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
  adapter.killed = [];
  adapter.sendResponse = async (ch, t) => { adapter.responses.push(t); };
  adapter.sendError = async (ch, t) => { adapter.errors.push(t); };
  adapter._killPersistentProc = async (ch) => { adapter.killed.push(ch); };
  adapter._channelSessions.general = 'sess-1';
  return adapter;
}

/** The per-turn state _postTurnOutcome reads. */
const turn = (over = {}) => ({ lastErrorText: '', everPostedAnything: false, responseModel: null, ...over });

describe('Claude — a turn with neither text nor error', () => {
  it('keeps the session the first time and asks for the message again', async () => {
    const adapter = mkAdapter();
    await adapter._postTurnOutcome(turn(), 'general', '');
    assert.deepEqual(adapter.errors, [ClaudeAdapter.EMPTY_TURN]);
    assert.equal(adapter._channelSessions.general, 'sess-1');
    assert.deepEqual(adapter.killed, []);
  });

  it('resets the session, and stops the process holding it, on the second in a row', async () => {
    const adapter = mkAdapter();
    assert.deepEqual(await adapter._postTurnOutcome(turn(), 'general', ''), { reset: false });
    assert.deepEqual(await adapter._postTurnOutcome(turn(), 'general', ''), { reset: true });
    assert.deepEqual(adapter.errors, [ClaudeAdapter.EMPTY_TURN, ClaudeAdapter.EMPTY_TURN_RESET]);
    // null, not deleted: a seeded or imported channel must not fork its
    // source conversation again on the next message.
    assert.equal(adapter._channelSessions.general, null);
    assert.ok(Object.prototype.hasOwnProperty.call(adapter._channelSessions, 'general'));
    assert.deepEqual(adapter.killed, ['general']);
    // Counting starts over after a reset.
    adapter._channelSessions.general = 'sess-2';
    await adapter._postTurnOutcome(turn(), 'general', '');
    assert.equal(adapter._channelSessions.general, 'sess-2');
  });

  it('counts only turns in a row: an answer or an error in between starts over', async () => {
    const adapter = mkAdapter();
    await adapter._postTurnOutcome(turn(), 'general', '');
    await adapter._postTurnOutcome(turn(), 'general', 'Done.');
    await adapter._postTurnOutcome(turn(), 'general', '');
    await adapter._postTurnOutcome(turn({ lastErrorText: 'API Error: 500' }), 'general', '');
    await adapter._postTurnOutcome(turn(), 'general', '');
    assert.equal(adapter._channelSessions.general, 'sess-1');
    assert.deepEqual(adapter.killed, []);
    assert.deepEqual(adapter.responses, ['Done.']);
  });

  it('stops the process on the second in a row even with no stored session', async () => {
    const adapter = mkAdapter();
    adapter._channelSessions.general = null;
    await adapter._postTurnOutcome(turn(), 'general', '');
    const outcome = await adapter._postTurnOutcome(turn(), 'general', '');
    assert.deepEqual(outcome, { reset: true });
    assert.deepEqual(adapter.killed, ['general']);
    assert.deepEqual(adapter.errors, [ClaudeAdapter.EMPTY_TURN, ClaudeAdapter.EMPTY_TURN_RESET]);
  });

  it('starts counting over when the session is reset for another reason', async () => {
    const adapter = mkAdapter();
    adapter.sendStatus = async () => {};
    await adapter._postTurnOutcome(turn(), 'general', '');
    await adapter._resetSessionForPromptTooLong('general');
    adapter._channelSessions.general = 'sess-new';
    await adapter._postTurnOutcome(turn(), 'general', '');
    assert.equal(adapter._channelSessions.general, 'sess-new');
    assert.deepEqual(adapter.errors, [ClaudeAdapter.EMPTY_TURN, ClaudeAdapter.EMPTY_TURN]);
  });

  it('keeps counts per channel', async () => {
    const adapter = mkAdapter();
    adapter._channelSessions.other = 'sess-o';
    await adapter._postTurnOutcome(turn(), 'general', '');
    await adapter._postTurnOutcome(turn(), 'other', '');
    assert.equal(adapter._channelSessions.general, 'sess-1');
    assert.equal(adapter._channelSessions.other, 'sess-o');
  });

  it('posts nothing for a turn that already showed its progress', async () => {
    const adapter = mkAdapter();
    await adapter._postTurnOutcome(turn({ everPostedAnything: true }), 'general', '');
    assert.deepEqual(adapter.errors, []);
  });
});

describe('Claude — what an error result says', () => {
  it('reads the result text first', () => {
    assert.equal(ClaudeAdapter._resultErrorText({ is_error: true, result: ' API Error: 529 ', errors: ['x'] }), 'API Error: 529');
  });

  it('falls back to `errors` when the result has no text', () => {
    assert.equal(
      ClaudeAdapter._resultErrorText({ is_error: true, subtype: 'error_during_execution', errors: ['Tool execution failed', { message: 'aborted' }, ''] }),
      'Tool execution failed\naborted',
    );
  });

  it('names the turn limit, and says nothing when nothing was said', () => {
    assert.match(ClaudeAdapter._resultErrorText({ is_error: true, subtype: 'error_max_turns' }), /turn limit/);
    assert.equal(ClaudeAdapter._resultErrorText({ is_error: true, subtype: 'error_during_execution' }), '');
    assert.equal(ClaudeAdapter._resultErrorText({ is_error: true, result: '', errors: [] }), '');
  });

  it('posts an error result carried only in `errors` as that error', async () => {
    const adapter = mkAdapter();
    const pp = turn({ lastErrorText: ClaudeAdapter._resultErrorText({ is_error: true, errors: ['Request was aborted.'] }) });
    await adapter._postTurnOutcome(pp, 'general', '');
    assert.equal(adapter.errors.length, 1);
    assert.match(adapter.errors[0], /Request was aborted\./);
    assert.equal(adapter._channelSessions.general, 'sess-1');
  });
});
