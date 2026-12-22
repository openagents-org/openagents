'use strict';

/**
 * The idle timer releases a persistent Claude process that nobody has used
 * for an hour.
 *
 * Field report 2026-12-17: an agent was stopped twice, each time 60 minutes
 * into one long reply (exit code 143), while it was running commands. The
 * timer was reset only when a message arrived and when a reply was posted,
 * so everything in between counted as idle.
 */

const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/temp-home').useTempHome();

const ClaudeAdapter = require('../src/adapters/claude');
const PiAdapter = require('../src/adapters/pi');

const HOUR = 60 * 60 * 1000;

function setup(Adapter, pp) {
  const adapter = new Adapter({
    workspaceId: `test-ws-${Math.random().toString(36).slice(2)}`,
    channelName: 'general',
    token: 'tok',
    agentName: 'agent',
  });
  adapter._log = () => {};
  adapter.killed = [];
  adapter._killPersistentProc = (ch) => { adapter.killed.push(ch); delete adapter._persistentProcs[ch]; };
  adapter._persistentProcs.general = pp;
  return adapter;
}

function withTimers(fn) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000_000_000 });
  try { fn(); } finally { mock.timers.reset(); }
}

describe('Claude idle timer', () => {
  it('releases a process that has been quiet for the whole timeout', () => withTimers(() => {
    const pp = { lastStdoutTime: Date.now(), backgroundTasks: 0, messageResolve: null };
    const adapter = setup(ClaudeAdapter, pp);
    adapter._resetIdleTimer('general');
    mock.timers.tick(HOUR - 1);
    assert.deepEqual(adapter.killed, []);
    mock.timers.tick(1);
    assert.deepEqual(adapter.killed, ['general']);
  }));

  it('keeps a process whose reply is still in progress, then releases it once idle', () => withTimers(() => {
    const pp = { lastStdoutTime: Date.now(), backgroundTasks: 0, messageResolve: () => {} };
    const adapter = setup(ClaudeAdapter, pp);
    adapter._resetIdleTimer('general');
    mock.timers.tick(3 * HOUR);
    assert.deepEqual(adapter.killed, [], 'a turn in flight is not idle, however long it runs');

    pp.messageResolve = null; // the reply finished without a reset
    mock.timers.tick(HOUR);
    assert.deepEqual(adapter.killed, ['general']);
  }));

  it('keeps a process with a background task running', () => withTimers(() => {
    const pp = { lastStdoutTime: Date.now(), backgroundTasks: 1, messageResolve: null };
    const adapter = setup(ClaudeAdapter, pp);
    adapter._resetIdleTimer('general');
    mock.timers.tick(2 * HOUR);
    assert.deepEqual(adapter.killed, []);
  }));

  it('counts the hour from the last output, not from the last reset', () => withTimers(() => {
    const pp = { lastStdoutTime: Date.now(), backgroundTasks: 0, messageResolve: null };
    const adapter = setup(ClaudeAdapter, pp);
    adapter._resetIdleTimer('general');
    mock.timers.tick(40 * 60 * 1000);
    pp.lastStdoutTime = Date.now(); // a background-triggered turn wrote something
    mock.timers.tick(20 * 60 * 1000);
    assert.deepEqual(adapter.killed, [], 'only 20 minutes of quiet so far');
    mock.timers.tick(40 * 60 * 1000);
    assert.deepEqual(adapter.killed, ['general']);
  }));

  it('leaves a replacement process alone when an old timer fires', () => withTimers(() => {
    const old = { lastStdoutTime: Date.now(), backgroundTasks: 0, messageResolve: null };
    const adapter = setup(ClaudeAdapter, old);
    adapter._resetIdleTimer('general');
    adapter._persistentProcs.general = { lastStdoutTime: Date.now(), backgroundTasks: 0, messageResolve: null };
    mock.timers.tick(HOUR);
    assert.deepEqual(adapter.killed, []);
  }));
});

describe('Pi idle timer', () => {
  it('keeps a process with a turn in flight and releases an idle one', () => withTimers(() => {
    const pp = { turnInFlight: true };
    const adapter = setup(PiAdapter, pp);
    adapter._resetIdleTimer('general');
    mock.timers.tick(2 * HOUR);
    assert.deepEqual(adapter.killed, []);
    pp.turnInFlight = false;
    mock.timers.tick(HOUR);
    assert.deepEqual(adapter.killed, ['general']);
  }));
});
