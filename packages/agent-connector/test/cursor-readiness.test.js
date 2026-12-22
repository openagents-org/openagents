'use strict';

/**
 * Grok Build (formerly Cursor) readiness. `grok login` (and the legacy
 * `cursor-agent login`) signs in without any API key, and the registry used to
 * recognise only CURSOR_API_KEY — so a signed-in user read "installed but not
 * signed in" in the workspace, and the re-check refused to even try a run.
 * grok records the sign-in under `cursor::session` in ~/.grok/auth.json
 * (grok 2.0.21).
 *
 * The file can be missing while a sign-in exists elsewhere (GROK_HOME moves
 * it; the legacy CLI kept its tokens in the OS keychain on macOS), and
 * `grok whoami` / `cursor-agent whoami` answer from where they really are. So
 * without that record the CLI is asked, and only when it does not answer is
 * the state unknown.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { Installer, clearVersionCache, loginVerdict } = require('../src/installer');
const { setBlockingProbes } = require('../src/probe-mode');
const registry = require('../registry.json');

const mockRegistry = { getEntry: () => null, getResolveRules: () => [] };
const cursor = registry.find((a) => a.name === 'cursor');
const IS_WINDOWS = process.platform === 'win32';

let tmpDir;
let savedKey;
let savedLocalAppData;

function evaluate(configPath, binary = '/fake/cursor-agent') {
  const entry = { ...cursor, check_ready: { ...cursor.check_ready, creds_file: configPath } };
  const inst = new Installer(mockRegistry, tmpDir);
  inst.env.getEffective = () => ({});
  return inst._evaluateReadiness('cursor', entry, binary);
}

/** A stand-in cursor-agent whose every command prints `line` and exits `code`. */
function fakeCli(line, code = 0) {
  const file = path.join(tmpDir, IS_WINDOWS ? 'cursor-agent.cmd' : 'cursor-agent');
  fs.writeFileSync(
    file,
    IS_WINDOWS ? `@echo ${line}\r\n@exit /b ${code}\r\n` : `#!/bin/sh\necho "${line}"\nexit ${code}\n`,
    'utf-8',
  );
  if (!IS_WINDOWS) fs.chmodSync(file, 0o755);
  return file;
}

/** A CLI config as the CLI writes it for a user with no cached profile. */
function configWithoutAuthInfo() {
  const p = path.join(tmpDir, 'cli-config.json');
  fs.writeFileSync(p, JSON.stringify({ version: 1 }));
  return p;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cursor-'));
  savedKey = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  savedLocalAppData = process.env.LOCALAPPDATA;
  // Keep the user's real Cursor install out of the fake CLI status checks.
  process.env.LOCALAPPDATA = path.join(tmpDir, 'Local');
  clearVersionCache();
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.CURSOR_API_KEY;
  else process.env.CURSOR_API_KEY = savedKey;
  if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = savedLocalAppData;
  setBlockingProbes(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Cursor readiness', () => {
  it('reads the sign-in that `grok login` writes', () => {
    assert.equal(cursor.check_ready.creds_file, '~/.grok/auth.json');
    assert.equal(cursor.check_ready.creds_key, 'cursor::session');
  });

  it('signed in with grok login (no API key) → Ready', () => {
    const p = path.join(tmpDir, 'auth.json');
    fs.writeFileSync(p, JSON.stringify({ 'cursor::session': { auth_mode: 'oauth', email: 'ada@example.com' } }));
    const r = evaluate(p);
    assert.equal(r.ready, true);
    assert.equal(r.auth_mode, 'cli_login');
  });

  it('a file without the session → unknown, so a re-check still tries a run', () => {
    const r = evaluate(configWithoutAuthInfo());
    assert.equal(r.ready, false);
    assert.equal(r.auth_status, 'unknown');
  });

  it('no config at all → unknown, not a definitive "no credentials"', () => {
    const r = evaluate(path.join(tmpDir, 'missing.json'));
    assert.equal(r.ready, false);
    assert.equal(r.auth_status, 'unknown');
  });
});

