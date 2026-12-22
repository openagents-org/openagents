'use strict';

/**
 * A CLI that is found but does not start: its npm launcher is on PATH, the
 * native program it starts is not on disk.
 *
 * Pilot user, 2026-12-02 (macOS arm64, nvm Node 24.15). Their own
 * @openai/codex 0.132 read as installed, the Codex agent was connected to it,
 * and every message failed with
 *   Error: spawn /Users/…/.nvm/versions/node/v24.15.0/lib/node_modules/
 *   @openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/
 *   aarch64-apple-darwin/codex/codex ENOENT
 * codex up to 0.132 spawns vendor/<triple>/codex/codex without checking it is
 * there (0.133+ says "Missing optional dependency" instead), and a build from
 * 0.138 on keeps the program in vendor/<triple>/bin/, so an old launcher over a
 * newer build fails the same way.
 *
 * Run: node --test test/broken-native-cli.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const { Installer, coreCliPath } = require('../src/installer');
const { classifyFailure, CODE } = require('../src/probe');
const CodexAdapter = require('../src/adapters/codex');

const INSTALLER = path.join(__dirname, '..', 'src', 'installer.js');

const MAC_ENOENT = [
  'node:internal/child_process:420',
  'Error: spawn /Users/someone/.nvm/versions/node/v24.15.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/codex/codex ENOENT',
  '    at ChildProcess._handle.onexit (node:internal/child_process:285:19)',
  '    at onErrorNT (node:internal/child_process:483:16)',
  "  errno: -2, code: 'ENOENT',",
].join('\n');
const WIN_ENOENT = 'Error: spawn C:\\Users\\First Last\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe ENOENT';

const registry = {
  getEntry: (name) => {
    if (name === 'codex') {
      return { name: 'codex', label: 'Codex', install: { binary: 'codex', macos: 'npm install -g @openai/codex', linux: 'npm install -g @openai/codex', windows: 'npm install -g @openai/codex' } };
    }
    if (name === 'plain') {
      return { name: 'plain', label: 'Plain', install: { binary: 'plain', macos: 'npm install -g plain-cli', linux: 'npm install -g plain-cli', windows: 'npm install -g plain-cli' } };
    }
    return null;
  },
  getResolveRules: () => [],
};

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-broken-cli-')); });
afterEach(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

describe('probe — an old codex spawning a program that is not there', () => {
  it('reads it as an incomplete install, on macOS and with a space in a Windows path', () => {
    assert.equal(classifyFailure(MAC_ENOENT, {}), CODE.INSTALL_INCOMPLETE);
    assert.equal(classifyFailure(WIN_ENOENT, {}), CODE.INSTALL_INCOMPLETE);
  });

  it('leaves other spawn failures alone', () => {
    assert.equal(classifyFailure('Error: spawn git ENOENT', {}), CODE.CLI_ERROR);
  });
});

describe('Installer.verifyCli — does the CLI start', () => {
  function installer(answer, binary = '/u/.nvm/bin/codex') {
    const inst = new Installer(registry, tmp);
    const calls = [];
    inst._adapterBinaryForTest = () => binary;
    inst._execForTest = (cmd, opts, cb) => { calls.push({ cmd, timeout: opts.timeout, env: opts.env }); setImmediate(() => answer(cb)); };
    return { inst, calls };
  }

  it('runs the version command, uncached, and reads the version', async () => {
    const { inst, calls } = installer((cb) => cb(null, 'codex-cli 0.173.0\n', ''));
    const r = await inst.verifyCli('codex');
    assert.deepEqual(r, { ok: true, checked: true, binary: '/u/.nvm/bin/codex', version: '0.173.0', code: null, detail: '' });
    await inst.verifyCli('codex');
    assert.equal(calls.length, 2, 'asked again, not answered from a cache');
    // Started as the Codex adapter starts it, not through a shell.
    assert.deepEqual(calls[0].cmd, { file: '/u/.nvm/bin/codex', argv: ['--version'], shell: false, windowsVerbatimArguments: false });
  });

  it('says the native build is missing, quoting the line that says so', async () => {
    const { inst } = installer((cb) => cb(Object.assign(new Error('Command failed'), { code: 1 }), '', MAC_ENOENT));
    const r = await inst.verifyCli('codex');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'install_incomplete');
    assert.match(r.detail, /^Error: spawn \/Users\/someone\/.*\/codex\/codex ENOENT$/);
  });

  it('says it does not start when the CLI, or the program it starts, cannot be spawned', async () => {
    for (const code of ['ENOENT', 'EACCES']) {
      const { inst } = installer((cb) => cb(Object.assign(new Error(`spawn /u/.nvm/bin/codex ${code}`), { code }), '', ''));
      const r = await inst.verifyCli('codex');
      assert.equal(r.ok, false, code);
      assert.equal(r.code, 'cli_error');
      assert.equal(r.detail, `spawn /u/.nvm/bin/codex ${code}`);
    }
    const { inst } = installer((cb) => cb(Object.assign(new Error('Command failed'), { code: 1 }), '',
      'Error: spawn /u/.local/share/claude/versions/2.1.319/claude EACCES\n    at ChildProcess._handle.onexit (node:internal/child_process:285:19)'));
    const r = await inst.verifyCli('codex');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'cli_error');
    assert.match(r.detail, /^Error: spawn .*claude EACCES$/);
  });

  it('does not decide anything when the version command ran and exited non-zero for another reason', async () => {
    const said = [
      'Segmentation fault',
      'Error: failed to parse /u/.codex/config.toml: invalid type at line 3',
      'Error: spawn git ENOENT',
    ];
    for (const text of said) {
      const { inst } = installer((cb) => cb(Object.assign(new Error('Command failed'), { code: 1 }), '', text));
      const r = await inst.verifyCli('codex');
      assert.equal(r.ok, null, text);
      assert.equal(r.code, null);
      assert.equal(r.detail, `exited with code 1: ${text}`);
    }
    const { inst } = installer((cb) => cb(Object.assign(new Error('Command failed'), { code: null, signal: 'SIGKILL' }), '', ''));
    assert.equal((await inst.verifyCli('codex')).detail, 'stopped by SIGKILL');
  });

  it('does not decide anything when the CLI did not answer in time', async () => {
    const { inst } = installer((cb) => cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', ''));
    const r = await inst.verifyCli('codex');
    assert.equal(r.ok, null);
    assert.equal(r.code, null);
  });

  it('says not installed when there is no CLI at all', async () => {
    const { inst, calls } = installer(() => { throw new Error('must not run'); }, null);
    const r = await inst.verifyCli('codex');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'not_installed');
    assert.equal(calls.length, 0);
  });

  it('checks the copy the adapter will run, not the launcher\'s own find', async () => {
    const { inst, calls } = installer((cb) => cb(null, 'codex-cli 0.173.0', ''), '/adapter/picks/codex');
    inst._whichBinary = () => '/launcher/finds/codex';
    const r = await inst.verifyCli('codex');
    assert.equal(r.binary, '/adapter/picks/codex');
    assert.equal(calls[0].cmd.file, '/adapter/picks/codex');
  });

  it('checks exactly the copy it is given', async () => {
    const { inst, calls } = installer((cb) => cb(null, 'codex-cli 0.173.0', ''), '/adapter/picks/codex');
    const r = await inst.verifyCli('codex', { binary: '/just/installed/codex' });
    assert.equal(r.binary, '/just/installed/codex');
    assert.equal(calls[0].cmd.file, '/just/installed/codex');
  });

  it('runs it, in the daemon or an agn it started, in this process\'s environment with the type\'s saved settings over it', async () => {
    const { inst, calls } = installer((cb) => cb(null, 'codex-cli 0.173.0', ''));
    inst.env.getForAgent = (type) => (type === 'codex' ? { CODEX_MODEL: 'gpt-5.5' } : {});
    await inst.verifyCli('codex');
    // A copy of process.env keeps Windows' own spelling of the key, `Path`.
    const pathKey = Object.keys(calls[0].env).find((k) => k.toUpperCase() === 'PATH');
    assert.equal(calls[0].env[pathKey], process.env.PATH);
    assert.equal(calls[0].env.CODEX_MODEL, 'gpt-5.5');
  });

  it('falls back to the launcher\'s find only for an adapter with no lookup of its own', async () => {
    const { inst } = installer((cb) => cb(null, '1.0.0', ''));
    inst._adapterBinaryForTest = () => undefined;
    inst._whichBinary = () => '/launcher/finds/codex';
    assert.equal((await inst.verifyCli('codex')).binary, '/launcher/finds/codex');
  });

  it('runs nothing for an agent whose package has no native build', async () => {
    const { inst, calls } = installer(() => { throw new Error('must not run'); });
    const r = await inst.verifyCli('plain');
    assert.equal(r.ok, true);
    assert.equal(r.checked, false);
    assert.equal(calls.length, 0);
  });
});

/**
 * Run `body` in a child whose HOME is `tmp` (paths.js reads HOME once at
 * load), with an Installer for codex. `body` has: inst, prefix, fs, path.
 */
