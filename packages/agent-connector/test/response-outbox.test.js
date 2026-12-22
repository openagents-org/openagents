'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { ResponseOutbox } = require('../src/adapters/response-outbox');
const { WorkspaceClient, SessionRevokedError } = require('../src/workspace-client');
const BaseAdapter = require('../src/adapters/base');

function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-replies-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logs = [];
  const config = { directory, prepare: async entry => ({ safeRetry: true }), send: async () => {}, log: m => logs.push(m), onRevoked: () => {}, ...overrides };
  return { directory, config, logs, outbox: new ResponseOutbox(config) };
}
function makeDue(outbox) {
  for (const file of fs.readdirSync(outbox.directory).filter(f => f.endsWith('.json'))) {
    const entry = JSON.parse(fs.readFileSync(path.join(outbox.directory, file)));
    entry.nextAttemptAt = 0;
    outbox.save(entry);
  }
}

test('saved reply survives a 503 and restart with the same key, content and requester', async t => {
  const { outbox, config, directory } = fixture(t, { send: async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); } });
  await outbox.enqueue({ channel: 'issue-work-1', content: 'Full report', metadata: { in_reply_to: 'request-1' } });
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  const saved = JSON.parse(fs.readFileSync(file));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(saved.blocked, false);
  let sent;
  const restarted = new ResponseOutbox({ ...config, send: async entry => { sent = entry; } });
  makeDue(restarted);
  await restarted.flush();
  assert.equal(sent.id, saved.id);
  assert.equal(sent.content, 'Full report');
  assert.equal(sent.metadata.in_reply_to, 'request-1');
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('ambiguous HTTP delivery retries the same idempotency key', async t => {
  const received = new Map(); let calls = 0;
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      const message = JSON.parse(body); calls++;
      received.set(message.idempotency_key, message.payload.content);
      if (calls === 1) req.socket.destroy();
      else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: { id: message.idempotency_key } })); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new WorkspaceClient(`http://127.0.0.1:${server.address().port}`);
  const { outbox, directory } = fixture(t, { send: entry => client.sendMessage('ws', entry.channel, 'token', entry.content, { senderName: 'agent', idempotencyKey: entry.id }) });
  await outbox.enqueue({ channel: 'general', content: 'One answer' });
  makeDue(outbox); await Promise.all([outbox.flush(), outbox.flush()]);
  assert.equal(calls, 2); assert.equal(received.size, 1);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('permanent rejection and legacy-server ambiguous failures are retained without repeated sends', async t => {
  for (const [status, safeRetry] of [[403, true], [503, false]]) {
    let sends = 0;
    const { outbox, directory } = fixture(t, { prepare: async () => ({ safeRetry }), send: async () => { sends++; throw Object.assign(new Error('failed'), { status }); } });
    await outbox.enqueue({ channel: 'general', content: 'Answer' });
    makeDue(outbox); await outbox.flush();
    assert.equal(sends, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]))).blocked, true);
  }
});

test('revocation stops delivery and keeps the reply for the next authenticated session', async t => {
  let revoked = 0;
  const { outbox, directory } = fixture(t, { send: async () => { throw new SessionRevokedError(); }, onRevoked: () => revoked++ });
  await outbox.enqueue({ channel: 'general', content: 'Answer' });
  assert.equal(revoked, 1); assert.equal(fs.readdirSync(directory).length, 1);
});

test('an outage in one channel preserves ordering without blocking another channel', async t => {
  let failing = true; const sent = [];
  const { outbox } = fixture(t, { send: async e => {
    if (e.channel === 'a' && failing) throw Object.assign(new Error('offline'), { status: 503 });
    sent.push(e.content);
  } });
  await outbox.enqueue({ channel: 'a', content: 'first' });
  await outbox.enqueue({ channel: 'a', content: 'second' });
  await outbox.enqueue({ channel: 'b', content: 'independent' });
  assert.deepEqual(sent, ['independent']);
  failing = false; makeDue(outbox); await outbox.flush();
  assert.deepEqual(sent, ['independent', 'first', 'second']);
});

test('unreadable entry logs its file and error category without reply content, and valid entries still flush', async t => {
  const sent = [];
  const { outbox, directory, logs } = fixture(t, { send: async entry => { sent.push(entry.content); } });
  const bad = '11111111-1111-1111-1111-111111111111.json';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, bad), '{"content":"SECRET-REPLY-TEXT", ');
  fs.mkdirSync(path.join(directory, '22222222-2222-2222-2222-222222222222.json'));
  await outbox.enqueue({ channel: 'c1', content: 'good reply', metadata: {} });
  assert.deepEqual(sent, ['good reply']);
  const line = logs.find(l => l.includes(bad));
  assert.ok(line, 'log names the corrupt file');
  assert.match(line, /invalid JSON/);
  assert.ok(logs.some(l => l.includes('22222222-2222-2222-2222-222222222222.json') && /EISDIR/.test(l)));
  assert.ok(!logs.some(l => l.includes('SECRET-REPLY-TEXT')));
});

