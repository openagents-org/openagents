'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { readProbe, writeProbe, clearProbes } = require('../src/probe-cache');
const { Installer, clearVersionCache } = require('../src/installer');
const { setBlockingProbes } = require('../src/probe-mode');

const IS_WINDOWS = process.platform === 'win32';

describe('Probe answers shared between processes', () => {
  let dir;
  let previous;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-probes-'));
    previous = process.env.OPENAGENTS_PROBE_CACHE_DIR;
    process.env.OPENAGENTS_PROBE_CACHE_DIR = path.join(dir, 'cache');
    setBlockingProbes(true);
  });
  after(() => {
    if (previous === undefined) delete process.env.OPENAGENTS_PROBE_CACHE_DIR;
    else process.env.OPENAGENTS_PROBE_CACHE_DIR = previous;
    setBlockingProbes(null);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  beforeEach(() => clearProbes());

  it('returns what was stored, per kind and key', () => {
    writeProbe('thing', 'a', ['x']);
    writeProbe('thing', 'b', 'y');
    assert.deepEqual(readProbe('thing', 'a'), ['x']);
    assert.equal(readProbe('thing', 'b'), 'y');
    assert.equal(readProbe('thing', 'c'), undefined);
    assert.equal(readProbe('other', 'a'), undefined);
  });

  it('drops an answer that is too old or stored for another signature', () => {
    writeProbe('thing', 'a', 'v1', { sig: 'file:1:1' });
    assert.equal(readProbe('thing', 'a', { sig: 'file:1:1', maxAgeMs: 60000 }), 'v1');
    assert.equal(readProbe('thing', 'a', { sig: 'file:2:2', maxAgeMs: 60000 }), undefined);
    const file = path.join(process.env.OPENAGENTS_PROBE_CACHE_DIR, fs.readdirSync(process.env.OPENAGENTS_PROBE_CACHE_DIR)[0]);
    const entry = JSON.parse(fs.readFileSync(file, 'utf-8'));
    fs.writeFileSync(file, JSON.stringify({ ...entry, at: Date.now() - 120000 }));
    assert.equal(readProbe('thing', 'a', { sig: 'file:1:1', maxAgeMs: 60000 }), undefined);
  });

  it('a corrupt file reads as no answer', () => {
    writeProbe('thing', 'a', 'v1');
    const file = path.join(process.env.OPENAGENTS_PROBE_CACHE_DIR, fs.readdirSync(process.env.OPENAGENTS_PROBE_CACHE_DIR)[0]);
    fs.writeFileSync(file, '{not json');
    assert.equal(readProbe('thing', 'a'), undefined);
  });

  it('runs --version once while the binary is unchanged, again when it changes', () => {
    if (IS_WINDOWS) return;
    // A CLI that counts its own runs. The in-memory cache is cleared between
    // checks, which is what a fresh `agn runtimes` child starts with.
    const runs = path.join(dir, 'version-runs.txt');
    const bin = path.join(dir, 'fake-cli');
    const write = (version) => {
      fs.writeFileSync(bin, `#!/bin/sh\necho run >> "${runs}"\necho "${version}"\n`);
      fs.chmodSync(bin, 0o755);
    };
    const count = () => fs.readFileSync(runs, 'utf-8').trim().split('\n').length;
    const detect = () => {
      // Forget this process's answers only, as a new process would.
      const stored = fs.readdirSync(process.env.OPENAGENTS_PROBE_CACHE_DIR)
        .map((n) => [n, fs.readFileSync(path.join(process.env.OPENAGENTS_PROBE_CACHE_DIR, n))]);
      clearVersionCache();
      for (const [n, data] of stored) fs.writeFileSync(path.join(process.env.OPENAGENTS_PROBE_CACHE_DIR, n), data);
      return Installer.prototype._detectVersion.call({}, bin, `"${bin}" --version`);
    };
    fs.mkdirSync(process.env.OPENAGENTS_PROBE_CACHE_DIR, { recursive: true });

    write('1.2.3');
    assert.equal(detect(), '1.2.3');
    assert.equal(detect(), '1.2.3');
    assert.equal(detect(), '1.2.3');
    assert.equal(count(), 1);

    // An update replaces the file: a new size is a new signature.
    write('1.2.40');
    assert.equal(detect(), '1.2.40');
    assert.equal(count(), 2);

    // Install/uninstall forgets the shared answers too.
    clearVersionCache();
    assert.equal(Installer.prototype._detectVersion.call({}, bin, `"${bin}" --version`), '1.2.40');
    assert.equal(count(), 3);
  });
});
