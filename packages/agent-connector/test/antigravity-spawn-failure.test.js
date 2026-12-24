'use strict';

/**
 * A spawn ENOENT names the binary even when the cwd is what is missing:
 * "spawn /home/u/.local/bin/agy ENOENT" was posted on every message for an
 * agy that was installed (daily errors dashboard, 2026-11-30). The Antigravity
 * adapter now says which of folder or binary is at fault.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AntigravityAdapter = require('../src/adapters/antigravity');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-spawn-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makeAdapter(workingDir) {
  const adapter = new AntigravityAdapter({
    workspaceId: 'ws',
    channelName: 'thread',
    token: 'token',
    agentName: `agy-spawn-test-${process.pid}`,
    workingDir,
  });
  adapter._log = () => {};
  return adapter;
}

function spawnEnoent(bin) {
  return Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT', syscall: `spawn ${bin}` });
}

describe('Antigravity spawn failures', () => {
  it('names a missing working folder instead of the binary, and does not make it', () => {
    const dir = path.join(tmp, 'removed', 'project');
    const msg = makeAdapter(dir)._spawnFailureMessage(spawnEnoent(process.execPath), process.execPath);
    assert.match(msg, /working directory does not exist/);
    assert.ok(msg.includes(dir));
    assert.doesNotMatch(msg, /\bENOENT\b/);
    assert.equal(fs.existsSync(dir), false);
  });

  it('says a binary that is there could not be run', () => {
    const msg = makeAdapter(tmp)._spawnFailureMessage(spawnEnoent(process.execPath), process.execPath);
    assert.match(msg, /is there but this system could not run it/);
    assert.match(msg, /Reinstalling it from OpenAgents Launcher/);
  });

  it('explains a Windows launcher script instead of "spawn EINVAL"', () => {
    const e = Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL', syscall: 'spawn' });
    const msg = makeAdapter(tmp)._spawnFailureMessage(e, 'C:\\npm\\agy.cmd');
    assert.match(msg, /only the launcher script C:\\npm\\agy\.cmd was found/);
    assert.doesNotMatch(msg, /EINVAL/);
  });

  it('runs the agy.exe a launcher script stands for', () => {
    const { nativeExeFor } = require('../src/adapters/windows-shim');
    const on = (files) => ({ exeName: 'agy.exe', exists: (f) => f in files, read: (f) => files[f] });
    const cmd = 'C:\\tools\\agy.cmd';
    assert.equal(nativeExeFor(cmd, on({ [cmd]: '@"%~dp0..\\agy\\agy.exe" %*', 'C:\\agy\\agy.exe': '' })), 'C:\\agy\\agy.exe');
    const installed = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe';
    assert.equal(nativeExeFor(cmd, { ...on({ [cmd]: '', [installed]: '' }), fallbacks: [installed] }), installed);
    assert.equal(nativeExeFor(cmd, on({ [cmd]: '' })), cmd);
    const npm = { [cmd]: 'IF EXIST "%dp0%\\node.exe" ( SET "_prog=%dp0%\\node.exe" )', 'C:\\tools\\node.exe': '' };
    assert.equal(nativeExeFor(cmd, on(npm)), cmd);
  });

  it('says a binary that went away is no longer installed', () => {
    const bin = path.join(tmp, 'no-such-agy');
    const msg = makeAdapter(tmp)._spawnFailureMessage(spawnEnoent(bin), bin);
    assert.match(msg, /no longer installed/);
  });

  it('leaves an agy inside WSL to the bridge rather than call it uninstalled', () => {
    const bin = 'wsl:/home/u/.local/bin/agy';
    const msg = makeAdapter(tmp)._spawnFailureMessage(spawnEnoent(bin), bin);
    assert.doesNotMatch(msg, /no longer installed/);
    assert.match(msg, /^Error processing message: /);
  });

  it('keeps an ENOENT that did not come from the spawn, and any other error, as they were', () => {
    const open = Object.assign(new Error("ENOENT: no such file or directory, open '/x/prompt.txt'"), { code: 'ENOENT', syscall: 'open' });
    assert.equal(makeAdapter(tmp)._spawnFailureMessage(open, process.execPath), `Error processing message: ${open.message}`);
    const msg = makeAdapter(tmp)._spawnFailureMessage(new Error('EACCES: permission denied'), process.execPath);
    assert.equal(msg, 'Error processing message: EACCES: permission denied');
  });
});