test('adapter captures the original trigger and retries with its current session', async t => {
  const { directory } = fixture(t);
  const adapter = new BaseAdapter({ workspaceId: 'ws', agentName: 'agent', token: 'SECRET' });
  adapter._responseOutboxDirectory = directory; adapter._log = () => {};
  adapter._sessionId = 'old-session'; adapter._channelTriggerId = { general: 'first-request' };
  let failing = true; const sent = [];
  adapter.client = { supportsMessageDelivery: async () => true, sendMessage: async (...args) => {
    sent.push(args); if (failing) throw Object.assign(new Error('unavailable'), { status: 503 });
  } };
  await adapter.sendResponse('general', 'Answer');
  const saved = fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8');
  assert.ok(!saved.includes('SECRET') && !saved.includes('old-session'));
  adapter._channelTriggerId.general = 'new-request'; adapter._sessionId = 'new-session';
  failing = false; makeDue(adapter._replyOutbox()); await adapter._flushResponses();
  assert.equal(sent[1][4].metadata.in_reply_to, 'first-request');
  assert.equal(sent[1][4].sessionId, 'new-session');
  assert.equal(sent[0][4].idempotencyKey, sent[1][4].idempotencyKey);
});

test('corrupt entry is quarantined and posts a terminal error reply when channel metadata is recoverable', async t => {
  const sent = [];
  const { outbox, directory, logs } = fixture(t, { send: async entry => { sent.push(entry); } });
  const bad = '33333333-3333-3333-3333-333333333333.json';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, bad),
    '{"id":"33333333-3333-3333-3333-333333333333","channel":"dm:alice","metadata":{"in_reply_to":"req-42"},"content":"TOP-SECRET-TRUNCATED',
  );

  await outbox.flush();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'dm:alice');
  assert.equal(sent[0].metadata.status_kind, 'error');
  assert.equal(sent[0].metadata.in_reply_to, 'req-42');
  assert.ok(!sent[0].content.includes('TOP-SECRET-TRUNCATED'));
  assert.ok(!logs.some(l => l.includes('TOP-SECRET-TRUNCATED')));
  assert.ok(logs.some(l => l.includes(bad) && /invalid JSON/.test(l) && /quarantined/.test(l)));
  assert.equal(fs.existsSync(path.join(directory, bad)), false);
  assert.equal(fs.existsSync(path.join(directory, 'quarantine', bad)), true);
  assert.deepEqual(outbox.listQuarantined().map(q => q.file), [bad]);

  // Subsequent flushes do not re-log or re-send the quarantined file.
  const logCountAfterFirst = logs.length;
  await outbox.flush();
  assert.equal(sent.length, 1);
  assert.equal(logs.length, logCountAfterFirst);
});

test('structurally invalid JSON entry is quarantined and sends terminal error when channel is present', async t => {
  const sent = [];
  const { outbox, directory, logs } = fixture(t, { send: async entry => { sent.push(entry); } });
  const bad = '44444444-4444-4444-4444-444444444444.json';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, bad),
    JSON.stringify({ id: '44444444-4444-4444-4444-444444444444', channel: 'general', content: null }),
  );

  await outbox.flush();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'general');
  assert.equal(sent[0].metadata.status_kind, 'error');
  assert.ok(logs.some(l => l.includes(bad) && /invalid entry/.test(l) && /quarantined/.test(l)));
  assert.equal(fs.existsSync(path.join(directory, 'quarantine', bad)), true);
});

test('transient file-access error retains the outbox entry and delivers it once readable', async t => {
  const sent = [];
  const { outbox, directory, logs } = fixture(t, { send: async entry => { sent.push(entry); } });
  const id = '55555555-5555-5555-5555-555555555555';
  outbox.save({ id, channel: 'general', content: 'Recovered after lock', metadata: { status_kind: 'completed' }, createdAt: Date.now(), attempts: 0 });
  const target = path.join(directory, `${id}.json`);

  let failOnce = true;
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function patchedReadFileSync(filePath, ...args) {
    if (failOnce && filePath === target) {
      failOnce = false;
      throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    }
    return origReadFileSync.call(this, filePath, ...args);
  };
  t.after(() => { fs.readFileSync = origReadFileSync; });

  await outbox.flush();
  assert.equal(sent.length, 0);
  assert.equal(fs.existsSync(target), true, 'transiently unreadable file must not be quarantined');
  assert.equal(outbox.listQuarantined().length, 0);
  assert.ok(logs.some(l => l.includes(`${id}.json`) && /EBUSY/.test(l) && /retained/.test(l)));

  await outbox.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, 'Recovered after lock');
  assert.equal(fs.existsSync(target), false);
});