describe('Cursor readiness — asking the CLI', () => {
  it('declares the status check the desktop app already uses', () => {
    // `whoami` is what both grok and cursor-agent answer ("Not logged in" /
    // "Logged in as …"); grok has no `status`.
    assert.deepEqual(cursor.check_ready.status_args, ['whoami']);
    assert.match('Not logged in', new RegExp(cursor.check_ready.logged_out_pattern, 'i'));
  });

  it('signed in, but the file has no session → Ready on the CLI\'s word', () => {
    const r = evaluate(configWithoutAuthInfo(), fakeCli('Logged in as ada@example.com'));
    assert.equal(r.ready, true);
    assert.equal(r.auth_mode, 'cli_login');
    assert.equal(r.auth_status, 'ready');
  });

  it('signed in, and the config is somewhere else entirely → Ready', () => {
    // GROK_HOME moves auth.json out of ~/.grok.
    const r = evaluate(path.join(tmpDir, 'missing.json'), fakeCli('Logged in as ada@example.com'));
    assert.equal(r.ready, true);
  });

  it('offline: the CLI still reports the sign-in it holds → Ready', () => {
    const r = evaluate(configWithoutAuthInfo(), fakeCli('Logged in (unable to fetch user details)'));
    assert.equal(r.ready, true);
  });

  it('CLI says "Not logged in" → a definitive no_credentials, not unknown', () => {
    const r = evaluate(configWithoutAuthInfo(), fakeCli('Not logged in'));
    assert.equal(r.ready, false);
    assert.equal(r.auth_status, 'no_credentials');
    assert.match(r.message, /grok login/);
  });

  it('half a sign-in (no refresh token) is not signed in', () => {
    const r = evaluate(configWithoutAuthInfo(), fakeCli('Partially authenticated (missing refresh token)'));
    assert.equal(r.ready, false);
    assert.equal(r.auth_status, 'no_credentials');
  });

  for (const line of [
    'Not signed in',
    'Not authenticated',
    'Unauthenticated: run cursor-agent login',
    'Login required',
    'You are logged out',
    'Signed out',
  ]) {
    it(`CLI says "${line}" → not signed in`, () => {
      const r = evaluate(configWithoutAuthInfo(), fakeCli(line));
      assert.equal(r.ready, false);
      assert.equal(r.auth_status, 'no_credentials');
    });
  }

  it('the status command fails → unknown, never a verdict either way', () => {
    const r = evaluate(configWithoutAuthInfo(), fakeCli('Status check error: keychain is locked', 1));
    assert.equal(r.ready, false);
    assert.equal(r.auth_status, 'unknown');
  });

  it('the session on disk is enough — the CLI is not started for it', () => {
    const p = path.join(tmpDir, 'auth.json');
    fs.writeFileSync(p, JSON.stringify({ 'cursor::session': { auth_mode: 'oauth' } }));
    const inst = new Installer(mockRegistry, tmpDir);
    inst.env.getEffective = () => ({});
    inst._checkLoginStatus = () => { throw new Error('the CLI must not be asked'); };
    const entry = { ...cursor, check_ready: { ...cursor.check_ready, creds_file: p } };
    assert.equal(inst._evaluateReadiness('cursor', entry, fakeCli('Not logged in')).ready, true);
  });

  it('never waits on the CLI where the caller cannot block', () => {
    // The desktop app's main thread: a 1–3s `status` would freeze the window.
    setBlockingProbes(false);
    const r = evaluate(configWithoutAuthInfo(), fakeCli('Logged in as ada@example.com'));
    assert.equal(r.ready, false);
    assert.equal(r.auth_status, 'unknown');
  });

  it('an agent that declares no status check is never run for one', () => {
    const inst = new Installer(mockRegistry, tmpDir);
    const bin = fakeCli('Logged in as ada@example.com');
    assert.equal(inst._checkLoginStatus({ logged_out_pattern: 'not logged in' }, bin), null);
    assert.equal(inst._checkLoginStatus({ status_args: ['status'] }, bin), null);
    assert.equal(
      inst._checkLoginStatus({ status_args: ['status; rm -rf /'], logged_out_pattern: 'x' }, bin),
      null,
    );
  });
});

