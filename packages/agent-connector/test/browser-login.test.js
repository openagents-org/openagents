'use strict';
const { it, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BrowserLogin, BROWSER_LOGIN_TYPES, loginDetails, loginMethods } = require('../src/browser-login');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function setup(verify = async () => true) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter(); proc.input = '';
  proc.stdin.write = input => { proc.input += input; };
  proc.kill = () => { proc.killed = true; };
  let spawnArgs;
  const manager = new BrowserLogin({ verify, spawnProcess: (...args) => { spawnArgs = args; return proc; } });
  return { proc, manager, args: () => spawnArgs };
}

it('relays only provider sign-in URLs and device codes, never arbitrary output', () => {
  assert.equal(loginDetails('claude', 'https://evil.example/oauth/authorize?x=1').url, undefined);
  assert.equal(loginDetails('claude', 'https://claude.ai.evil.example/oauth/authorize').url, undefined);
  assert.equal(loginDetails('codex', 'https://auth.openai.com/codex/device\nABCD-EFGH').code, 'ABCD-EFGH');
  const { manager, proc, args } = setup();
  try {
    const session = manager.start('owner', 'claude', '/some path/claude', { ANTHROPIC_API_KEY: 'secret' }, 'linux');
    assert.equal(args()[0], 'script');
    assert.equal(args()[2].env.ANTHROPIC_API_KEY, undefined);
    proc.stdout.emit('data', 'diagnostic secret\nhttps://claude.ai/oauth/authorize?state=one');
    const status = manager.read('owner', session.sessionId);
    assert.equal(status.status, 'waiting');
    assert.equal(status.url, 'https://claude.ai/oauth/authorize?state=one');
    assert.equal(JSON.stringify(status).includes('secret'), false);
    assert.throws(() => manager.read('another-workspace', session.sessionId));
    assert.throws(() => manager.input('another-workspace', session.sessionId, 'code'));
    manager.input('owner', session.sessionId, 'authorization#state');
    assert.equal(proc.input, 'authorization#state\r');
    assert.throws(() => manager.input('owner', session.sessionId, 'replay'));
  } finally { manager.close(); }
});