function inChild(body) {
  const script = `
    const fs = require('fs'), path = require('path'), cp = require('child_process');
    const { EventEmitter } = require('events');
    const { Installer } = require(${JSON.stringify(INSTALLER)});
    const CMD = 'npm install -g @openai/codex';
    const registry = { getEntry: (n) => (n === 'codex'
      ? { name: 'codex', label: 'Codex', install: { binary: 'codex', macos: CMD, linux: CMD, windows: CMD } }
      : null) };
    const cfg = path.join(process.env.HOME, '.openagents');
    const inst = new Installer(registry, cfg);
    const prefix = path.join(cfg, 'runtimes', 'codex');
    const BROKEN = { ok: false, checked: true, binary: 'x', version: null, code: 'install_incomplete', detail: 'Error: spawn …/codex/codex ENOENT' };
    (async () => { ${body} })().then(
      (v) => process.stdout.write(JSON.stringify(v)),
      (e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); },
    );
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    encoding: 'utf-8',
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp },
  });
  return JSON.parse(out);
}

describe('Installer.repairStreaming — a fresh managed copy', () => {
  it('clears the runtime prefix, installs latest there, and checks it starts', () => {
    const r = inChild(`
      // A broken copy of the same version: npm alone would leave it as it is.
      const nested = path.join(prefix, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-darwin-arm64');
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, 'package.json'), '{}');
      fs.writeFileSync(path.join(prefix, 'package.json'), JSON.stringify({ dependencies: { '@openai/codex': '^0.132.0' } }));
      fs.writeFileSync(path.join(prefix, 'package-lock.json'), '{}');
      const seen = {};
      inst.installStreaming = async (type, onData, opts) => {
        seen.install = { type, opts, nodeModules: fs.existsSync(path.join(prefix, 'node_modules')), lock: fs.existsSync(path.join(prefix, 'package-lock.json')) };
        return { success: true };
      };
      inst.verifyCli = async () => (seen.install
        ? { ok: true, checked: true, binary: path.join(prefix, 'node_modules', '.bin', 'codex'), version: '0.173.0', code: null, detail: '' }
        : BROKEN);
      let out = '';
      const res = await inst.repairStreaming('codex', (d) => { out += d; });
      return { res, seen, out, pkgJson: fs.existsSync(path.join(prefix, 'package.json')) };
    `);
    assert.equal(r.res.success, true);
    assert.equal(r.res.version, '0.173.0');
    assert.deepEqual(r.seen.install.opts, { spec: 'latest' });
    assert.equal(r.seen.install.nodeModules, false, 'the broken copy was gone before npm ran');
    assert.equal(r.seen.install.lock, false);
    assert.equal(r.pkgJson, true, 'the saved dependencies stay');
    assert.match(r.out, /Codex 0\.173\.0 starts/);
  });

  it('installs the version the registry pins, not latest, for an agent held at one', () => {
    const r = inChild(`
      const PINNED = 'npm install -g opencode-ai@1.19.6';
      registry.getEntry = (n) => (n === 'opencode'
        ? { name: 'opencode', label: 'OpenCode', install: { binary: 'opencode', macos: PINNED, linux: PINNED, windows: PINNED } }
        : null);
      let opts = null;
      inst.installStreaming = async (type, onData, o) => { opts = o; return { success: true }; };
      inst.verifyCli = async () => (opts
        ? { ok: true, checked: true, binary: 'x', version: '1.19.6', code: null, detail: '' }
        : BROKEN);
      await inst.repairStreaming('opencode');
      return { opts };
    `);
    assert.deepEqual(r.opts, { spec: '1.19.6' });
  });

  it('fails with the reason when the new copy does not start either', () => {
    const r = inChild(`
      inst.installStreaming = async () => ({ success: true });
      inst.verifyCli = async () => ({ ok: false, checked: true, binary: 'x', version: null, code: 'cli_error', detail: 'Killed: 9' });
      try { await inst.repairStreaming('codex'); return { thrown: null }; } catch (e) { return { thrown: e.message }; }
    `);
    assert.match(r.thrown, /Codex was installed again, but it still does not start: Killed: 9/);
  });

  it("passes the version asked for to npm in place of the registry command's bare package", () => {
    const r = inChild(`
      inst._holdBackForNode = async (args) => args;
      inst.finishNpmInstall = async () => null;
      const argv = [];
      cp.spawn = (file, args) => {
        argv.push(...(args || []), String(file));
        const proc = new EventEmitter();
        const mk = () => { const e = new EventEmitter(); e.setEncoding = () => {}; return e; };
        proc.stdout = mk(); proc.stderr = mk(); proc.pid = 1;
        setImmediate(() => proc.emit('close', 0));
        return proc;
      };
      await inst.installStreaming('codex', null, { spec: 'latest' });
      return { argv: argv.join(' ') };
    `);
    assert.match(r.argv, /@openai\/codex@latest/);
    assert.doesNotMatch(r.argv, /@openai\/codex(?!@latest)(\s|$)/);
  });
});

describe('Codex — a CLI whose program is missing', () => {
  function fakeAdapter(results, { threads = {} } = {}) {
    const sent = [];
    const spawned = [];
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      agentEnv: {},
      workspaceModel: null,
      _directModel: '',
      _directApiKey: '',
      _directBaseUrl: '',
      _codexBin: '/u/.nvm/bin/codex',
      _channelThreads: { ...threads },
      workingDir: '',
      _buildSystemContext: () => 'system context',
      // The owner's prompt starts with the workspace reference; its text does
      // not matter to which Codex the turn runs on.
      _buildWorkspaceReference: () => '',
      _log: () => {},
      _saveSessions: () => {},
      _spawnCodex: async (cmd) => { spawned.push(cmd.slice()); return results(cmd[0]); },
      sendResponse: async (channel, content) => { sent.push({ kind: 'response', content }); },
      sendError: async (channel, content) => { sent.push({ kind: 'error', content }); },
      sendStatus: async (channel, content) => { sent.push({ kind: 'status', content }); },
    });
    return { fake, sent, spawned };
  }
  const BROKEN = { responseText: '', exitCode: 1, stderr: MAC_ENOENT, turnStarted: false };

  it('runs the turn on another Codex that starts, keeping the channel\'s thread', async () => {
    const { fake, sent, spawned } = fakeAdapter((bin) => (bin === '/opt/homebrew/bin/codex'
      ? { responseText: 'Done.', exitCode: 0 }
      : BROKEN), { threads: { general: 'thread-1' } });
    fake._codexBinaryCandidates = function* () { yield '/u/.nvm/bin/codex'; yield '/opt/homebrew/bin/codex'; };
    const tried = [];
    fake._codexStarts = async (bin) => { tried.push(bin); return true; };
    await fake._handleViaSubprocess('hi', 'general');
    assert.deepEqual(tried, ['/opt/homebrew/bin/codex'], 'the broken one is not tried again');
    assert.deepEqual(spawned.map((c) => c[0]), ['/u/.nvm/bin/codex', '/opt/homebrew/bin/codex']);
    assert.deepEqual(spawned[1].slice(-2), ['resume', 'thread-1'], 'still resumes the conversation');
    assert.equal(fake._codexBin, '/opt/homebrew/bin/codex');
    assert.equal(fake._channelThreads.general, 'thread-1');
    assert.deepEqual(sent.map((m) => m.kind), ['response']);
  });

  it('says how to fix it when no other Codex starts, and keeps the thread', async () => {
    const { fake, sent, spawned } = fakeAdapter(() => BROKEN, { threads: { general: 'thread-1' } });
    fake._codexBinaryCandidates = function* () { yield '/u/.nvm/bin/codex'; yield '/usr/local/bin/codex'; };
    fake._codexStarts = async () => false;
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(spawned.length, 1, 'not rerun as a stale thread');
    assert.equal(fake._channelThreads.general, 'thread-1');
    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /Codex couldn't run\*\* — the Codex CLI on this device is incomplete/);
    assert.match(sent[0].content, /> Error: spawn \/Users\/someone\/.*\/codex\/codex ENOENT/);
    assert.match(sent[0].content, /Agents → Codex and click Update \(or Reinstall\)/);
    assert.match(sent[0].content, /npm uninstall -g @openai\/codex && npm install -g @openai\/codex@latest/);
  });

  it('does not search the device again for each failing message, until a copy is installed', async () => {
    const { fake, sent, spawned } = fakeAdapter(() => BROKEN);
    let listed = 0;
    fake._codexBinaryCandidates = function* () { listed++; yield '/u/.nvm/bin/codex'; yield '/usr/local/bin/codex'; };
    const tried = [];
    fake._codexStarts = async (bin) => { tried.push(bin); return false; };
    let now = 1_000_000;
    fake._now = () => now;
    let managed = 'none';
    fake._managedCodexSig = () => managed;

    await fake._handleViaSubprocess('hi', 'general');
    assert.deepEqual(tried, ['/usr/local/bin/codex']);
    assert.equal(listed, 1);

    now += 60_000;
    await fake._handleViaSubprocess('hi again', 'general');
    assert.equal(listed, 1, 'the second failure does not list the copies again');
    assert.deepEqual(tried, ['/usr/local/bin/codex'], 'or start any of them');
    assert.equal(spawned.length, 2, 'the turn itself is still tried');
    assert.equal(sent.length, 2);
    assert.match(sent[1].content, /the Codex CLI on this device is incomplete/);

    // OpenAgents installed (or repaired) its copy: searched again at once.
    managed = '/h/.openagents/runtimes/codex/node_modules/@openai/codex/bin/codex.js:7:900:5';
    now += 1000;
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(listed, 2);

    // And again once the answer is a few minutes old.
    now += 60_000;
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(listed, 2);
    now += 3 * 60_000;
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(listed, 3);
    assert.equal(tried.length, 3);
  });

  it('reads codex 0.133+\'s "Missing optional dependency" the same way', async () => {
    const { fake, sent } = fakeAdapter(() => ({
      responseText: '', exitCode: 1, turnStarted: false,
      stderr: 'Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest',
    }));
    fake._codexBinaryCandidates = function* () { yield '/u/.nvm/bin/codex'; };
    fake._codexStarts = async () => { throw new Error('nothing else to try'); };
    await fake._handleViaSubprocess('hi', 'general');
    assert.match(sent[0].content, /the Codex CLI on this device is incomplete/);
  });

  it('is not a missing program once the turn has started, or when codex exited 0', () => {
    assert.equal(CodexAdapter._nativeBuildMissing(BROKEN), true);
    assert.equal(CodexAdapter._nativeBuildMissing({ ...BROKEN, turnStarted: true }), false);
    assert.equal(CodexAdapter._nativeBuildMissing({ ...BROKEN, exitCode: 0 }), false);
    assert.equal(CodexAdapter._nativeBuildMissing({ exitCode: 1, stderr: 'Error: spawn git ENOENT' }), false);
  });

  it('tries one install reached by two paths once', async () => {
    const realDir = path.join(tmp, 'real');
    fs.mkdirSync(realDir);
    const real = path.join(realDir, 'codex.js');
    fs.writeFileSync(real, '');
    // A directory junction, not a file symlink: Windows makes one without
    // admin rights or developer mode (a file symlink there fails with EPERM).
    // Elsewhere the type is ignored and it is a plain directory symlink.
    const linkDir = path.join(tmp, 'link');
    fs.symlinkSync(realDir, linkDir, 'junction');
    const link = path.join(linkDir, 'codex.js');
    const fake = Object.create(CodexAdapter.prototype);
    fake._codexBinaryCandidates = function* () { yield link; yield real; };
    const tried = [];
    fake._codexStarts = async (bin) => { tried.push(bin); return false; };
    assert.equal(await fake._workingCodexBinary('/elsewhere/codex'), null);
    assert.deepEqual(tried, [link]);
  });
});

/**
 * Mac test, 2026-12-03. OpenAgents' own copy was broken and a working codex
 * sat under nvm, yet no other Codex was found. The daemon's PATH lists the
 * runtimes ahead of nvm, and the PATH step stopped at its first hit, which was
 * the broken copy itself.
 */
describe('CodexAdapter.binaryCandidates — every Codex on PATH, for a run whose own is broken', () => {
  const unixOnly = process.platform === 'win32' ? { skip: 'nvm keeps a Unix layout' } : {};

  function exe(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }

  it('lists a copy under nvm after the broken managed one ahead of it on PATH', unixOnly, () => {
    const pkg = path.join(tmp, '.openagents', 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.130.0', bin: { codex: 'bin/codex.js' } }));
    exe(path.join(pkg, 'bin', 'codex.js'));
    const managedBin = path.join(tmp, '.openagents', 'runtimes', 'codex', 'node_modules', '.bin');
    fs.mkdirSync(managedBin, { recursive: true });
    fs.symlinkSync(path.join('..', '@openai', 'codex', 'bin', 'codex.js'), path.join(managedBin, 'codex'));
    const nvmBin = path.join(tmp, '.nvm', 'versions', 'node', 'v24.20.0', 'bin');
    exe(path.join(nvmBin, 'codex'));

    const script = `process.stdout.write(JSON.stringify([...require(${JSON.stringify(path.join(__dirname, '..', 'src', 'adapters', 'codex.js'))}).binaryCandidates()]));`;
    const found = JSON.parse(execFileSync(process.execPath, ['-e', script], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        HOME: tmp,
        NVM_DIR: path.join(tmp, '.nvm'),
        // As the Launcher starts the daemon: its runtimes first.
        PATH: [managedBin, nvmBin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
      },
    }));
    const nvmCodex = path.join(nvmBin, 'codex');
    assert.ok(found.includes(nvmCodex), `nvm's codex is a candidate: ${JSON.stringify(found)}`);
    assert.ok(found.indexOf(path.join(managedBin, 'codex')) < found.indexOf(nvmCodex)
      || found.indexOf(path.join(pkg, 'bin', 'codex.js')) === 0, 'the managed copy still comes first');
    assert.equal(fs.realpathSync(found[0]), fs.realpathSync(path.join(pkg, 'bin', 'codex.js')),
      'findBinary() still takes the managed copy');
  });

  it('runs a turn on that nvm copy, skipping the broken one reached by two paths', unixOnly, async () => {
    const broken = path.join(tmp, '.openagents', 'runtimes', 'codex', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    exe(broken);
    const link = path.join(tmp, '.openagents', 'runtimes', 'codex', 'node_modules', '.bin', 'codex');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(broken, link);
    const nvmCodex = path.join(tmp, '.nvm', 'versions', 'node', 'v24.20.0', 'bin', 'codex');
    exe(nvmCodex);
    const fake = Object.create(CodexAdapter.prototype);
    fake._codexBinaryCandidates = function* () { yield broken; yield link; yield nvmCodex; };
    const tried = [];
    fake._codexStarts = async (bin) => { tried.push(bin); return bin === nvmCodex; };
    assert.equal(await fake._workingCodexBinary(broken), nvmCodex);
    assert.deepEqual(tried, [nvmCodex]);
  });
});

