/**
 * Poll-cursor persistence: a restarted adapter resumes where it left off
 * instead of jumping to the head of the stream (which silently dropped every
 * message that arrived while it was down). Replay is bounded by age.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BaseAdapter = require('../src/adapters/base');
const { STALE_MESSAGE_MAX_AGE_MS, CURSOR_RESUME_MAX_AGE_MS, POLL_GAP_REPLAY_MS } = BaseAdapter;

class StubAdapter extends BaseAdapter {
  constructor(opts) {
    super({ workspaceId: 'ws-1', channelName: 'general', token: 't', agentName: 'stub', ...opts });
    this._log = () => {};
    this.handled = [];
    this.statuses = [];
    this.notices = [];
  }
  async _handleMessage(msg) { this.handled.push(msg); }
  async sendStatus(channel, text) { this.statuses.push({ channel, text }); }
  async _postNotice(channel, text) { this.notices.push({ channel, text }); }
}

function makeAdapter(tmp, opts = {}) {
  const a = new StubAdapter(opts);
  a._cursorFile = path.join(tmp, 'cursor.json');
  a.client = {
    getHeadEventId: async () => 'head-1',
    pollPending: async () => ({ messages: [], cursor: null }),
  };
  return a;
}

/** Run exactly one iteration of the poll loop. */
async function pollOnce(adapter) {
  adapter._running = true;
  adapter._sleep = async () => { adapter._running = false; };
  await adapter._pollLoop();
}

function msg(id, ageMs, extra = {}) {
  return {
    messageId: id, sessionId: 'general', senderType: 'human', senderName: 'user',
    content: `m-${id}`, messageType: 'chat', metadata: {},
    createdAt: new Date(Date.now() - ageMs).toISOString(), ...extra,
  };
}