it('verifies native sign-in before reporting success and clears the URL', async () => {
  for (const verified of [true, false]) {
    const { manager, proc } = setup(async () => verified);
    const session = manager.start('owner', 'codex', '/bin/codex', {}, 'linux');
    proc.stdout.emit('data', 'https://auth.openai.com/codex/device\nABCD-EFGH');
    proc.emit('exit', 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(manager.read('owner', session.sessionId).status, verified ? 'done' : 'failed');
    assert.equal(manager.read('owner', session.sessionId).url, undefined);
    manager.close();
  }
});

it('cancels processes, rejects control input and does not report late success', async () => {
  let resolveVerify;
  const { manager, proc } = setup(() => new Promise(resolve => { resolveVerify = resolve; }));
  const session = manager.start('owner', 'claude', '/bin/claude', {}, 'darwin');
  proc.stdout.emit('data', 'https://claude.ai/oauth/authorize?x=1');
  assert.throws(() => manager.input('owner', session.sessionId, 'code\ncommand'));
  proc.emit('exit', 0);
  manager.cancel('owner', session.sessionId);
  resolveVerify(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.read('owner', session.sessionId).status, 'cancelled');
  assert.equal(proc.killed, true);
  assert.throws(() => manager.start('owner', 'other', '/bin/other', {}, 'linux'));
  assert.throws(() => manager.start('owner', 'claude', 'claude', {}, 'win32'), /Install this agent/);
  manager.close();
});

describe('Windows: the sign-ins that run over plain pipes', () => {
  function fakeSpawn() {
    const calls = [];
    const spawnProcess = (program, args, opts) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
      proc.stdin = Object.assign(new EventEmitter(), { written: [], write(d) { this.written.push(d); }, destroy() {} });
      proc.kill = () => { proc.killed = true; };
      proc.pid = 4242;
      calls.push({ program, args, opts, proc });
      return proc;
    };
    return { calls, manager: new BrowserLogin({ spawnProcess, verify: async () => true }) };
  }

  it('offers Claude, Codex, Grok Build and OpenCode-ChatGPT, not Copilot', () => {
    assert.deepEqual(loginMethods('claude', 'win32'), ['default']);
    assert.deepEqual(loginMethods('codex', 'win32'), ['default']);
    assert.deepEqual(loginMethods('opencode', 'win32'), ['chatgpt']);
    // grok 2.0.21 and cursor-agent 2026.12.04 both print their link over pipes.
    assert.deepEqual(loginMethods('cursor', 'win32'), ['default']);
    assert.deepEqual(loginMethods('opencode', 'linux'), ['chatgpt', 'copilot']);
  });

  it('runs a native CLI directly, reads its link and code, and takes the pasted code on stdin', () => {
    const { calls, manager } = fakeSpawn();
    try {
      const s = manager.start('owner', 'codex', 'C:\\Users\\u\\codex.exe', { OPENAI_API_KEY: 'sk', PATH: 'C:\\bin' }, 'win32');
      const { program, args, opts, proc } = calls[0];
      assert.equal(program, 'C:\\Users\\u\\codex.exe');
      assert.deepEqual(args, ['login', '--device-auth']);
      assert.equal(opts.windowsHide, true);
      assert.equal(opts.detached, undefined);
      assert.equal(opts.env.OPENAI_API_KEY, undefined);
      proc.stdout.emit('data', '1. Open this link\r\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\r\n2. Enter this one-time code\r\n   \x1b[94mB7DQ-05VNY\x1b[0m\r\n');
      const read = manager.read('owner', s.sessionId);
      assert.equal(read.status, 'waiting');
      assert.equal(read.url, 'https://auth.openai.com/codex/device');
      assert.equal(read.code, 'B7DQ-05VNY');

      const c = manager.start('owner', 'claude', 'C:\\Users\\u\\claude.exe', {}, 'win32');
      calls[1].proc.stdout.emit('data', 'If the browser didn\'t open, visit:\r\nhttps://claude.ai/oauth/authorize?x=1\r\nPaste code here if prompted > ');
      manager.input('owner', c.sessionId, 'abc#def');
      assert.deepEqual(calls[1].proc.stdin.written, ['abc#def\r']);
    } finally { manager.close(); }
  });

  it("runs an npm .cmd shim through cmd.exe with every argument quoted", () => {
    const { calls, manager } = fakeSpawn();
    try {
      manager.start('owner', 'opencode', 'C:\\npm\\opencode.cmd', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }, 'win32');
      const { program, args, opts } = calls[0];
      assert.equal(program, 'C:\\Windows\\system32\\cmd.exe');
      assert.deepEqual(args, ['/d', '/s', '/c', '""C:\\npm\\opencode.cmd" "auth" "login" "-p" "openai" "-m" "ChatGPT Pro/Plus (headless)""']);
      assert.equal(opts.windowsVerbatimArguments, true);
    } finally { manager.close(); }
  });

  it('refuses the sign-ins that need a terminal', () => {
    const { manager } = fakeSpawn();
    try {
      assert.throws(() => manager.start('owner', 'opencode', 'C:\\npm\\opencode.cmd', {}, 'win32', 'copilot'), /not supported/);
    } finally { manager.close(); }
  });

  it('runs grok.exe directly for a Grok Build sign-in', () => {
    const { calls, manager } = fakeSpawn();
    try {
      const s = manager.start('owner', 'cursor', 'C:\\Users\\u\\.grok\\bin\\grok.exe', { CURSOR_API_KEY: 'k', XAI_API_KEY: 'x' }, 'win32');
      const { program, args, opts, proc } = calls[0];
      assert.equal(program, 'C:\\Users\\u\\.grok\\bin\\grok.exe');
      assert.deepEqual(args, ['login']);
      // A key in the env would be used instead of the sign-in being set up.
      assert.equal(opts.env.CURSOR_API_KEY, undefined);
      assert.equal(opts.env.XAI_API_KEY, undefined);
      proc.stdout.emit('data', 'Open this URL in a browser to sign in:\r\n\r\n  https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Dabc&force_authkit=1\r\n\r\nWaiting for the sign-in to finish...\r\n');
      assert.equal(manager.read('owner', s.sessionId).url, 'https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Dabc&force_authkit=1');
    } finally { manager.close(); }
  });
});

