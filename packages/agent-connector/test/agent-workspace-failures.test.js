'use strict';

/**
 * What the benchmark of 2026-12-20 found when OpenCode and Antigravity were
 * asked to act in the workspace:
 *  - Antigravity (and Gemini) were told about workspace tools they did not
 *    have: no to-do list was ever created, each attempt cost about 90 s;
 *  - workspace_get_agents listed every agent as "undefined (unknown)";
 *  - OpenCode's fallback skill file was written where OpenCode never looks;
 *  - OpenCode's `--version` check held every turn that came more than a
 *    minute after the last one (about 2 s on Windows).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const AntigravityAdapter = require('../src/adapters/antigravity');
const GeminiAdapter = require('../src/adapters/gemini');
const OpenCodeAdapter = require('../src/adapters/opencode');
const { McpServer } = require('../src/mcp-server');
const { WorkspaceClient } = require('../src/workspace-client');
const prompts = require('../src/adapters/workspace-prompt');
const { syncWorkspaceSkillFile, workspaceSkillRelPath } = require('../src/adapters/workspace-skill-file');

const IS_WINDOWS = process.platform === 'win32';

describe('workspace command file for CLIs without workspace tools', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-skill-file-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const fields = (workingDir) => ({
    agentName: 'bot', workspaceId: 'ws1', endpoint: 'https://ws.example', token: 'tok',
    workingDir, agentEnv: { PATH: process.env.PATH }, disabledModules: new Set(), _mode: 'execute',
    _log: () => {}, pinnedPromptOpts: () => ({}), modelLabel: () => null,
  });
  const rel = workspaceSkillRelPath('bot');
  const promptOf = (cmd) => cmd[cmd.indexOf('-p') + 1];

  it('writes the commands owner-only and returns the path the prompt names', () => {
    const got = syncWorkspaceSkillFile(fields(dir), { powershell: false });
    assert.strictEqual(got, rel);
    const file = path.join(dir, ...rel.split('/'));
    const text = fs.readFileSync(file, 'utf-8');
    assert.ok(text.includes('X-Workspace-Token: tok'));
    assert.match(text, /\/v1\/todos/);
    assert.match(text, /\/v1\/discover/);
    assert.ok(text.includes('CURRENT_CHANNEL'));
    if (!IS_WINDOWS) assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    const mtime = fs.statSync(file).mtimeMs;
    syncWorkspaceSkillFile(fields(dir), { powershell: false });
    assert.strictEqual(fs.statSync(file).mtimeMs, mtime, 'unchanged content is not rewritten');
  });

  it('PowerShell form on request', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-skill-ps-'));
    try {
      syncWorkspaceSkillFile(fields(d), { powershell: true });
      assert.ok(fs.readFileSync(path.join(d, ...rel.split('/')), 'utf-8').includes('Invoke-RestMethod'));
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('returns nothing without a working folder or when the write fails', () => {
    assert.strictEqual(syncWorkspaceSkillFile(fields(null)), '');
    const blocker = path.join(dir, 'a-file');
    fs.writeFileSync(blocker, 'x');
    assert.strictEqual(syncWorkspaceSkillFile(fields(blocker)), '');
  });

  it('Antigravity: the prompt names the file and the channel, not tools it does not have', () => {
    const a = Object.assign(Object.create(AntigravityAdapter.prototype), fields(dir), {
      _channelConversations: {}, _findAgyBinary: () => '/bin/agy', _ensureAgyAuth: () => {},
    });
    const prompt = promptOf(a._buildAgyCmd('hello', 'thread-1').cmd);
    assert.ok(prompt.includes(rel));
    assert.match(prompt, /Channel: thread-1/);
    assert.ok(!prompt.includes('workspace_get_agents'));
    assert.ok(!prompt.includes('workspace_put_todos'));
    assert.ok(!prompt.includes('X-Workspace-Token'), 'the token stays in the file');
    assert.ok(fs.existsSync(path.join(dir, ...rel.split('/'))));
  });

  it('Antigravity: without a working folder the commands travel in the prompt', () => {
    const a = Object.assign(Object.create(AntigravityAdapter.prototype), fields(null), {
      _channelConversations: {}, _findAgyBinary: () => '/bin/agy', _ensureAgyAuth: () => {},
    });
    const built = a._buildAgyCmd('hello', 'thread-1');
    const prompt = built.stdinPrompt || promptOf(built.cmd);
    assert.ok(prompt.includes('X-Workspace-Token: tok'));
    assert.match(prompt, /\/v1\/todos/);
    assert.ok(!prompt.includes('SKILL.md'));
    assert.ok(!prompt.includes('workspace_get_agents'));
  });

  it('Gemini: the same file and pointer', () => {
    const g = Object.assign(Object.create(GeminiAdapter.prototype), fields(dir), {
      _channelSessions: {}, _findGeminiBinary: () => '/bin/gemini', _ensureGeminiAuth: () => {},
    });
    const built = g._buildGeminiCmd('hello', 'thread-2');
    const cmd = Array.isArray(built) ? built : built.cmd;
    const prompt = promptOf(cmd);
    assert.ok(prompt.includes(rel));
    assert.match(prompt, /Channel: thread-2/);
    assert.ok(!prompt.includes('workspace_get_agents'));
  });

  it('the pointer block keeps the Codex path by default', () => {
    assert.match(prompts.buildCodexSkillsToolBlock('s'), /\.codex\/skills\/s\/SKILL\.md/);
    assert.match(prompts.buildCodexSkillsToolBlock('s', 'x/y.md'), /the file x\/y\.md/);
  });
});

describe('workspace_get_agents', () => {
  it('lists agents by name and type', async () => {
    const client = new WorkspaceClient('https://ws.example', { agentName: 'oc' });
    client._get = async () => ({ data: { agents: [
      { address: 'openagents:yumi', role: 'member', status: 'online', agent_type: 'cloud:openagents', description: 'Built-in  assistant' },
      { address: 'openagents:dev-codex', display_name: 'Dev', role: 'worker', status: 'offline', agent_type: 'codex' },
    ] } });
    const server = Object.assign(Object.create(McpServer.prototype), { ws: client, workspaceId: 'ws1', token: 'tok', channelName: 'c', agentName: 'oc' });
    const res = await server._dispatch('workspace_get_agents', {});
    const out = res.content[0].text;
    assert.ok(!out.includes('undefined'), out);
    assert.match(out, /^- yumi \(cloud:openagents\) — online \[member\]: Built-in assistant$/m);
    assert.match(out, /^- dev-codex "Dev" \(codex\) — offline \[worker\]$/m);
  });
});

describe('OpenCode fallback skill and version check', () => {
  let home, work, prevHome, prevProfile;
  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-oc-home-'));
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-oc-work-'));
    prevHome = process.env.HOME; prevProfile = process.env.USERPROFILE;
    process.env.HOME = home; process.env.USERPROFILE = home;
  });
  after(() => {
    process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  const make = () => {
    const a = new OpenCodeAdapter({ workspaceId: 'ws', channelName: 'thread', token: 'tok', agentName: 'oc', agentEnv: { PATH: process.env.PATH }, workingDir: work });
    a._log = () => {};
    return a;
  };

  it('writes the skill where OpenCode lists it and removes the unread copy', () => {
    const a = make();
    const name = prompts.workspaceSkillName('oc');
    const legacy = path.join(a.agentHome, '.opencode', 'skills', `${name}.md`);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, 'old');
    a._ensureWorkspaceSkill('thread');
    const file = path.join(a._resolveCwd(), '.opencode', 'skills', name, 'SKILL.md');
    const text = fs.readFileSync(file, 'utf-8');
    assert.match(text, new RegExp(`^---\\nname: ${name}\\n`));
    assert.ok(text.includes('X-Workspace-Token: tok'));
    assert.ok(!fs.existsSync(legacy));
    if (!IS_WINDOWS) assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('a CLI that answered before is not asked again in the message path', () => {
    const a = make();
    let refreshed = 0;
    a._refreshCliVersion = () => { refreshed += 1; };
    a._versionProbe = { version: '1.19.6', executable: true, stub: false, binary: '/no/such/opencode', ts: Date.now() - 10 * 60 * 1000 };
    const t = Date.now();
    const got = a._detectCliVersion('/no/such/opencode');
    assert.strictEqual(got.version, '1.19.6');
    assert.strictEqual(refreshed, 1);
    assert.ok(Date.now() - t < 500);
    // another binary, or a first check, still runs in place
    const other = a._detectCliVersion('/no/such/other-opencode');
    assert.strictEqual(other.version, null);
    assert.strictEqual(refreshed, 1);
  });

  it('reads a version, a missing CLI and a misbehaving one', () => {
    const a = make();
    assert.deepStrictEqual(a._versionProbeFrom(null, 'opencode 1.19.6\n', ''), { version: '1.19.6', executable: true, stub: false });
    assert.deepStrictEqual(a._versionProbeFrom({ code: 'ENOENT' }, '', ''), { version: null, executable: false, stub: false });
    const odd = a._versionProbeFrom({ code: 1 }, 'v1.18.2 boom', '');
    assert.strictEqual(odd.executable, true);
    assert.strictEqual(odd.version, '1.18.2');
  });
});
