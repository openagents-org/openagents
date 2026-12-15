'use strict';

/**
 * Grok Build (formerly Cursor; agent type `cursor`). The adapter drives the
 * new `grok` CLI when the device has it and the legacy `cursor-agent`
 * otherwise. The event shapes below are what grok 2.0.21 printed with
 * `--output-format stream-json`.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CursorAdapter = require('../src/adapters/cursor');
const { isGrokBinary, _extractToolName, _extractToolDetail } = CursorAdapter;
const { resolveCursorNodeEntry } = require('../src/adapters/cursor-node-entry');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-grok-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function makeAdapter() {
  const a = new CursorAdapter({ workspaceId: 'ws-1', channelName: 'general', token: 't', agentName: 'grokbot' });
  a._log = () => {};
  a._sessionsFile = path.join(root, 'sessions.json');
  a.workingDir = root;
  return a;
}

describe('isGrokBinary', () => {
  it('knows grok by name, on every platform', () => {
    assert.equal(isGrokBinary('/home/u/.grok/bin/grok'), true);
    assert.equal(isGrokBinary('C:\\Users\\u\\.grok\\bin\\grok.exe'), true);
    assert.equal(isGrokBinary('/home/u/.local/bin/gork'), true);
  });

  it('treats every legacy name as the legacy CLI', () => {
    // grok's installer also adds `agent` (and links `cursor-agent` on Unix);
    // those take the legacy flags, which grok accepts too.
    assert.equal(isGrokBinary('/home/u/.local/bin/cursor-agent'), false);
    assert.equal(isGrokBinary('C:\\Users\\u\\.grok\\bin\\agent.exe'), false);
    assert.equal(isGrokBinary('C:\\Users\\u\\AppData\\Local\\cursor-agent\\cursor-agent.cmd'), false);
    assert.equal(isGrokBinary(null), false);
  });
});

describe('the command line', () => {
  it('grok: its own flags — --always-approve, --cwd', () => {
    const a = makeAdapter();
    a._channelSessions.general = 'sess-1';
    const cmd = a._buildCursorCmd('hi', 'general', { agentBin: '/home/u/.grok/bin/grok' });
    assert.equal(cmd[0], '/home/u/.grok/bin/grok');
    assert.equal(cmd[1], '-p');
    assert.deepEqual(cmd.slice(3), ['--output-format', 'stream-json', '--always-approve', '--cwd', root, '--resume', 'sess-1']);
  });

  it('cursor-agent: the flags it has always taken', () => {
    const a = makeAdapter();
    const cmd = a._buildCursorCmd('hi', 'general', { agentBin: '/home/u/.local/bin/cursor-agent' });
    assert.deepEqual(cmd.slice(3), ['--output-format', 'stream-json', '--trust', '--force', '--workspace', root]);
  });

  it('passes the chosen model to either CLI', () => {
    const a = makeAdapter();
    a.agentEnv = { CURSOR_MODEL: 'grok-4.7' };
    const cmd = a._buildCursorCmd('hi', 'general', { agentBin: '/home/u/.grok/bin/grok' });
    assert.deepEqual(cmd.slice(cmd.indexOf('--model'), cmd.indexOf('--model') + 2), ['--model', 'grok-4.7']);
  });

  it('names the Grok Build installer when there is no CLI', () => {
    const a = makeAdapter();
    assert.throws(() => a._buildCursorCmd('hi', 'general', { agentBin: null }), /Grok Build CLI not found.*x\.ai\/cli\/unified\/install/);
  });
});

describe('the workspace skill', () => {
  it('grok: <workdir>/.grok/skills/<name>/SKILL.md — a flat .md is never listed', () => {
    const a = makeAdapter();
    a._writeSkillFile('general', { grok: true });
    const file = path.join(root, '.grok', 'skills', 'openagents-workspace-grokbot', 'SKILL.md');
    assert.ok(fs.existsSync(file));
    assert.match(fs.readFileSync(file, 'utf-8'), /^---\nname: openagents-workspace-grokbot\n/);
    assert.equal(fs.existsSync(path.join(root, '.cursor')), false);
  });

  it('cursor-agent: the flat file in .cursor/skills, as before', () => {
    const a = makeAdapter();
    a._writeSkillFile('general');
    assert.ok(fs.existsSync(path.join(root, '.cursor', 'skills', 'openagents-workspace-grokbot.md')));
  });
});

describe('tool labels', () => {
  it('grok names its shell tool shellToolCall', () => {
    const tc = { shellToolCall: { args: { command: 'echo hi', description: 'Print hi' } } };
    assert.equal(_extractToolName(tc), 'Bash');
    assert.equal(_extractToolDetail(tc), 'echo hi');
  });

  it('grok reports glob/grep as a function call with JSON arguments', () => {
    const glob = { function: { name: 'glob', arguments: '{"target_directory":"C:\\\\repo\\\\*.txt"}' } };
    assert.equal(_extractToolName(glob), 'Glob');
    assert.equal(_extractToolDetail(glob), 'C:\\repo\\*.txt');
    const grep = { function: { name: 'grep', arguments: '{"pattern":"hello","path":"C:\\\\repo"}' } };
    assert.equal(_extractToolName(grep), 'Grep');
    assert.equal(_extractToolDetail(grep), 'C:\\repo');
  });

  it('an unknown function keeps its own name, and bad arguments no detail', () => {
    const tc = { function: { name: 'image_gen', arguments: 'not json' } };
    assert.equal(_extractToolName(tc), 'image_gen');
    assert.equal(_extractToolDetail(tc), '');
  });

  it('the legacy shapes read as before', () => {
    assert.equal(_extractToolName({ readToolCall: { args: { path: '/a' } } }), 'Read');
    assert.equal(_extractToolDetail({ readToolCall: { args: { path: '/a' } } }), '/a');
  });
});

describe('the legacy node lookup never stands in for grok', () => {
  function legacyInstall(dir) {
    const v = path.join(dir, 'cursor-agent', 'versions', '2026.10.01-e373342');
    fs.mkdirSync(v, { recursive: true });
    fs.writeFileSync(path.join(v, 'node.exe'), '');
    fs.writeFileSync(path.join(v, 'index.js'), '');
  }

  it('a native grok.exe is run as itself', () => {
    legacyInstall(root);
    assert.equal(resolveCursorNodeEntry(path.join(root, 'bin', 'grok.exe'), { LOCALAPPDATA: root }), null);
  });

  it('another CLI\'s launcher never falls back to the cursor-agent install', () => {
    legacyInstall(root);
    assert.equal(resolveCursorNodeEntry(path.join(root, 'bin', 'hermes.cmd'), { LOCALAPPDATA: root }), null);
  });

  it('a cursor-agent launcher outside its install still finds it', () => {
    legacyInstall(root);
    const found = resolveCursorNodeEntry(path.join(root, 'elsewhere', 'cursor-agent.cmd'), { LOCALAPPDATA: root });
    assert.ok(found && found[0].endsWith('node.exe'));
  });
});

describe('an errored result', { skip: process.platform === 'win32' }, () => {
  it('quotes grok\'s errors[] when there is no result text', async () => {
    const bin = path.join(root, 'grok');
    const result = { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: '',
      errors: ['Not signed in. To authenticate without a browser, run:\n  grok login --device-code'] };
    // printf, not echo: dash's echo turns the "\n" inside the JSON into a newline.
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(result)}'\nexit 1\n`, { mode: 0o755 });
    const a = makeAdapter();
    a._findCursorBinary = () => bin;
    a._writeSkillFile = () => {};
    a.client = { getSession: async () => ({}), updateSession: async () => {} };
    a.sendStatus = async () => {};
    a.sendThinking = async () => {};
    a.sendResponse = async () => {};
    const errors = [];
    a.sendError = async (c, t) => { errors.push(t); };
    a.getRemainingTodos = async () => [];
    await a._handleMessage({ content: 'hi', sessionId: 'general', senderName: 'user' });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /grok login/);
  });
});