it('runs the sign-in bridge through a real pseudo-terminal', { skip: !['linux', 'darwin'].includes(process.platform), timeout: 8000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-browser-login-'));
  const binary = path.join(dir, 'fake claude');
  fs.writeFileSync(binary, '#!/bin/sh\nprintf "https://claude.ai/oauth/authorize?state=test\\n"\nIFS= read -r code\n[ "$code" = "code#state" ]\n', { mode: 0o700 });
  const manager = new BrowserLogin({ verify: async () => true });
  try {
    const session = manager.start('owner', 'claude', binary, process.env);
    const until = async expected => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const current = manager.read('owner', session.sessionId);
        if (current.status === expected) return;
        assert.notEqual(current.status, 'failed');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail(`Sign-in did not reach ${expected}`);
    };
    await until('waiting');
    manager.input('owner', session.sessionId, 'code#state');
    await until('done');
  } finally { manager.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('relays Grok Build and OpenCode sign-ins with the exact login each CLI needs', () => {
  assert.deepEqual(BROWSER_LOGIN_TYPES, ['claude', 'codex', 'cursor', 'opencode']);
  assert.deepEqual(loginMethods('opencode', 'linux'), ['chatgpt', 'copilot']);
  assert.deepEqual(loginMethods('deepseek'), []);
  // Captured from cursor-agent 2026.11.22: a link only, the CLI polls by itself.
  const cursorOut = 'Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=abc&uuid=1&mode=login&redirectTarget=cli\r\n';
  assert.deepEqual(loginDetails('cursor', cursorOut), { url: 'https://cursor.com/loginDeepControl?challenge=abc&uuid=1&mode=login&redirectTarget=cli', code: undefined });
  assert.equal(loginDetails('cursor', 'https://cursor.com.evil.example/loginDeepControl?x').url, undefined);
  assert.equal(loginDetails('cursor', 'https://cursor.com/settings').url, undefined);
  // Captured from grok 2.0.21 (Grok Build, formerly Cursor): the same polled
  // page, reached through the sign-in route.
  const grokOut = 'Open this URL in a browser to sign in:\n\n  https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Dabc%26uuid%3D1%26surface%3Dgrok-build&force_authkit=1\n\nWaiting for the sign-in to finish...\n';
  assert.deepEqual(loginDetails('cursor', grokOut), { url: 'https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Dabc%26uuid%3D1%26surface%3Dgrok-build&force_authkit=1', code: undefined });
  // The sign-in route only counts when it lands on that page.
  assert.equal(loginDetails('cursor', 'https://cursor.com/api/auth/login?redirect_uri=https%3A%2F%2Fevil.example%2F').url, undefined);
  assert.equal(loginDetails('cursor', 'https://cursor.com/api/auth/login').url, undefined);
  // Captured from opencode 1.17.11/1.19.6 (clack prompts with box drawing).
  assert.deepEqual(loginDetails('opencode', '●  Go to: https://auth.openai.com/codex/device\n│\n●  Enter code: X51S-2VSP5\n', 'chatgpt'),
    { url: 'https://auth.openai.com/codex/device', code: 'X51S-2VSP5' });
  assert.deepEqual(loginDetails('opencode', '●  Go to: https://github.com/login/device\n│\n●  Enter code: EA15-212B\n', 'copilot'),
    { url: 'https://github.com/login/device', code: 'EA15-212B' });
  // A ChatGPT sign-in never accepts the Copilot page, and vice versa.
  assert.equal(loginDetails('opencode', 'https://github.com/login/device', 'chatgpt').url, undefined);
  assert.equal(loginDetails('opencode', 'https://auth.openai.com/codex/device', 'copilot').url, undefined);

  const { manager, proc, args } = setup();
  try {
    manager.start('owner', 'cursor', '/bin/cursor-agent', {}, 'linux');
    assert.match(args()[1][3], /'\/bin\/cursor-agent' 'login'$/);
    const s = manager.start('owner', 'opencode', '/bin/opencode', {}, 'linux', 'copilot');
    assert.match(args()[1][3], /'\/bin\/opencode' 'auth' 'login' '-p' 'github-copilot'$/);
    assert.equal(manager.read('owner', s.sessionId).method, 'copilot');
    // The deployment-type menu comes first: pick GitHub.com once, then the link.
    proc.stdout.emit('data', '◆  Select GitHub deployment type\n│  ● GitHub.com (Public)\n');
    proc.stdout.emit('data', '◆  Select GitHub deployment type\n');
    assert.equal(proc.input, '\r');
    proc.stdout.emit('data', '●  Go to: https://github.com/login/device\n●  Enter code: EA15-212B\n');
    assert.deepEqual({ ...manager.read('owner', s.sessionId), sessionId: 0, expiresAt: 0 },
      { sessionId: 0, type: 'opencode', method: 'copilot', status: 'waiting', url: 'https://github.com/login/device', code: 'EA15-212B', expiresAt: 0 });
    // Only Claude reads a pasted code.
    assert.throws(() => manager.input('owner', s.sessionId, 'code'));
    manager.start('owner', 'opencode', '/bin/opencode', {}, 'linux', 'chatgpt');
    assert.match(args()[1][3], /'-p' 'openai' '-m' 'ChatGPT Pro\/Plus \(headless\)'$/);
    assert.throws(() => manager.start('owner', 'deepseek', '/bin/dsh', {}, 'linux'), /not supported/);
  } finally { manager.close(); }
});

describe('sign-in state stays honest', () => {
  function fake() {
    const procs = [];
    const spawnProcess = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
      proc.stdin = Object.assign(new EventEmitter(), { write() {}, destroy() {} });
      proc.kill = () => { proc.killed = true; };
      proc.pid = 999999;
      procs.push(proc);
      return proc;
    };
    const ended = [];
    const manager = new BrowserLogin({ spawnProcess, verify: async () => false, onEnd: (type, status) => ended.push(`${type}:${status}`) });
    return { manager, procs, ended };
  }

  it('reports every end — cancelled and failed too, not only done', async () => {
    const { manager, procs, ended } = fake();
    try {
      const a = manager.start('owner', 'codex', '/bin/codex', {}, 'linux');
      manager.cancel('owner', a.sessionId);
      manager.start('owner', 'claude', '/bin/claude', {}, 'linux');
      procs[1].emit('error', new Error('boom'));
      assert.deepEqual(ended, ['codex:cancelled', 'claude:failed']);
    } finally { manager.close(); }
  });

  it('answers "done" without running any login for a type already signed in', () => {
    const { manager, procs } = fake();
    try {
      const s = manager.alreadySignedIn('owner', 'codex');
      assert.equal(s.status, 'done');
      assert.equal(s.type, 'codex');
      assert.ok(s.sessionId && Number.isFinite(s.expiresAt));
      assert.equal(procs.length, 0);
      assert.equal(manager.read('owner', s.sessionId).status, 'done');
      assert.throws(() => manager.read('someone-else', s.sessionId));
    } finally { manager.close(); }
  });
});