describe('Cursor readiness — how the status check is started', () => {
  /** _spawnLoginStatus as it runs on `platform`, recording each spawnSync call. */
  function spawnAs(platform, binary, env = {}, args = ['status']) {
    const calls = [];
    const inst = new Installer(mockRegistry, tmpDir);
    inst._spawnSyncForTest = (...a) => { calls.push(a); return { status: 0, stdout: 'Not logged in', stderr: '' }; };
    const saved = Object.getOwnPropertyDescriptor(process, 'platform');
    const savedLocal = process.env.LOCALAPPDATA;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    if (env.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = env.LOCALAPPDATA;
    try {
      inst._spawnLoginStatus(binary, args, `"${binary}" ${args.join(' ')}`);
    } finally {
      Object.defineProperty(process, 'platform', saved);
      if (savedLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = savedLocal;
    }
    return calls;
  }

  it('Windows: starts Cursor\'s node.exe on index.js, no shell, window hidden', () => {
    const version = path.join(tmpDir, 'versions', '2026.10.01-e373342');
    fs.mkdirSync(version, { recursive: true });
    fs.writeFileSync(path.join(version, 'node.exe'), '');
    fs.writeFileSync(path.join(version, 'index.js'), '');
    const bin = path.join(tmpDir, 'cursor-agent.cmd');
    fs.writeFileSync(bin, '@echo off\r\n');
    const [call, ...rest] = spawnAs('win32', bin);
    assert.equal(rest.length, 0);
    assert.equal(call[0], path.join(version, 'node.exe'));
    assert.deepEqual(call[1], [path.join(version, 'index.js'), 'status']);
    assert.equal(call[2].shell, false);
    assert.equal(call[2].windowsHide, true);
    assert.equal(call[2].env.CURSOR_INVOKED_AS, 'cursor-agent.cmd');
  });

  it('Windows: a launcher with no node.exe to find keeps today\'s command line', () => {
    const bin = path.join(tmpDir, 'cursor-agent.cmd');
    fs.writeFileSync(bin, '@echo off\r\n');
    const [call] = spawnAs('win32', bin);
    assert.equal(call[0], `"${bin}" status`);
    assert.equal(call[1].shell, true);
  });

  for (const file of ['step.exe', 'step.cmd']) {
    it(`Windows: checking ${file} does not run an installed Cursor instead`, () => {
      const localAppData = path.join(tmpDir, 'Local');
      const cursorRoot = path.join(localAppData, 'cursor-agent');
      fs.mkdirSync(cursorRoot, { recursive: true });
      fs.writeFileSync(path.join(cursorRoot, 'node.exe'), '');
      fs.writeFileSync(path.join(cursorRoot, 'index.js'), '');
      const bin = path.join(tmpDir, file);
      const [call, ...rest] = spawnAs('win32', bin, { LOCALAPPDATA: localAppData }, ['login', 'status', '--json']);
      assert.equal(rest.length, 0);
      if (file.endsWith('.exe')) {
        // A native executable is started itself, argv as given, no shell.
        assert.equal(call[0], bin);
        assert.deepEqual(call[1], ['login', 'status', '--json']);
        assert.equal(call[2].shell, false);
        assert.equal(call[2].windowsHide, true);
      } else {
        assert.equal(call[0], `"${bin}" login status --json`);
        assert.equal(call[1].shell, true);
        assert.equal(call[1].windowsHide, true);
      }
    });
  }

  it('Windows: a relocated Cursor launcher can still use its default install root', () => {
    const localAppData = path.join(tmpDir, 'Local');
    const cursorRoot = path.join(localAppData, 'cursor-agent');
    fs.mkdirSync(cursorRoot, { recursive: true });
    fs.writeFileSync(path.join(cursorRoot, 'node.exe'), '');
    fs.writeFileSync(path.join(cursorRoot, 'index.js'), '');
    const bin = path.join(tmpDir, 'cursor-agent.cmd');
    const [call] = spawnAs('win32', bin, { LOCALAPPDATA: localAppData });
    assert.equal(call[0], path.join(cursorRoot, 'node.exe'));
    assert.deepEqual(call[1], [path.join(cursorRoot, 'index.js'), 'status']);
    assert.equal(call[2].shell, false);
  });

  it('Windows: runs grok.exe itself, no shell, never the legacy CLI\'s node', () => {
    // A cursor-agent install beside it must not be started in grok's place.
    const legacy = path.join(tmpDir, 'cursor-agent', 'versions', '2026.10.01-e373342');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'node.exe'), '');
    fs.writeFileSync(path.join(legacy, 'index.js'), '');
    const bin = path.join(tmpDir, 'grok.exe');
    fs.writeFileSync(bin, '');
    const [call, ...rest] = spawnAs('win32', bin, { LOCALAPPDATA: tmpDir });
    assert.equal(rest.length, 0);
    assert.equal(call[0], bin);
    assert.deepEqual(call[1], ['status']);
    assert.equal(call[2].shell, false);
  });

  it('elsewhere: runs the binary with its args, no shell', () => {
    const bin = fakeCli('Not logged in');
    const [call] = spawnAs('linux', bin);
    assert.equal(call[0], bin);
    assert.deepEqual(call[1], ['status']);
    assert.equal(call[2].shell, false);
  });
});

describe('loginVerdict', () => {
  const signedOut = { logged_out_pattern: 'not logged in|logged out' };
  const signedIn = { logged_in_pattern: 'logged in as' };

  it('a signed-out pattern: match → false, clean run without it → true', () => {
    assert.equal(loginVerdict(signedOut, 'Not logged in\n', 0), false);
    assert.equal(loginVerdict(signedOut, 'Logged in as ada@example.com\n', 0), true);
  });

  it('a signed-in pattern: match → true, clean run without it → false', () => {
    assert.equal(loginVerdict(signedIn, 'Logged in as ada@example.com\n', 0), true);
    assert.equal(loginVerdict(signedIn, 'no account\n', 0), false);
  });

  it('no output, or a failed run that matched nothing → null', () => {
    assert.equal(loginVerdict(signedOut, '', 0), null);
    assert.equal(loginVerdict(signedOut, 'command not found', 127), null);
    assert.equal(loginVerdict(signedOut, 'boom', null), null);
  });

  it('a match counts even when the CLI exits non-zero', () => {
    assert.equal(loginVerdict(signedOut, 'Not logged in', 1), false);
  });

  it('no pattern, or one that does not compile → null', () => {
    assert.equal(loginVerdict({}, 'Logged in', 0), null);
    assert.equal(loginVerdict({ logged_out_pattern: '(' }, 'Logged in', 0), null);
  });
});
