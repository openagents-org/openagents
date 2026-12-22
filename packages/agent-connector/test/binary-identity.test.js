'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  identityOf,
  expandDir,
  ownInstallDirs,
  findOwnInstall,
  versionOutputMatches,
  verifyBinary,
  clearIdentityCache,
  VERDICT_TTL_MS,
  UNKNOWN_TTL_MS,
} = require('../src/binary-identity');
const { setBlockingProbes } = require('../src/probe-mode');
const { Installer } = require('../src/installer');

const STEP = require('../../../registry/step-code.json');
const identify = STEP.install.identify;
const SMALLSTEP = 'Smallstep CLI/0.28.7 (linux/amd64)\nRelease Date: 2025-07-14 22:01 UTC\n';

describe('binary identity — the registry option', () => {
  it('is opted into by step-code alone', () => {
    const catalog = require('../registry.json');
    assert.deepEqual(catalog.filter((e) => identityOf(e)).map((e) => e.name), ['step-code']);
    assert.equal(identityOf({ install: { binary: 'x' } }), null);
    assert.equal(identityOf(null), null);
  });

  it("expands ~ and variables, skipping a variable that is unset", () => {
    const home = path.resolve('/home/u');
    assert.equal(expandDir('~/.stepcode/bin', {}, home), path.join(home, '.stepcode', 'bin'));
    assert.equal(expandDir('$STEP_INSTALL_DIR', { STEP_INSTALL_DIR: '/opt/step' }, home), path.resolve('/opt/step'));
    assert.equal(expandDir('${STEP_HOME}/bin', { STEP_HOME: '/opt/h' }, home), path.resolve('/opt/h/bin'));
    assert.equal(expandDir('$STEP_INSTALL_DIR', {}, home), null);
    assert.deepEqual(ownInstallDirs(identify, { env: {}, home }), [path.join(home, '.stepcode', 'bin')]);
  });

  it("finds the installer's own copy, the custom dir first, .exe on Windows", () => {
    const home = path.resolve('/home/u');
    const files = new Set([path.join(home, '.stepcode', 'bin', 'step'), path.join(path.resolve('/opt/step'), 'step')]);
    const isFile = (p) => files.has(p);
    assert.equal(findOwnInstall(identify, 'step', { env: {}, home, platform: 'linux', isFile }), path.join(home, '.stepcode', 'bin', 'step'));
    assert.equal(findOwnInstall(identify, 'step', { env: { STEP_INSTALL_DIR: '/opt/step' }, home, platform: 'linux', isFile }), path.join(path.resolve('/opt/step'), 'step'));
    const exe = path.join(home, '.stepcode', 'bin', 'step.exe');
    assert.equal(findOwnInstall(identify, 'step', { env: {}, home, platform: 'win32', isFile: (p) => p === exe }), exe);
    assert.equal(findOwnInstall(identify, 'step', { env: {}, home, platform: 'linux', isFile: () => false }), null);
  });

  it("tells Step Code's version output from Smallstep's", () => {
    assert.equal(versionOutputMatches(identify, '0.1.5\n'), true);
    assert.equal(versionOutputMatches(identify, SMALLSTEP), false);
    assert.equal(versionOutputMatches(identify, ''), null);
    assert.equal(versionOutputMatches({}, '0.1.5'), null);
  });
});