describe('Codex — how to fix a broken copy depends on whose copy it is', () => {
  it('sends the user to the Launcher alone for the copy OpenAgents installed', async () => {
    const sent = [];
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      _codexBin: path.join(os.homedir(), '.openagents', 'runtimes', 'codex', 'node_modules', '.bin', 'codex'),
      sendError: async (channel, content) => { sent.push(content); },
    });
    await fake._sendBrokenInstall('general', { exitCode: 1, stderr: MAC_ENOENT });
    assert.match(sent[0], /Agents → Codex and click Update \(or Reinstall\), then try again/);
    assert.doesNotMatch(sent[0], /npm uninstall -g/, 'a global reinstall does not fix this copy');
  });

  it('also offers the npm commands for the user\'s own copy', async () => {
    const sent = [];
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      _codexBin: '/u/.nvm/versions/node/v24.15.0/bin/codex',
      sendError: async (channel, content) => { sent.push(content); },
    });
    await fake._sendBrokenInstall('general', { exitCode: 1, stderr: MAC_ENOENT });
    assert.match(sent[0], /npm uninstall -g @openai\/codex && npm install -g @openai\/codex@latest/);
  });
});

describe('CodexAdapter.findBinary — the copy OpenAgents installed comes first', () => {
  it('finds it through its package\'s bin when npm made no node_modules/.bin link', () => {
    const script = `
      const fs = require('fs'), path = require('path');
      const pkg = path.join(process.env.HOME, '.openagents', 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
      fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.173.0', bin: { codex: 'bin/codex.js' } }));
      fs.writeFileSync(path.join(pkg, 'bin', 'codex.js'), '');
      const CodexAdapter = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'adapters', 'codex.js'))});
      process.stdout.write(JSON.stringify({ found: CodexAdapter.findBinary(), viaInstaller: require(${JSON.stringify(path.join(__dirname, '..', 'src', 'adapters'))}).CodexAdapter.findBinary() }));
    `;
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
      encoding: 'utf-8', env: { ...process.env, HOME: tmp, USERPROFILE: tmp },
    }));
    const expected = path.join(tmp, '.openagents', 'runtimes', 'codex', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    assert.equal(out.found, expected);
    assert.equal(out.viaInstaller, expected);
  });
});