test('terminal error reply from quarantined entry retries cleanly after a transient 503', async t => {
  let failing = true;
  const sent = [];
  const { outbox, directory } = fixture(t, {
    send: async entry => {
      if (failing) throw Object.assign(new Error('unavailable'), { status: 503 });
      sent.push(entry);
    },
  });
  const bad = '66666666-6666-6666-6666-666666666666.json';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, bad), '{"channel":"dm:bob","content":"broken');

  await outbox.flush();
  assert.equal(sent.length, 0);
  assert.equal(fs.existsSync(path.join(directory, 'quarantine', bad)), true);

  failing = false;
  makeDue(outbox);
  await outbox.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'dm:bob');
  assert.equal(sent[0].metadata.status_kind, 'error');
});

test('a reply survives a rename Windows refuses while a scanner holds the file', async t => {
  let sent;
  const { outbox, directory } = fixture(t, { send: async entry => { sent = entry; } });
  const rename = fs.renameSync;
  t.after(() => { fs.renameSync = rename; });
  let refusals = 0;
  fs.renameSync = (...args) => {
    if (refusals++ < 2) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    return rename(...args);
  };
  await outbox.enqueue({ channel: 'general', content: 'Kept' });
  assert.equal(sent.content, 'Kept');
  // Refused every time: written in place instead, nothing left behind.
  sent = null;
  fs.renameSync = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  await outbox.enqueue({ channel: 'general', content: 'Kept too' });
  assert.equal(sent.content, 'Kept too');
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('a corrupt-reply notice that cannot be saved does not abort the drain', async t => {
  const sent = [];
  const { outbox, directory, logs } = fixture(t, { send: async entry => { sent.push(entry.content); } });
  outbox.save({ id: '77777777-7777-7777-7777-777777777777', channel: 'b', content: 'good reply', metadata: {}, createdAt: 1, attempts: 0, prepared: true });
  const bad = '88888888-8888-8888-8888-888888888888.json';
  fs.writeFileSync(path.join(directory, bad), '{"channel":"a","content":"broken');
  const write = fs.writeFileSync;
  t.after(() => { fs.writeFileSync = write; });
  fs.writeFileSync = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };

  await outbox.flush();
  fs.writeFileSync = write;

  assert.deepEqual(sent, ['good reply']);
  assert.equal(fs.existsSync(path.join(directory, 'quarantine', bad)), true);
  assert.ok(logs.some(l => /Could not queue the corrupt-reply notice \(ENOSPC\)/.test(l)));
  assert.deepEqual(fs.readdirSync(directory), ['quarantine']);
});

test('a permanently rejected corrupt-reply notice is dropped and never blocks its channel', async t => {
  const sent = [];
  const { outbox, directory, logs } = fixture(t, { send: async entry => {
    if (entry.metadata?.status_kind === 'error') throw Object.assign(new Error('forbidden'), { status: 403 });
    sent.push(entry.content);
  } });
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, '99999999-9999-9999-9999-999999999999.json'), '{"channel":"a","content":"broken');
  // Sorted after the notice, so it is reached in the same drain.
  outbox.save({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', channel: 'a', content: 'same drain', metadata: {}, createdAt: Date.now() + 60000, attempts: 0 });

  await outbox.flush();
  assert.deepEqual(sent, ['same drain']);
  assert.deepEqual(fs.readdirSync(directory), ['quarantine']);
  assert.ok(logs.some(l => /Dropped the corrupt-reply notice .*HTTP 403/.test(l)));

  await outbox.enqueue({ channel: 'a', content: 'later reply', metadata: {} });
  assert.deepEqual(sent, ['same drain', 'later reply']);
});

test('several corrupt files in one channel produce one notice per channel', async t => {
  let failing = true;
  const sent = [];
  const { outbox, directory, logs } = fixture(t, { send: async entry => {
    if (failing) throw Object.assign(new Error('unavailable'), { status: 503 });
    sent.push(entry.channel);
  } });
  fs.mkdirSync(directory, { recursive: true });
  const corrupt = (n, channel) => fs.writeFileSync(path.join(directory, `${String(n).repeat(8)}-0000-0000-0000-000000000000.json`), `{"channel":"${channel}","content":"broken`);
  for (let n = 1; n <= 5; n++) corrupt(n, 'a');
  corrupt(6, 'b');

  await outbox.flush();
  const queued = () => fs.readdirSync(directory).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(directory, f))));
  assert.deepEqual(queued().map(e => e.channel).sort(), ['a', 'b']);
  assert.ok(queued().every(e => e.recoveryNotice === true && e.blocked === false));
  assert.equal(outbox.listQuarantined().length, 6);
  assert.equal(logs.filter(l => /quarantined/.test(l)).length, 6);

  // Another corrupt file while the first notice still waits adds no second one.
  corrupt(7, 'a');
  await outbox.flush();
  assert.equal(queued().length, 2);
  assert.equal(outbox.listQuarantined().length, 7);

  failing = false; makeDue(outbox); await outbox.flush();
  assert.deepEqual(sent.sort(), ['a', 'b']);
});