describe('binary identity — verifying a binary', () => {
  let dir;
  beforeEach(() => {
    clearIdentityCache();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-identity-'));
  });

  it('asks once per file version, and again once the file changes', () => {
    const bin = path.join(dir, 'step');
    fs.writeFileSync(bin, 'a');
    let calls = 0;
    const run = () => { calls++; return SMALLSTEP; };
    assert.equal(verifyBinary(identify, bin, { run }), false);
    assert.equal(verifyBinary(identify, bin, { run }), false);
    assert.equal(calls, 1);
    fs.writeFileSync(bin, 'a longer file');
    assert.equal(verifyBinary(identify, bin, { run: () => { calls++; return '0.1.5'; } }), true);
    assert.equal(calls, 2);
  });

  afterEach(() => setBlockingProbes(null));

  it('asks once across detection passes in different processes', () => {
    // Each `agn runtimes` child starts with nothing in memory: the answer has
    // to come from the shared cache, or every pass starts the binary again.
    const bin = path.join(dir, 'step');
    fs.writeFileSync(bin, 'a');
    let calls = 0;
    const run = () => { calls++; return SMALLSTEP; };
    assert.equal(verifyBinary(identify, bin, { run }), false);
    clearIdentityCache({ memoryOnly: true });
    assert.equal(verifyBinary(identify, bin, { run }), false);
    assert.equal(calls, 1);
  });

  it('runs a `step` on PATH once over two detection passes', { skip: process.platform === 'win32' }, () => {
    // The path the installer takes, with a real process: no copy in Step
    // Code's own dir, a stand-in for Smallstep's `step` found elsewhere, which
    // records each time it is started.
    const bin = path.join(dir, 'step');
    const started = path.join(dir, 'started');
    fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${started}"\necho "Smallstep CLI/0.28.7 (linux/amd64)"\n`, { mode: 0o755 });
    const savedDir = process.env.STEP_INSTALL_DIR;
    const savedHome = process.env.HOME;
    delete process.env.STEP_INSTALL_DIR;
    process.env.HOME = path.join(dir, 'home');
    const pass = () => {
      const inst = new Installer({ getEntry: () => STEP }, dir);
      inst._lookupBinary = () => bin;
      return inst._whichBinary('step-code');
    };
    try {
      assert.equal(pass(), null);
      // The next pass is another process: nothing in memory.
      clearIdentityCache({ memoryOnly: true });
      assert.equal(pass(), null);
      assert.equal(pass(), null);
      assert.equal(fs.readFileSync(started, 'utf-8').trim().split('\n').length, 1);
    } finally {
      if (savedDir === undefined) delete process.env.STEP_INSTALL_DIR; else process.env.STEP_INSTALL_DIR = savedDir;
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    }
  });

  it('does not retry "could not tell" until its shorter lifetime is over', () => {
    const bin = path.join(dir, 'step');
    fs.writeFileSync(bin, 'a');
    let calls = 0;
    const hung = () => { calls++; return ''; };
    const t0 = Date.now();
    assert.equal(verifyBinary(identify, bin, { run: hung, now: t0 }), null);
    assert.equal(verifyBinary(identify, bin, { run: hung, now: t0 + 1000 }), null);
    clearIdentityCache({ memoryOnly: true });
    assert.equal(verifyBinary(identify, bin, { run: hung, now: t0 + UNKNOWN_TTL_MS - 1000 }), null);
    assert.equal(calls, 1);
    // Past it, the binary gets another chance; a real answer then lasts longer.
    assert.ok(UNKNOWN_TTL_MS < VERDICT_TTL_MS);
    assert.equal(verifyBinary(identify, bin, { run: () => { calls++; return '0.1.5'; }, now: t0 + UNKNOWN_TTL_MS + 1000 }), true);
    assert.equal(calls, 2);
    assert.equal(verifyBinary(identify, bin, { run: hung, now: t0 + 2 * UNKNOWN_TTL_MS + 2000 }), true);
    assert.equal(calls, 2);
  });

  it('starts nothing where the thread must not wait, and answers from the cache', () => {
    const bin = path.join(dir, 'step');
    fs.writeFileSync(bin, 'a');
    let calls = 0;
    const run = () => { calls++; return SMALLSTEP; };
    setBlockingProbes(false);
    assert.equal(verifyBinary(identify, bin, { run }), null);
    assert.equal(verifyBinary(identify, bin, { run }), null);
    assert.equal(calls, 0);
    // Once a process that may wait has asked, the answer is there to read.
    setBlockingProbes(true);
    assert.equal(verifyBinary(identify, bin, { run }), false);
    clearIdentityCache({ memoryOnly: true });
    setBlockingProbes(false);
    assert.equal(verifyBinary(identify, bin, { run }), false);
    assert.equal(calls, 1);
  });

  it('cannot tell when the binary will not run or is gone', () => {
    const bin = path.join(dir, 'step');
    fs.writeFileSync(bin, 'a');
    assert.equal(verifyBinary(identify, bin, { run: () => '' }), null);
    assert.equal(verifyBinary(identify, path.join(dir, 'missing'), { run: () => '0.1.5' }), null);
    assert.equal(verifyBinary(null, bin, { run: () => SMALLSTEP }), null);
  });
});