describe('Installer.finishNpmInstall — a fresh install has to start', () => {
  function planted(check) {
    return inChild(`
      const pkgDir = path.join(prefix, 'node_modules', '@openai', 'codex');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.173.0', bin: { codex: 'bin/codex.js' } }));
      fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'bin', 'codex.js'), '');
      inst._findMissingNativeBuild = () => null;
      inst._findPostinstallStub = () => null;
      const asked = [];
      inst.verifyCli = async (t, opts) => { asked.push(opts && opts.binary); return ${JSON.stringify(check)}; };
      let out = '';
      const problem = await inst.finishNpmInstall('codex', (d) => { out += d; });
      return { problem, out, pkgLeft: fs.existsSync(pkgDir), asked, expected: path.join(pkgDir, 'bin', 'codex.js') };
    `);
  }

  it('fails an install whose CLI does not start, and takes the package back out', () => {
    const r = planted({ ok: false, checked: true, binary: 'x', version: null, code: 'install_incomplete', detail: 'Error: spawn …/codex/codex ENOENT' });
    assert.match(r.problem, /^Codex was installed, but it does not start: Error: spawn …\/codex\/codex ENOENT\. The package was taken back out/);
    assert.equal(r.pkgLeft, false);
    assert.deepEqual(r.asked, [r.expected], 'the copy just installed — through its package bin, no .bin link here');
  });

  it('judges and cleans only the prefix it installed into, not the legacy portable one', () => {
    const r = inChild(`
      const pkgDir = path.join(prefix, 'node_modules', '@openai', 'codex');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.173.0' }));
      // A working copy in the legacy prefix, with its link.
      const legacy = path.join(cfg, 'nodejs', 'node_modules');
      const legacyPkg = path.join(legacy, '@openai', 'codex');
      fs.mkdirSync(path.join(legacyPkg, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(legacyPkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.150.0', bin: { codex: 'bin/codex.js' } }));
      fs.writeFileSync(path.join(legacyPkg, 'bin', 'codex.js'), '');
      fs.mkdirSync(path.join(legacy, '.bin'), { recursive: true });
      fs.writeFileSync(path.join(legacy, '.bin', 'codex'), '');
      inst._findMissingNativeBuild = () => null;
      inst._findPostinstallStub = () => null;
      const asked = [];
      inst.verifyCli = async (t, opts) => { asked.push(opts && opts.binary); return { ok: true, checked: true, binary: 'x', version: '0.150.0', code: null, detail: '' }; };
      const problem = await inst.finishNpmInstall('codex', () => {});
      return { problem, asked, legacyLink: fs.existsSync(path.join(legacy, '.bin', 'codex')), pkgLeft: fs.existsSync(pkgDir) };
    `);
    assert.match(r.problem, /^Codex was installed, but it does not start: no codex in .*runtimes.*codex/);
    assert.deepEqual(r.asked, [], 'the legacy copy was not checked in its place');
    assert.equal(r.legacyLink, true, 'its link was left alone');
    assert.equal(r.pkgLeft, false);
  });

  it('leaves the package to a repair that took over this one\'s lock', () => {
    const r = inChild(`
      const pkgDir = path.join(prefix, 'node_modules', '@openai', 'codex');
      fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.173.0', bin: { codex: 'bin/codex.js' } }));
      fs.writeFileSync(path.join(pkgDir, 'bin', 'codex.js'), '');
      inst._findMissingNativeBuild = () => null;
      inst._findPostinstallStub = () => null;
      inst.verifyCli = async () => BROKEN;
      inst._repairGuards.set('codex', () => false);
      const problem = await inst.finishNpmInstall('codex', () => {});
      return { problem, pkgLeft: fs.existsSync(pkgDir) };
    `);
    assert.match(r.problem, /another reinstall has taken over; left as it is/);
    assert.equal(r.pkgLeft, true);
  });

  it('lets it through when the CLI starts, or did not answer in time', () => {
    for (const ok of [true, null]) {
      const r = planted({ ok, checked: true, binary: 'x', version: null, code: null, detail: '' });
      assert.equal(r.problem, null);
      assert.equal(r.pkgLeft, true);
    }
  });
});

