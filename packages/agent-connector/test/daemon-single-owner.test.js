'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { Daemon } = require('../src/daemon');
const { Config } = require('../src/config');
const { EnvManager } = require('../src/env');
const { Registry } = require('../src/registry');

/**
 * One daemon per device. Two of them each join the workspace as the same
 * agents and each handle the same messages; the one seen in production had
 * been frozen for hours, woke with a stale cursor, restarted answered requests
 * and died mid-turn, leaving the threads on "Working".
 */
describe('Daemon — steps down when another daemon owns the device', () => {
  let tmpDir;
  let other;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-owner-'));
    // A live process that is not us, standing in for the other daemon.
    other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  });

  afterEach(() => {
    try { other.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeDaemon() {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._log = () => {};
    daemon.exits = [];
    daemon._exitProcess = (code) => { daemon.exits.push(code); };
    return daemon;
  }

  it('keeps going while the pid file names this process', () => {
    const daemon = makeDaemon();
    daemon._writePid();
    assert.equal(daemon._stillOwnsDevice(), true);
    assert.equal(daemon._superseded, undefined);
  });

  it('restates its claim when the pid file is gone or names a dead process', () => {
    const daemon = makeDaemon();
    assert.equal(daemon._stillOwnsDevice(), true);
    assert.equal(fs.readFileSync(daemon.config.pidFile, 'utf-8'), String(process.pid));

    fs.writeFileSync(daemon.config.pidFile, '2147483646');
    assert.equal(daemon._stillOwnsDevice(), true);
    assert.equal(fs.readFileSync(daemon.config.pidFile, 'utf-8'), String(process.pid));
  });

  it('stops its agents at once and exits when another live daemon holds the pid file', async () => {
    const daemon = makeDaemon();
    const stopped = [];
    daemon._adapters = {
      a: { stop: () => stopped.push('a') },
      b: { stop: () => stopped.push('b') },
    };
    fs.writeFileSync(daemon.config.pidFile, String(other.pid));
    fs.writeFileSync(daemon.config.statusFile, JSON.stringify({ pid: other.pid, agents: {} }));

    assert.equal(daemon._stillOwnsDevice(), false);
    // Agents are silenced before anything is awaited.
    assert.deepEqual(stopped, ['a', 'b']);
    assert.equal(daemon._superseded, true);

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(daemon.exits, [0]);
    // The files describe the daemon that took over: left exactly as they were.
    assert.equal(fs.readFileSync(daemon.config.pidFile, 'utf-8'), String(other.pid));
    assert.equal(JSON.parse(fs.readFileSync(daemon.config.statusFile, 'utf-8')).pid, other.pid);
  });

  it('does not yield to a process that was only just spawned and has not started as a daemon', () => {
    // The launcher writes a new process's pid before that process has run its
    // own "is a daemon already running" check — which turns it away. Stepping
    // down for it would leave no daemon at all.
    const daemon = makeDaemon();
    daemon._adapters = { a: { stop: () => assert.fail('must keep its agents running') } };
    fs.writeFileSync(daemon.config.pidFile, String(other.pid));

    // No status file at all, then one still written by this daemon.
    assert.equal(daemon._stillOwnsDevice(), true);
    daemon._writeStatus();
    assert.equal(daemon._stillOwnsDevice(), true);
    assert.equal(daemon._superseded, undefined);
    assert.deepEqual(daemon.exits, []);

    // The newcomer was turned away and is gone: the claim is restated.
    other.kill('SIGKILL');
    return new Promise((resolve) => other.once('exit', resolve)).then(() => {
      assert.equal(daemon._stillOwnsDevice(), true);
      assert.equal(fs.readFileSync(daemon.config.pidFile, 'utf-8'), String(process.pid));
    });
  });

  it('a daemon that is shutting down does not claim the device again', () => {
    const daemon = makeDaemon();
    daemon._shuttingDown = true;
    assert.equal(daemon._stillOwnsDevice(), false);
    assert.equal(fs.existsSync(daemon.config.pidFile), false);
  });
});

/**
 * An app that sandboxes its commands runs `agn up` where the real daemon's pid
 * can't be seen. Starting a second daemon there took every agent away from the
 * real one and then died with the command.
 */
describe('Daemon — a daemon outside the sandbox counts as running', { skip: process.platform !== 'linux' }, () => {
  let tmpDir;
  let writer;
  const GONE = 4194000;   // above any pid this machine hands out here: "not visible from in here"

  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-foreign-')); });
  afterEach(() => { clearInterval(writer); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const write = (extra = {}) => fs.writeFileSync(path.join(tmpDir, 'daemon.status.json'),
    JSON.stringify({ agents: {}, pid: GONE, boot: Daemon.bootId(), at: Date.now() + Math.random(), ...extra }));
  const check = () => Daemon.foreignDaemonPid(tmpDir, { waitMs: 600, stepMs: 40 });

  it('finds it while its status file keeps being written', async () => {
    write();
    writer = setInterval(() => write(), 60);
    assert.equal(await check(), GONE);
  });

  it('does not mistake a daemon that died for one that is hidden', async () => {
    write();
    assert.equal(await check(), null);
  });

  it('ignores a status file from another machine sharing the folder', async () => {
    write({ boot: 'another-machine' });
    writer = setInterval(() => write({ boot: 'another-machine' }), 60);
    assert.equal(await check(), null);
  });

  it('leaves a daemon it can see to the ordinary check', async () => {
    write({ pid: process.ppid });
    writer = setInterval(() => write({ pid: process.ppid }), 60);
    assert.equal(await check(), null);
  });

  it('says nothing when no daemon ever ran', async () => {
    assert.equal(await check(), null);
  });

  it('keeps the hidden daemon\'s files when a command asks whether a daemon runs', () => {
    // Removing them (the stale-file cleanup) made the real daemon give up its agents.
    write();
    fs.writeFileSync(path.join(tmpDir, 'daemon.pid'), String(GONE));
    assert.equal(Daemon.readDaemonPid(tmpDir), null);
    assert.ok(fs.existsSync(path.join(tmpDir, 'daemon.status.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'daemon.pid')));
  });

  it('still clears the files of a daemon that stopped a while ago', () => {
    write();
    fs.writeFileSync(path.join(tmpDir, 'daemon.pid'), String(GONE));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(tmpDir, 'daemon.status.json'), old, old);
    assert.equal(Daemon.readDaemonPid(tmpDir), null);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'daemon.status.json')));
    assert.ok(!fs.existsSync(path.join(tmpDir, 'daemon.pid')));
  });

  describe('from code that cannot wait on a promise', () => {
    let child;
    // The waiting check holds this process, so the "daemon" writes from another one.
    const startWriter = () => {
      const file = path.join(tmpDir, 'daemon.status.json');
      const code = `const fs=require('fs');setInterval(()=>fs.writeFileSync(${JSON.stringify(file)},JSON.stringify({agents:{},pid:${GONE},boot:${JSON.stringify(Daemon.bootId())},at:Date.now()})),50);`;
      child = require('child_process').spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
    };
    afterEach(() => { if (child) child.kill(); child = null; });

    it('finds the hidden daemon', () => {
      write();
      startWriter();
      assert.equal(Daemon.foreignDaemonPidSync(tmpDir, { waitMs: 3000, stepMs: 50 }), GONE);
    });

    it('does not start a second daemon beside it', () => {
      write();
      startWriter();
      const marker = path.join(tmpDir, 'started');
      const errors = [];
      const original = console.error;
      console.error = (line) => errors.push(String(line));
      let result;
      try {
        result = Daemon.daemonize(tmpDir, ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`]);
      } finally { console.error = original; }
      assert.equal(result, null);
      assert.match(errors.join('\n'), /outside this sandbox/);
      assert.ok(!fs.existsSync(marker));
      assert.ok(!fs.existsSync(path.join(tmpDir, 'daemon.pid')));
    });

    it('starts one when the status file is no longer written', () => {
      write();
      assert.equal(Daemon.foreignDaemonPidSync(tmpDir, { waitMs: 400, stepMs: 40 }), null);
    });
  });
});
