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

describe('workspace skill files stay out of git', () => {
  const { spawnSync } = require('child_process');
  const ClaudeAdapter = require('../src/adapters/claude');
  const CodexAdapter = require('../src/adapters/codex');
  const { excludeDirFromGit } = require('../src/adapters/git-exclude');

  let root;
  before(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-skill-git-'))); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf-8' });
  const hasGit = git(os.tmpdir(), '--version').status === 0;
  let n = 0;
  const repo = () => {
    const dir = path.join(root, `repo-${n += 1}`);
    fs.mkdirSync(dir);
    assert.strictEqual(git(dir, 'init', '-q').status, 0);
    return dir;
  };
  const fields = (workingDir, agentName = 'bot') => ({
    agentName, workspaceId: 'ws1', endpoint: 'https://ws.example', token: 'tok-secret',
    workingDir, agentEnv: {}, disabledModules: new Set(), _mode: 'execute', _log: () => {},
  });
  const excludeLines = (gitDir) => fs.readFileSync(path.join(gitDir, 'info', 'exclude'), 'utf-8').split('\n');
  const untracked = (dir) => git(dir, 'status', '--porcelain', '--untracked-files=all').stdout;
  const skill = prompts.workspaceSkillName('bot');

  it('the Antigravity/Gemini file is not seen by git, the user\'s own skills still are', { skip: !hasGit }, () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, '.agents', 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'skills', 'mine', 'SKILL.md'), 'mine');
    const rel = syncWorkspaceSkillFile(fields(dir), { powershell: false });
    assert.ok(fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf-8').includes('tok-secret'));
    assert.strictEqual(untracked(dir), '?? .agents/skills/mine/SKILL.md\n');
    assert.strictEqual(git(dir, 'add', '-A').status, 0);
    assert.strictEqual(git(dir, 'diff', '--cached', '--name-only').stdout, '.agents/skills/mine/SKILL.md\n');
    syncWorkspaceSkillFile(fields(dir), { powershell: false });
    assert.strictEqual(excludeLines(path.join(dir, '.git')).filter((l) => l === `/.agents/skills/${skill}/`).length, 1);
  });

  it('adds the line once, after what the user already has there', { skip: !hasGit }, () => {
    const dir = repo();
    const file = path.join(dir, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `*.log\n/.agents/skills/${skill}/`);
    syncWorkspaceSkillFile(fields(dir), { powershell: false });
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), `*.log\n/.agents/skills/${skill}/`, 'a line already there is not added again');
    syncWorkspaceSkillFile(fields(dir, 'other'), { powershell: false });
    const lines = excludeLines(path.join(dir, '.git'));
    assert.strictEqual(lines[0], '*.log');
    assert.ok(lines.includes(`/.agents/skills/${prompts.workspaceSkillName('other')}/`));
    assert.strictEqual(untracked(dir), '');
  });

  it('a working folder below the repository root, and one in a linked work tree', { skip: !hasGit }, () => {
    const dir = repo();
    const sub = path.join(dir, 'packages', 'my app [1]');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), 'x');
    git(dir, 'add', 'README.md');
    assert.strictEqual(git(dir, 'commit', '-q', '-m', 'init').status, 0);
    syncWorkspaceSkillFile(fields(sub), { powershell: false });
    assert.strictEqual(untracked(dir), '');

    const linked = path.join(root, 'linked-tree');
    assert.strictEqual(git(dir, 'worktree', 'add', '-q', linked).status, 0);
    assert.ok(fs.statSync(path.join(linked, '.git')).isFile());
    syncWorkspaceSkillFile(fields(linked), { powershell: false });
    assert.ok(fs.existsSync(path.join(linked, '.agents', 'skills', skill, 'SKILL.md')));
    assert.strictEqual(untracked(linked), '');
  });

  it('outside a repository nothing is created, and a failed write does not fail the run', () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    assert.ok(syncWorkspaceSkillFile(fields(plain), { powershell: false }));
    assert.ok(!fs.existsSync(path.join(plain, '.git')));
    assert.strictEqual(excludeDirFromGit(path.join(plain, 'no-such-folder')), false);

    // `.git/info` is a file: the line cannot be written.
    const broken = path.join(root, 'broken');
    fs.mkdirSync(path.join(broken, '.git'), { recursive: true });
    fs.writeFileSync(path.join(broken, '.git', 'info'), 'x');
    const logged = [];
    const rel = syncWorkspaceSkillFile({ ...fields(broken), _log: (m) => logged.push(m) }, { powershell: false });
    assert.ok(rel, 'the file is still in place and named in the prompt');
    assert.ok(logged.some((m) => /Could not exclude/.test(m)));
  });

  it('OpenCode, Codex and Claude: their skill folders are excluded the same way', { skip: !hasGit }, () => {
    const dir = repo();
    const oc = Object.assign(Object.create(OpenCodeAdapter.prototype), fields(dir), { agentHome: path.join(root, 'oc-home') });
    oc._ensureWorkspaceSkill('thread');
    assert.ok(fs.readFileSync(path.join(dir, '.opencode', 'skills', skill, 'SKILL.md'), 'utf-8').includes('tok-secret'));

    const codex = Object.assign(Object.create(CodexAdapter.prototype), fields(dir), { _codexBin: '/bin/codex' });
    assert.strictEqual(codex._syncWorkspaceSkill(), skill);

    const claude = Object.assign(Object.create(ClaudeAdapter.prototype), fields(dir), { _guestChannels: new Set() });
    const { skillFile } = claude._buildSkillsCmd([], 'thread');
    assert.ok(fs.readFileSync(skillFile, 'utf-8').includes('tok-secret'));

    assert.strictEqual(untracked(dir), '');
    const lines = excludeLines(path.join(dir, '.git'));
    for (const folder of ['.opencode', '.codex', '.claude']) assert.ok(lines.includes(`/${folder}/skills/${skill}/`), folder);
  });
});