describe('BaseAdapter — poll cursor persistence & resume', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-cursor-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('first run: jumps to head and persists it', async () => {
    const a = makeAdapter(tmp);
    await a._skipExistingEvents();
    assert.equal(a._lastEventId, 'head-1');
    assert.equal(a._resumedFromCursor, false);
    const saved = JSON.parse(fs.readFileSync(a._cursorFile, 'utf-8'));
    assert.equal(saved.cursor, 'head-1');
    assert.equal(saved.workspaceId, 'ws-1');
    assert.equal(saved.agentName, 'stub');
  });

  it('persists the cursor returned by each poll (only when it changes)', async () => {
    const a = makeAdapter(tmp);
    let cursor = 'c-1';
    a.client.pollPending = async () => ({ messages: [], cursor });
    await pollOnce(a);
    assert.equal(JSON.parse(fs.readFileSync(a._cursorFile, 'utf-8')).cursor, 'c-1');
    const mtime1 = fs.statSync(a._cursorFile).mtimeMs;
    await pollOnce(a); // same cursor → no rewrite
    assert.equal(fs.statSync(a._cursorFile).mtimeMs, mtime1);
    cursor = 'c-2';
    await pollOnce(a);
    assert.equal(JSON.parse(fs.readFileSync(a._cursorFile, 'utf-8')).cursor, 'c-2');
  });

  it('restart: resumes from the persisted cursor instead of the head, and replays the missed message', async () => {
    const first = makeAdapter(tmp);
    first.client.pollPending = async () => ({ messages: [], cursor: 'c-before-crash' });
    await pollOnce(first);

    // A new adapter instance (daemon restart) for the same workspace+agent.
    const second = makeAdapter(tmp);
    let askedAfter = null;
    second.client.getHeadEventId = async () => { throw new Error('must not be called on resume'); };
    second.client.pollPending = async (_ws, _agent, _tok, { after }) => {
      askedAfter = after;
      return { messages: [msg('missed', 5 * 60 * 1000)], cursor: 'c-after' };
    };
    await second._skipExistingEvents();
    assert.equal(second._lastEventId, 'c-before-crash');
    assert.equal(second._resumedFromCursor, true);

    await pollOnce(second);
    assert.equal(askedAfter, 'c-before-crash');
    assert.equal(second.handled.length, 1);
    assert.equal(second.handled[0].content, 'm-missed');
    assert.equal(second.statuses.length, 0);
  });

  it('replay is bounded: messages older than the stale limit are skipped and the channel is told', async () => {
    fs.writeFileSync(path.join(tmp, 'cursor.json'), JSON.stringify({
      cursor: 'c-old', savedAt: Date.now() - 2 * 60 * 60 * 1000, workspaceId: 'ws-1', agentName: 'stub',
    }));
    const a = makeAdapter(tmp);
    a.client.pollPending = async () => ({
      messages: [
        msg('stale-1', STALE_MESSAGE_MAX_AGE_MS + 60_000),
        msg('stale-2', STALE_MESSAGE_MAX_AGE_MS + 30_000, { sessionId: 'other' }),
        msg('fresh', 2 * 60 * 1000),
      ],
      cursor: 'c-new',
    });
    await a._skipExistingEvents();
    await pollOnce(a);
    assert.deepEqual(a.handled.map((m) => m.content), ['m-fresh']);
    // Told as a plain message, never a status: a status with no turn behind
    // it leaves the thread showing "Working".
    assert.equal(a.statuses.length, 0);
    assert.equal(a.notices.length, 2);
    assert.ok(a.notices.every((s) => /Skipped 1 message/.test(s.text)));
    assert.deepEqual(a.notices.map((s) => s.channel).sort(), ['general', 'other']);
  });

  it('back in contact after a long silence: that poll is a catch-up, with the same age limit', async () => {
    // A machine that slept, or a process that was frozen, polls again hours
    // later with its old cursor. Requests from before the limit must not start
    // as if they had just been sent; recent ones still run.
    const a = makeAdapter(tmp);
    await a._skipExistingEvents();
    await pollOnce(a);
    assert.ok(a._lastPollOkAt > 0);
    a._lastPollOkAt = Date.now() - POLL_GAP_REPLAY_MS - 60_000;
    a.client.pollPending = async () => ({
      messages: [msg('old', STALE_MESSAGE_MAX_AGE_MS + 60_000), msg('recent', 10 * 60 * 1000)],
      cursor: 'c-after-gap',
    });
    await pollOnce(a);
    assert.deepEqual(a.handled.map((m) => m.content), ['m-recent']);
    assert.equal(a.notices.length, 1);
  });

  it('polls a few seconds apart are live traffic and are never age-filtered', async () => {
    const a = makeAdapter(tmp);
    await a._skipExistingEvents();
    await pollOnce(a);
    a.client.pollPending = async () => ({ messages: [msg('skewed', STALE_MESSAGE_MAX_AGE_MS + 60_000)], cursor: 'c-2' });
    await pollOnce(a);
    assert.equal(a.handled.length, 1);
  });

  it('an adapter stopped while its poll was out handles nothing and keeps its cursor', async () => {
    // The daemon stepped down (another one owns the device now): the messages
    // in this response are the other daemon's to handle.
    const a = makeAdapter(tmp);
    await a._skipExistingEvents();
    a._running = true;
    a.client.pollPending = async () => {
      a.stop();
      return { messages: [msg('not-mine', 1000)], cursor: 'c-moved' };
    };
    await a._pollLoop();
    assert.equal(a.handled.length, 0);
    assert.equal(a._lastEventId, 'head-1');
  });

  it('age filter applies to the first poll after resume only — live polls are never age-filtered', async () => {
    fs.writeFileSync(path.join(tmp, 'cursor.json'), JSON.stringify({
      cursor: 'c-old', savedAt: Date.now() - 1000, workspaceId: 'ws-1', agentName: 'stub',
    }));
    const a = makeAdapter(tmp);
    let n = 0;
    a.client.pollPending = async () => {
      n++;
      // A wildly skewed local clock would make live messages look "old".
      return { messages: [msg(`m${n}`, STALE_MESSAGE_MAX_AGE_MS + 60_000)], cursor: `c-${n}` };
    };
    await a._skipExistingEvents();
    await pollOnce(a); // replay poll → skipped
    assert.equal(a.handled.length, 0);
    await pollOnce(a); // live poll → handled despite the timestamp
    assert.equal(a.handled.length, 1);
  });

  it('ignores a persisted cursor that is too old, or belongs to another workspace/agent', async () => {
    const write = (o) => fs.writeFileSync(path.join(tmp, 'cursor.json'), JSON.stringify(o));
    write({ cursor: 'c-ancient', savedAt: Date.now() - CURSOR_RESUME_MAX_AGE_MS - 1000, workspaceId: 'ws-1', agentName: 'stub' });
    let a = makeAdapter(tmp);
    await a._skipExistingEvents();
    assert.equal(a._lastEventId, 'head-1');

    write({ cursor: 'c-foreign', savedAt: Date.now(), workspaceId: 'ws-OTHER', agentName: 'stub' });
    a = makeAdapter(tmp);
    await a._skipExistingEvents();
    assert.equal(a._lastEventId, 'head-1');

    fs.writeFileSync(path.join(tmp, 'cursor.json'), '{not json');
    a = makeAdapter(tmp);
    await a._skipExistingEvents();
    assert.equal(a._lastEventId, 'head-1');
  });

  it('no head to start from: old messages read from the start of history are not run again', async () => {
    const a = makeAdapter(tmp);
    a.client.getHeadEventId = async () => null; // network not up yet, or a 5xx
    const pages = [
      { messages: [msg('old-1', STALE_MESSAGE_MAX_AGE_MS + 60_000), msg('old-2', 3 * STALE_MESSAGE_MAX_AGE_MS)], cursor: 'c-1' },
      { messages: [msg('old-3', 2 * STALE_MESSAGE_MAX_AGE_MS), msg('recent', 60_000)], cursor: 'c-2' },
      { messages: [], cursor: 'c-2' }, // the cursor stops moving: caught up
      { messages: [msg('live', STALE_MESSAGE_MAX_AGE_MS + 60_000)], cursor: 'c-3' },
    ];
    let n = 0;
    a.client.pollPending = async () => pages[n++] || { messages: [], cursor: null };
    await a._skipExistingEvents();
    assert.equal(a._lastEventId, null);
    await pollOnce(a);
    await pollOnce(a);
    assert.deepEqual(a.handled.map((m) => m.content), ['m-recent']);
    await pollOnce(a); // caught up
    await pollOnce(a); // live traffic is never age-filtered
    assert.deepEqual(a.handled.map((m) => m.content), ['m-recent', 'm-live']);
  });

  it('no head to start from: a page with nothing for this agent keeps the age filter on, an empty poll ends it', async () => {
    const a = makeAdapter(tmp);
    a.client.getHeadEventId = async () => null;
    const pages = [
      { messages: [], cursor: 'c-1' }, // a full page of other agents' events
      { messages: [msg('old', STALE_MESSAGE_MAX_AGE_MS + 60_000)], cursor: 'c-2' },
      { messages: [], cursor: null }, // nothing came back at all
      { messages: [msg('live', STALE_MESSAGE_MAX_AGE_MS + 60_000)], cursor: 'c-3' },
    ];
    let n = 0;
    a.client.pollPending = async () => pages[n++];
    await a._skipExistingEvents();
    await pollOnce(a);
    assert.equal(a._unanchored, true);
    await pollOnce(a);
    assert.deepEqual(a.handled, []);
    await pollOnce(a);
    assert.equal(a._unanchored, false);
    await pollOnce(a);
    assert.deepEqual(a.handled.map((m) => m.content), ['m-live']);
  });

  it('cursor file path is per workspace+agent and filesystem-safe', () => {
    const a = new StubAdapter({ workspaceId: 'ws/../x', agentName: 'my agent' });
    const f = a._cursorFilePath();
    assert.equal(path.basename(f), 'ws_.._x__my_agent.json');
    assert.ok(f.includes(path.join('.openagents', 'cursors')));
  });

  it('persistence failure is non-fatal', async () => {
    const a = makeAdapter(tmp);
    a._cursorFile = path.join(tmp, 'not-a-dir-file', 'cursor.json');
    fs.writeFileSync(path.join(tmp, 'not-a-dir-file'), 'x'); // mkdir will fail
    a.client.pollPending = async () => ({ messages: [msg('ok', 1000)], cursor: 'c-1' });
    await pollOnce(a);
    assert.equal(a.handled.length, 1);
  });
});