describe('Installer.repairStreaming — only reported fixed when it starts, one at a time', () => {
  it('fails, asking for a retry, when the fresh copy does not answer in time', () => {
    const r = inChild(`
      inst.installStreaming = async () => ({ success: true });
      const timeouts = [];
      inst.verifyCli = async (t, opts) => {
        timeouts.push(opts && opts.timeoutMs);
        return timeouts.length === 1 ? BROKEN : { ok: null, checked: true, binary: 'x', version: null, code: null, detail: 'no answer within 60s' };
      };
      try { await inst.repairStreaming('codex'); return { thrown: null, timeouts }; } catch (e) { return { thrown: e.message, timeouts }; }
    `);
    assert.match(r.thrown, /whether it starts could not be told \(no answer within 60s\), so it is not reported as fixed\. Try again\./);
    assert.deepEqual(r.timeouts, [null, 60000], 'the default wait first, the longer one after the reinstall');
  });

  it('runs one reinstall for two callers in this process', () => {
    const r = inChild(`
      let installs = 0;
      inst.installStreaming = async () => { installs++; await new Promise((res) => setTimeout(res, 30)); return { success: true }; };
      inst.verifyCli = async () => (installs ? { ok: true, checked: true, binary: 'x', version: '0.173.0', code: null, detail: '' } : BROKEN);
      const [a, b] = await Promise.all([inst.repairStreaming('codex'), inst.repairStreaming('codex')]);
      return { installs, a, b, lockLeft: fs.existsSync(path.join(prefix, '.repair.lock')) };
    `);
    assert.equal(r.installs, 1);
    assert.deepEqual(r.a, r.b);
    assert.equal(r.lockLeft, false);
  });

  it('waits for another process\'s reinstall, then installs nothing when that one fixed it', () => {
    const r = inChild(`
      fs.mkdirSync(prefix, { recursive: true });
      const lock = path.join(prefix, '.repair.lock');
      fs.writeFileSync(lock, String(process.ppid));  // a live process holds it
      inst._repairLockPollMs = 10;
      let installs = 0;
      inst.installStreaming = async () => { installs++; return { success: true }; };
      inst.verifyCli = async () => ({ ok: true, checked: true, binary: 'x', version: '0.173.0', code: null, detail: '' });
      setTimeout(() => fs.unlinkSync(lock), 60);
      let out = '';
      const res = await inst.repairStreaming('codex', (d) => { out += d; });
      return { installs, res, out };
    `);
    assert.equal(r.installs, 0);
    assert.equal(r.res.success, true);
    assert.match(r.out, /Another reinstall of Codex is under way; waiting for it to finish/);
  });

  it('checks again on taking the lock, so a late request leaves a copy another repair fixed alone', () => {
    const r = inChild(`
      // Asked for on a failed check made before the other repair finished;
      // by the time it runs, the lock is free and Codex starts.
      const nodeModules = path.join(prefix, 'node_modules', '@openai', 'codex');
      fs.mkdirSync(nodeModules, { recursive: true });
      let installs = 0;
      inst.installStreaming = async () => { installs++; return { success: true }; };
      inst.verifyCli = async () => ({ ok: true, checked: true, binary: 'x', version: '0.173.0', code: null, detail: '' });
      const res = await inst.repairStreaming('codex');
      return { installs, res, kept: fs.existsSync(nodeModules) };
    `);
    assert.equal(r.installs, 0);
    assert.equal(r.res.success, true);
    assert.equal(r.kept, true, 'nothing deleted');
  });

  it('keeps a slow repair\'s lock alive, and takes over one whose holder stopped touching it', () => {
    const r = inChild(`
      fs.mkdirSync(prefix, { recursive: true });
      const lock = path.join(prefix, '.repair.lock');
      inst._repairLockBeatMs = 10;
      let installs = 0, beatSeen = false;
      inst.installStreaming = async () => {
        installs++;
        const old = new Date(Date.now() - 60 * 60 * 1000);
        fs.utimesSync(lock, old, old);
        await new Promise((res) => setTimeout(res, 60));
        beatSeen = Date.now() - fs.statSync(lock).mtimeMs < 10000;
        return { success: true };
      };
      inst.verifyCli = async () => (installs ? { ok: true, checked: true, binary: 'x', version: '0.173.0', code: null, detail: '' } : BROKEN);
      await inst.repairStreaming('codex');

      // A live process (this one's parent) that went quiet forty minutes ago.
      fs.writeFileSync(lock, process.ppid + ' quiet');
      const quiet = new Date(Date.now() - 40 * 60 * 1000);
      fs.utimesSync(lock, quiet, quiet);
      installs = 0;
      const res = await inst.repairStreaming('codex');
      return { beatSeen, installs, res };
    `);
    assert.equal(r.beatSeen, true, 'the holder touched its lock while npm ran');
    assert.equal(r.installs, 1, 'the silent lock was taken over');
    assert.equal(r.res.success, true);
  });

  it('leaves the copy alone, asking for a retry, when the check on taking the lock gets no answer', () => {
    const r = inChild(`
      const nodeModules = path.join(prefix, 'node_modules', '@openai', 'codex');
      fs.mkdirSync(nodeModules, { recursive: true });
      let installs = 0;
      inst.installStreaming = async () => { installs++; return { success: true }; };
      inst.verifyCli = async () => ({ ok: null, checked: true, binary: 'x', version: null, code: null, detail: 'no answer within 30s' });
      try { await inst.repairStreaming('codex'); return { thrown: null }; } catch (e) {
        return { thrown: e.message, installs, kept: fs.existsSync(nodeModules) };
      }
    `);
    assert.match(r.thrown, /could not be checked again \(no answer within 30s\), so it was left as it is\. Try again\./);
    assert.equal(r.installs, 0);
    assert.equal(r.kept, true);
  });

  it('stops without reporting success when its lock was taken over while npm ran', () => {
    const r = inChild(`
      const lock = path.join(prefix, '.repair.lock');
      let installs = 0, checksAfter = 0;
      inst.installStreaming = async () => { installs++; fs.writeFileSync(lock, '424242 taker'); return { success: true }; };
      inst.verifyCli = async () => { if (installs) checksAfter++; return BROKEN; };
      try { await inst.repairStreaming('codex'); return { thrown: null }; } catch (e) {
        return { thrown: e.message, checksAfter, lock: fs.readFileSync(lock, 'utf-8') };
      }
    `);
    assert.match(r.thrown, /Another reinstall of Codex took over while this one was stalled/);
    assert.equal(r.checksAfter, 0, 'nothing judged, nothing cleaned up');
    assert.equal(r.lock, '424242 taker');
  });

  it('leaves a lock that is no longer its own', () => {
    const r = inChild(`
      const lock = path.join(prefix, '.repair.lock');
      let installs = 0;
      inst.installStreaming = async () => {
        installs++;
        // Taken over meanwhile (this one stalled past the limit).
        fs.writeFileSync(lock, '424242 someone-else');
        return { success: true };
      };
      inst.verifyCli = async () => (installs ? { ok: true, checked: true, binary: 'x', version: '0.173.0', code: null, detail: '' } : BROKEN);
      try { await inst.repairStreaming('codex'); } catch {}
      return { lock: fs.existsSync(lock) ? fs.readFileSync(lock, 'utf-8') : null };
    `);
    assert.equal(r.lock, '424242 someone-else');
  });

  it('takes over a lock its process left behind', () => {
    const r = inChild(`
      fs.mkdirSync(prefix, { recursive: true });
      fs.writeFileSync(path.join(prefix, '.repair.lock'), '2147483646 deadbeef');
      let installs = 0;
      inst.installStreaming = async () => { installs++; return { success: true }; };
      inst.verifyCli = async () => (installs ? { ok: true, checked: true, binary: 'x', version: '0.173.0', code: null, detail: '' } : BROKEN);
      const res = await inst.repairStreaming('codex');
      return { installs, res };
    `);
    assert.equal(r.installs, 1);
    assert.equal(r.res.success, true);
  });
});