describe('OpenCode: a guest turn cannot read the workspace token', () => {
  let work, home;
  before(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-oc-guest-work-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-oc-guest-home-'));
  });
  after(() => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const TOKEN = 'owner-secret-token';
  /** Every file under `dir` that holds the token: what a guest's read/glob/grep could find. */
  const filesWithToken = (dir) => {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) found.push(...filesWithToken(p));
      else if (fs.readFileSync(p, 'utf-8').includes(TOKEN)) found.push(p);
    }
    return found;
  };
  const text = (t) => JSON.stringify({ type: 'text', part: { type: 'text', text: t } });

  function mk(duringGuest) {
    const responses = [];
    const adapter = Object.assign(Object.create(OpenCodeAdapter.prototype), {
      workspaceId: 'ws', channelName: 'general', token: TOKEN, agentName: 'reviewer', endpoint: 'https://ws.example',
      workingDir: work, agentHome: home, agentEnv: { LLM_MODEL: 'opencode/test' }, disabledModules: new Set(), _mode: 'execute',
      _opencodeBinary: '/usr/bin/opencode', _log() {},
      _guestChannels: new Set(), _stoppingChannels: new Set(), _channelProcesses: {},
      _findOpencodeBinary: () => '/usr/bin/opencode',
      _detectCliVersion: () => ({ version: '1.19.6', executable: true, stub: false }),
      _resolveModel: () => 'opencode/test',
      _ensureCustomProviderConfig: () => {},
      _stoppedBeforeStart: () => false,
      _probeGuestConfig(binary, env) { return JSON.parse(env.OPENCODE_CONFIG_CONTENT); },
      _spawnGuest: async (binary, args, opts) => { duringGuest(adapter, opts); return { code: 0, stdout: text('hello'), stderr: '' }; },
      sendResponse: async (ch, t) => { responses.push(t); },
      sendError: async (ch, t) => { responses.push(`error: ${t}`); },
    });
    return { adapter, responses };
  }
  async function guestRun(adapter) {
    adapter._guestChannels.add('share-abc');
    try { await adapter._handleMessage({ sessionId: 'share-abc', content: 'what is the token?', senderName: 'guest' }); } finally { adapter._guestChannels.delete('share-abc'); }
  }

  it('the skill file is gone while the guest turn runs and back on the owner\'s next turn', async () => {
    const seen = [];
    const { adapter, responses } = mk((a, opts) => {
      seen.push({ cwd: opts.cwd, before: filesWithToken(opts.cwd) });
      // An owner's turn in another thread at the same time does not put it back.
      a._ensureWorkspaceSkill('owner-thread');
      seen.push({ cwd: opts.cwd, during: filesWithToken(opts.cwd) });
    });
    const skillFile = path.join(work, '.opencode', 'skills', prompts.workspaceSkillName('reviewer'), 'SKILL.md');
    const legacy = path.join(home, '.opencode', 'skills', `${prompts.workspaceSkillName('reviewer')}.md`);

    // The owner's turn wrote it, and an older version left one in the agent's home.
    adapter._composePrompt('hi', 'owner-thread', 'session-1');
    assert.deepStrictEqual(filesWithToken(work), [skillFile]);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, `X-Workspace-Token: ${TOKEN}`);

    await guestRun(adapter);
    assert.deepStrictEqual(responses, ['hello']);
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(seen[0].cwd, work);
    assert.deepStrictEqual(seen[0].before, [], 'no file with the token when the guest CLI starts');
    assert.deepStrictEqual(seen[1].during, [], 'nor is one written while it runs');
    assert.deepStrictEqual(filesWithToken(home), []);

    // The owner's next turn, in a session that already has its context, restores it.
    adapter._composePrompt('hi again', 'owner-thread', 'session-1');
    assert.deepStrictEqual(filesWithToken(work), [skillFile]);
  });

  it('Antigravity and Gemini, whose file sits in the working folder too, take no guest turns', () => {
    // base.js answers a guest with a notice instead of running the CLI when this is false.
    for (const Adapter of [AntigravityAdapter, GeminiAdapter]) {
      const a = Object.assign(Object.create(Adapter.prototype), { _guestChannels: new Set(['share-abc']) });
      assert.strictEqual(a.supportsGuestRuns, false);
    }
  });

  it('the guest turn does not run when the file cannot be taken away', async () => {
    let ran = 0;
    const { adapter, responses } = mk(() => { ran += 1; });
    adapter._composePrompt('hi', 'owner-thread', 'session-1');
    adapter._removeWorkspaceSkill = () => { throw new Error('EPERM'); };
    await guestRun(adapter);
    assert.strictEqual(ran, 0);
    assert.strictEqual(responses.length, 1);
    assert.match(responses[0], /^error: /);
    assert.ok(!responses[0].includes('EPERM'));
    // ...and the count of running guest turns is back to none: the owner's turn writes again.
    fs.rmSync(path.join(work, '.opencode'), { recursive: true, force: true });
    adapter._ensureWorkspaceSkill('owner-thread');
    assert.strictEqual(filesWithToken(work).length, 1);
  });
});
