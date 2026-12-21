'use strict';

/**
 * OpenCode readiness when the sign-in is not in auth.json (#765).
 *
 * OpenCode 2.x keeps `opencode auth login` credentials in its own database and
 * never writes ~/.local/share/opencode/auth.json, so a signed-in 2.x user with
 * a model outside the keyless `opencode/` prefix read "Not configured" while
 * the agent replied normally. `opencode auth list --format json` reports the
 * stored connections (opencode 2.4.6:
 * `[{"id","name","connections":[{"type","id","label","method"}]}]`), so the CLI
 * is asked when nothing on disk or in the env answers.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { Installer, clearVersionCache, loginVerdict } = require('../src/installer');
const registry = require('../registry.json');

const mockRegistry = { getEntry: () => null, getResolveRules: () => [] };
const opencode = registry.find((a) => a.name === 'opencode');
const KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_API_KEY'];

let tmpDir;
let savedEnv;

function evaluate({ stdout = '', status = 0, model = '', authFile = null } = {}) {
  const entry = {
    ...opencode,
    check_ready: { ...opencode.check_ready, creds_file: authFile || path.join(tmpDir, 'missing-auth.json') },
  };
  const inst = new Installer(mockRegistry, tmpDir);
  inst.env.getEffective = () => (model ? { LLM_MODEL: model } : {});
  const calls = [];
  inst._spawnSyncForTest = (...a) => { calls.push(a); return { status, stdout, stderr: '' }; };
  const result = inst._evaluateReadiness('opencode', entry, path.join(tmpDir, 'opencode'));
  return { result, calls };
}

const SIGNED_IN = JSON.stringify([
  { id: 'opencode-go', name: 'OpenCode Go', connections: [{ type: 'oauth', id: 'c1', label: 'me', method: 'oauth' }] },
]);
const SIGNED_OUT = JSON.stringify([{ id: 'opencode-go', name: 'OpenCode Go', connections: [] }]);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-opencode-ready-'));
  savedEnv = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  clearVersionCache();
});

afterEach(() => {
  for (const k of KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('OpenCode readiness — asking the CLI', () => {
  it('declares `auth list --format json --standalone` as its status check', () => {
    // Without --standalone, 2.x connects to (and if need be starts) its
    // background service, which then keeps running: `opencode serve --service`
    // was still up 20 minutes after one check (opencode 2.4.6).
    assert.deepEqual(opencode.check_ready.status_args, ['auth', 'list', '--format', 'json', '--standalone']);
  });

  it('a stored connection reads as signed in; an empty list does not', () => {
    assert.equal(loginVerdict(opencode.check_ready, SIGNED_IN, 0), true);
    assert.equal(loginVerdict(opencode.check_ready, SIGNED_OUT, 0), false);
    assert.equal(loginVerdict(opencode.check_ready, '[]', 0), false);
  });

  it('signed in on 2.x with no auth.json and a non-keyless model → Ready', () => {
    const { result, calls } = evaluate({ stdout: SIGNED_IN, model: 'opencode-go/subq-savant-1.4-free' });
    assert.equal(result.ready, true);
    assert.equal(result.auth_mode, 'cli_login');
    // argv without a shell, or one command line through it (Windows, where the
    // stand-in binary is no .exe).
    const [file, args] = calls[0];
    const commandLine = Array.isArray(args) ? args.join(' ') : String(file);
    assert.match(commandLine, /auth list --format json --standalone/);
  });

  it('no connections → still Not configured', () => {
    const { result } = evaluate({ stdout: SIGNED_OUT, model: 'opencode-go/x' });
    assert.equal(result.ready, false);
    assert.equal(result.auth_status, 'no_credentials');
  });

  it('a 1.x CLI that rejects the flag leaves the verdict as it was', () => {
    const { result } = evaluate({ stdout: 'Unknown argument: format', status: 1 });
    assert.equal(result.ready, false);
    assert.equal(result.auth_status, 'no_credentials');
  });

  it('an auth.json with a provider is still enough, without running the CLI', () => {
    const authFile = path.join(tmpDir, 'auth.json');
    fs.writeFileSync(authFile, JSON.stringify({ anthropic: { type: 'oauth' } }));
    const { result, calls } = evaluate({ authFile });
    assert.equal(result.ready, true);
    assert.equal(calls.length, 0);
  });
});