describe('ClaudeAdapter.findBinary — the copy OpenAgents installed comes first', () => {
  it('finds it through its package\'s bin when npm made no node_modules/.bin link', () => {
    const script = `
      const fs = require('fs'), path = require('path');
      const pkg = path.join(process.env.HOME, '.openagents', 'runtimes', 'claude', 'node_modules', '@anthropic-ai', 'claude-code');
      fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.319', bin: { claude: 'bin/claude.exe' } }));
      fs.writeFileSync(path.join(pkg, 'bin', 'claude.exe'), '');
      const ClaudeAdapter = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'adapters', 'claude.js'))});
      process.stdout.write(JSON.stringify({ found: ClaudeAdapter.findBinary() }));
    `;
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
      encoding: 'utf-8', env: { ...process.env, HOME: tmp, USERPROFILE: tmp },
    }));
    assert.equal(out.found, path.join(tmp, '.openagents', 'runtimes', 'claude', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
  });
});

describe('Installer.verifyCli — run as the daemon runs, when the launcher says how', () => {
  const unixOnly = process.platform === 'win32' ? { skip: 'shell scripts stand in for the CLI' } : {};

  it('runs the check in a child on the daemon\'s Node and environment', unixOnly, async () => {
    const script = path.join(tmp, 'codex-stand-in');
    fs.writeFileSync(script, '#!/bin/sh\necho "codex-cli $FAKE_VERSION"\n', { mode: 0o755 });
    const inst = new Installer(registry, tmp);
    inst.cliRuntime = () => ({ node: process.execPath, env: { ...process.env, HOME: tmp, USERPROFILE: tmp, FAKE_VERSION: '7.7.7' } });
    const r = await inst.verifyCli('codex', { binary: script });
    assert.equal(r.ok, true);
    assert.equal(r.binary, script);
    assert.equal(r.version, '7.7.7', 'the CLI ran in the environment handed over');
  });

  it('finds the CLI in that child too, as the daemon\'s adapter would', unixOnly, async () => {
    const pkg = path.join(tmp, '.openagents', 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.173.0', bin: { codex: 'bin/codex.js' } }));
    fs.writeFileSync(path.join(pkg, 'bin', 'codex.js'), "console.log('codex-cli ' + process.env.FAKE_VERSION);\n");
    const inst = new Installer(registry, tmp);
    inst.cliRuntime = () => ({ node: process.execPath, env: { ...process.env, HOME: tmp, USERPROFILE: tmp, FAKE_VERSION: '8.8.8' } });
    const r = await inst.verifyCli('codex');
    assert.equal(r.binary, path.join(pkg, 'bin', 'codex.js'), 'found under the child\'s HOME, not this process\'s');
    assert.equal(r.version, '8.8.8');
  });

  it('says nothing either way when that child cannot run', async () => {
    const inst = new Installer(registry, tmp);
    inst.cliRuntime = () => ({ node: path.join(tmp, 'no-such-node'), env: process.env });
    const r = await inst.verifyCli('codex');
    assert.equal(r.ok, null);
    assert.match(r.detail, /^the check could not run/);
  });

  it('hands the child the core on disk, not the one inside the desktop app\'s archive', async () => {
    const packaged = path.join('/Applications', 'OpenAgents.app', 'Contents', 'Resources', 'app.asar', 'node_modules', '@openagents-org', 'agent-launcher', 'src');
    const onDisk = path.join('/Applications', 'OpenAgents.app', 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', '@openagents-org', 'agent-launcher', 'src', 'cli.js');
    assert.equal(coreCliPath(packaged), onDisk);
    assert.equal(coreCliPath(path.dirname(onDisk)), onDisk, 'already unpacked: left alone');
    const dev = path.join(__dirname, '..', 'src');
    assert.equal(coreCliPath(dev), path.join(dev, 'cli.js'), 'outside an archive: left alone');
    assert.equal(coreCliPath(), path.join(dev, 'cli.js'));

    const inst = new Installer(registry, tmp);
    inst.cliRuntime = () => ({ node: process.execPath, env: process.env });
    inst._coreSrcDirForTest = packaged;
    let ranWith = null;
    inst._verifyChildForTest = (node, args, opts, cb) => { ranWith = args; cb(null, '{"ok":true,"checked":true}\n', ''); };
    const r = await inst.verifyCli('codex');
    assert.equal(ranWith[0], onDisk);
    assert.equal(r.ok, true);
  });

  it('runs no child for an agent whose package has no native build', async () => {
    const inst = new Installer(registry, tmp);
    let ran = false;
    inst.cliRuntime = () => ({ node: process.execPath, env: process.env });
    inst._verifyChildForTest = () => { ran = true; };
    const r = await inst.verifyCli('plain');
    assert.equal(r.checked, false);
    assert.equal(ran, false);
  });
});
