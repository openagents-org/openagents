'use strict';

/**
 * OpenAgents Share: a guest of a shared thread posts as
 * guest-<id>@guest.invalid. Their turn runs read-only on adapters that can
 * enforce it (Claude, Codex, OpenCode 1.19+), and is declined everywhere else.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BaseAdapter = require('../src/adapters/base');
const ClaudeAdapter = require('../src/adapters/claude');
const CodexAdapter = require('../src/adapters/codex');
const OpenCodeAdapter = require('../src/adapters/opencode');

const { isGuestMessage } = BaseAdapter;

function guestMsg(extra = {}) {
  return {
    messageId: 'm-guest',
    sessionId: 'share-abc',
    senderType: 'human',
    senderName: 'guest-1@guest.invalid',
    senderEmail: 'guest-1@guest.invalid',
    content: '@reviewer please review https://github.com/example/repo/pull/42',
    metadata: { guest: { id: '1', name: 'Maya' } },
    ...extra,
  };
}

function ownerMsg() {
  return { messageId: 'm-owner', sessionId: 'share-abc', senderType: 'human',
    senderName: 'alex@acme.test', senderEmail: 'alex@acme.test', content: '@reviewer hi', metadata: {} };
}

function hermetic(adapter) {
  adapter._saveSessions = () => {};
  adapter.responses = [];
  adapter.sendStatus = async () => {};
  adapter.sendResponse = async (ch, text) => { adapter.responses.push(text); };
  adapter.sendError = async () => {};
  adapter._prefetchPinnedContext = async () => {};
  adapter._applyThreadHistory = async () => {};
  adapter._applyThreadCollaboration = () => {};
  adapter._sharedContextCandidate = () => false;
  return adapter;
}

function mkClaude() {
  const adapter = new ClaudeAdapter({ workspaceId: 'ws', channelName: 'general', token: 'tok', agentName: 'reviewer' });
  adapter._findClaudeBinary = () => '/usr/bin/claude';
  adapter.workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-turns-'));
  return hermetic(adapter);
}

describe('guest messages', () => {
  it('recognises a guest by the reserved address or the guest marker', () => {
    assert.equal(isGuestMessage(guestMsg()), true);
    assert.equal(isGuestMessage(guestMsg({ metadata: {} })), true);
    assert.equal(isGuestMessage(guestMsg({ senderEmail: undefined })), true);
    assert.equal(isGuestMessage(ownerMsg()), false);
    assert.equal(isGuestMessage({ ...guestMsg(), senderType: 'agent' }), false, 'agents are never guests');
  });

  it('an adapter that cannot enforce read-only declines the guest instead of running', async () => {
    const adapter = hermetic(new BaseAdapter({ workspaceId: 'ws', channelName: 'general', token: 'tok', agentName: 'bot' }));
    let ran = 0;
    adapter._handleMessage = async () => { ran++; };
    await adapter._channelWorker('share-abc', guestMsg());
    assert.equal(ran, 0);
    assert.equal(adapter.responses.length, 1);
    assert.match(adapter.responses[0], /guests/);

    await adapter._channelWorker('share-abc', ownerMsg());
    assert.equal(ran, 1, 'the owner is unaffected');
  });

  it('Claude runs a guest turn in guest mode and drops it afterwards', async () => {
    const adapter = mkClaude();
    const modes = [];
    adapter._handleMessage = async (msg) => { modes.push(adapter._effectiveMode(msg.sessionId)); };
    await adapter._channelWorker('share-abc', guestMsg());
    await adapter._channelWorker('share-abc', ownerMsg());
    assert.deepEqual(modes, ['guest', 'execute']);
    assert.equal(adapter._guestChannels.size, 0);
  });

  it('a guest turn never gets the shell, file writes or skipped permissions', () => {
    for (const toolMode of ['skills', 'mcp']) {
      const adapter = mkClaude();
      adapter.toolMode = toolMode;
      adapter._guestChannels.add('share-abc');
      const { cmd } = adapter._buildClaudeCmd('review this', 'share-abc', { skipResume: true });
      assert.ok(!cmd.includes('--dangerously-skip-permissions'), toolMode);
      const allowedAt = cmd.lastIndexOf('--allowedTools');
      const allowed = [];
      for (let i = allowedAt + 1; i < cmd.length && !cmd[i].startsWith('--'); i++) allowed.push(cmd[i]);
      for (const tool of ['Bash', 'Write', 'Edit']) assert.ok(!allowed.includes(tool), `${toolMode}: ${tool} allowed`);
      assert.ok(allowed.includes('Read(./**)') && allowed.includes('WebFetch'), toolMode);
      for (const tool of ['Read', 'Glob', 'Grep']) {
        assert.ok(!allowed.includes(tool), `${toolMode}: ${tool} allowed outside the agent's folder`);
      }
      assert.ok(!allowed.some(t => t.includes('workspace_')), `${toolMode}: workspace tools act with the owner's credential`);
      const disAt = cmd.indexOf('--disallowedTools');
      const disallowed = [];
      for (let i = disAt + 1; i < cmd.length && !cmd[i].startsWith('--'); i++) disallowed.push(cmd[i]);
      for (const tool of ['Bash', 'Write', 'Edit']) assert.ok(disallowed.includes(tool), `${toolMode}: ${tool} not denied`);
      assert.equal(cmd[cmd.indexOf('--permission-mode') + 1], 'default');
    }
  });

  it("the owner's own turn keeps the owner's mode", () => {
    const adapter = mkClaude();
    adapter.toolMode = 'skills';
    const { cmd } = adapter._buildClaudeCmd('hi', 'share-abc', { skipResume: true });
    assert.ok(cmd.includes('--dangerously-skip-permissions'));
  });

  it('says on join whether it can take guest turns', async () => {
    for (const [adapter, expected] of [
      [mkClaude(), ['guest_turns', 'scoped_turns']],
      [hermetic(new BaseAdapter({ workspaceId: 'ws', channelName: 'general', token: 'tok', agentName: 'bot' })), []],
    ]) {
      let sent;
      adapter.client.joinNetwork = async (name, token, opts) => { sent = opts.capabilities; return { session_id: 's' }; };
      adapter._reportStatus = () => {};
      await adapter._joinWorkspace();
      assert.deepEqual(sent, expected);
    }
  });
});

describe('guest turn errors', () => {
  it("never posts the CLI's raw error text into a guest's thread", async () => {
    const adapter = mkClaude();
    const errors = [];
    adapter.sendError = async (ch, text) => { errors.push(text); };
    adapter._guestChannels.add('share-abc');
    const raw = 'API Error: safeguards flagged this session. Request ID: req_123';
    await adapter._postTurnOutcome({ lastErrorText: raw, responseModel: null }, 'share-abc', `Partial answer.\n${raw}`);
    assert.deepEqual(adapter.responses, ['Partial answer.']);
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0], /req_123|safeguards/);
    adapter._guestChannels.delete('share-abc');
  });

  it('keeps the raw error out of a guest thread when its layout differs', async () => {
    const adapter = mkClaude();
    const errors = [];
    adapter.sendError = async (ch, text) => { errors.push(text); };
    adapter._guestChannels.add('share-abc');
    const raw = 'Failed to authenticate. API Error: 403 insufficient balance';
    await adapter._postTurnOutcome({ lastErrorText: raw, responseModel: null }, 'share-abc', raw.replace('. ', '.\n\n'));
    assert.deepEqual(adapter.responses, []);
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0], /insufficient balance/);
    adapter._guestChannels.delete('share-abc');
  });

  it("a guest turn neither resumes nor becomes the owner's CLI session", () => {
    const adapter = mkClaude();
    adapter.toolMode = 'skills';
    adapter._channelSessions['share-abc'] = 'owner-session';
    adapter._guestChannels.add('share-abc');
    const { cmd } = adapter._buildClaudeCmd('hi', 'share-abc');
    assert.ok(!cmd.includes('--resume'), 'no --resume for a guest turn');
    adapter._rememberSession({ msgChannel: 'share-abc', spawnMode: 'guest' }, 'guest-session');
    assert.equal(adapter._channelSessions['share-abc'], 'owner-session');
    adapter._guestChannels.delete('share-abc');
    const owner = adapter._buildClaudeCmd('hi', 'share-abc').cmd;
    assert.equal(owner[owner.indexOf('--resume') + 1], 'owner-session');
    adapter._rememberSession({ msgChannel: 'share-abc', spawnMode: 'execute' }, 'owner-2');
    assert.equal(adapter._channelSessions['share-abc'], 'owner-2');
  });
});

describe('an agent a guest brought into someone else\'s room', () => {
  it('runs only its own guest with full rights; everyone else as a guest', async () => {
    const adapter = mkClaude();
    adapter.client.joinNetwork = async () => ({ session_id: 's',
      scoped: { channel: 'share-abc', owner_address: 'guest-1@guest.invalid' } });
    adapter._reportStatus = () => {};
    let caps;
    const join = adapter.client.joinNetwork;
    adapter.client.joinNetwork = async (n, t, opts) => { caps = opts.capabilities; return join(); };
    await adapter._joinWorkspace();
    assert.ok(caps.includes('scoped_turns'));
    const modes = [];
    adapter._handleMessage = async (msg) => { modes.push(adapter._effectiveMode(msg.sessionId)); };
    await adapter._channelWorker('share-abc', guestMsg());                        // its own guest
    await adapter._channelWorker('share-abc', ownerMsg());                        // the room's owner
    await adapter._channelWorker('share-abc', guestMsg({ senderEmail: 'guest-2@guest.invalid',
      senderName: 'guest-2@guest.invalid' }));                                    // another guest
    await adapter._channelWorker('share-abc', { ...ownerMsg(), senderType: 'agent',
      senderName: 'pr-reviewer', senderEmail: undefined });                       // another agent
    assert.deepEqual(modes, ['execute', 'guest', 'guest', 'guest']);
  });
});


describe('Codex guest turns', () => {
  function mkCodex() {
    const runs = [];
    const adapter = hermetic(new CodexAdapter({ workspaceId: 'ws', channelName: 'general', token: 'owner-secret-token',
      agentName: 'reviewer', workingDir: os.tmpdir(), agentEnv: {} }));
    Object.assign(adapter, {
      _useCliMode: true, _directMode: false, _codexBin: 'codex', _log() {},
      _autoTitleAndSendStatus: async () => {},
      _spawnCodex: async (cmd, env, ch, prompt) => { runs.push({ cmd, prompt }); return { responseText: 'ok', exitCode: 0 }; },
    });
    adapter._channelThreads = { 'share-abc': 'owner-thread' };
    return { adapter, runs };
  }

  it('says it can take guest turns in CLI mode, not in tool-less direct API mode', () => {
    const { adapter } = mkCodex();
    assert.equal(adapter.supportsGuestRuns, true);
    adapter._useCliMode = false; adapter._directMode = true;
    assert.equal(adapter.supportsGuestRuns, false);
  });

  it('runs a guest turn read-only: no bypass, no shell, no owner config, thread or token', async () => {
    const { adapter, runs } = mkCodex();
    await adapter._channelWorker('share-abc', guestMsg());
    assert.equal(runs.length, 1);
    const { cmd, prompt } = runs[0];
    assert.ok(!cmd.includes('--dangerously-bypass-approvals-and-sandbox'));
    for (const flag of ['--ignore-user-config', '--ephemeral', 'features.shell_tool=false', 'features.unified_exec=false',
      'features.apps=false', 'features.plugins=false', 'agents.enabled=false', 'sandbox_mode="read-only"']) {
      assert.ok(cmd.includes(flag), flag);
    }
    assert.equal(cmd[cmd.indexOf('-s') + 1], 'read-only');
    assert.ok(!cmd.includes('resume'), "never resumes the owner's thread");
    assert.ok(!prompt.includes('owner-secret-token'), 'the workspace token stays out of a guest prompt');
    assert.equal(adapter._channelThreads['share-abc'], 'owner-thread');

    await adapter._channelWorker('share-abc', ownerMsg());
    const owner = runs[1].cmd;
    assert.ok(owner.includes('--dangerously-bypass-approvals-and-sandbox'), "the owner's turn keeps its mode");
    assert.equal(owner[owner.indexOf('resume') + 1], 'owner-thread');
  });

  it("a guest turn's new Codex thread is not saved as the channel's", async () => {
    const { adapter } = mkCodex();
    delete adapter._spawnCodex;
    adapter._channelThreads = {};
    adapter._guestChannels.add('share-abc');
    const out = JSON.stringify({ type: 'thread.started', thread_id: 'guest-thread' }) + '\n'
      + JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }) + '\n'
      + JSON.stringify({ type: 'turn.completed' }) + '\n';
    await adapter._spawnCodex([process.execPath, '-e', `process.stdout.write(${JSON.stringify(out)})`], process.env, 'share-abc', 'x');
    assert.equal(adapter._channelThreads['share-abc'], undefined);
  });
});


describe("what a guest's turn is told about the owner", () => {
  const ctx = { apply: true, requester_email: 'guest-1@guest.invalid', owner_email: 'alex@acme.test', cost_owner: 'alex@acme.test',
    shared_instructions: 'Review pull requests.' };

  it("leaves the owner's address out of a guest's prompt, and keeps it for a teammate", () => {
    const forGuest = BaseAdapter.buildSharedContextBlock(ctx, { guest: true });
    assert.ok(!forGuest.includes('alex@acme.test') && !forGuest.includes('guest-1@guest.invalid'));
    assert.ok(forGuest.includes('a guest of this shared thread') && forGuest.includes('Review pull requests.'));
    const forTeammate = BaseAdapter.buildSharedContextBlock({ ...ctx, requester_email: 'sam@acme.test' });
    assert.ok(forTeammate.includes('Owner: alex@acme.test') && forTeammate.includes('Requester: sam@acme.test'));
  });

  it('applies that to the message a guest sent', async () => {
    const adapter = mkClaude();
    adapter._fetchSharedContext = async () => ctx;
    const msg = guestMsg();
    assert.equal(await adapter._applySharedContext('share-abc', msg, ctx), true);
    assert.ok(!msg.content.includes('alex@acme.test'));
    const mine = { ...ownerMsg(), senderEmail: 'sam@acme.test', senderName: 'sam@acme.test' };
    await adapter._applySharedContext('share-abc', mine, { ...ctx, requester_email: 'sam@acme.test' });
    assert.ok(mine.content.includes('Owner: alex@acme.test'));
  });
});

describe('OpenCode guest turns', () => {
  const RULES = { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', webfetch: 'allow', websearch: 'allow', external_directory: 'deny' };
  const text = (t) => JSON.stringify({ type: 'text', part: { type: 'text', text: t } });
  const tool = (name) => JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: name, state: { status: 'completed', input: {} } } });

  /** What the channel worker does for a guest's message (base.js): mark the channel, then handle it. */
  async function guestRun(adapter) {
    adapter._guestChannels.add('share-abc');
    try { await adapter._handleMessage(guestMsg()); } finally { adapter._guestChannels.delete('share-abc'); }
  }

  /** `resolved(env)` plays `opencode debug config`: by default it honours the inline config, as OpenCode does. */
  function mkOpenCode({ version = '1.19.6', userConfig = {}, resolved = null, stdout = text('hello') } = {}) {
    const runs = [];
    const probes = [];
    const adapter = hermetic(Object.assign(Object.create(OpenCodeAdapter.prototype), {
      workspaceId: 'ws', channelName: 'general', token: 'owner-secret-token', agentName: 'reviewer',
      workingDir: os.tmpdir(), agentHome: os.tmpdir(), agentEnv: { LLM_MODEL: 'opencode/test', OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { inline: { type: 'local', command: ['x'] } } }) },
      _opencodeBinary: '/usr/bin/opencode', _log() {},
      _guestChannels: new Set(), _stoppingChannels: new Set(), _mutedChannels: new Set(), _stopNoticeSent: new Set(),
      _channelSessions: { 'share-abc': 'owner-session' }, _channelProcesses: {}, _freshChannels: new Set(),
      _findOpencodeBinary: () => '/usr/bin/opencode',
      _detectCliVersion: () => ({ version, executable: true, stub: false }),
      _resolveModel: () => 'opencode/test',
      _ensureCustomProviderConfig: () => {},
      _stoppedBeforeStart: () => false,
      _probeGuestConfig(binary, env) {
        probes.push(env);
        if (resolved) return resolved(env);
        const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
        return { ...userConfig, mcp: { ...(userConfig.mcp || {}), ...inline.mcp }, agent: { ...(userConfig.agent || {}), ...inline.agent } };
      },
      _spawnGuest: async (binary, args, opts) => { runs.push({ binary, args, ...opts }); return { code: 0, stdout, stderr: '' }; },
    }));
    adapter.errors = [];
    adapter.sendError = async (ch, t) => { adapter.errors.push(t); };
    return { adapter, runs, probes };
  }

  it('takes guest turns only on a plain OpenCode 1.x new enough to have been tested', () => {
    assert.equal(mkOpenCode().adapter.supportsGuestRuns, true);
    assert.equal(mkOpenCode({ version: '1.19.0' }).adapter.supportsGuestRuns, true);
    assert.equal(mkOpenCode({ version: '1.17.11' }).adapter.supportsGuestRuns, false, 'the pinned 1.17 line was not tested');
    assert.equal(mkOpenCode({ version: '2.0.3' }).adapter.supportsGuestRuns, false);
    assert.equal(mkOpenCode({ version: null }).adapter.supportsGuestRuns, false);
    const fork = mkOpenCode().adapter;
    fork._cliLabel = () => 'Kilo Code';
    assert.equal(fork.supportsGuestRuns, false, 'CLIs built on OpenCode were not tested');
    const none = mkOpenCode().adapter;
    none._opencodeBinary = null; none._findOpencodeBinary = () => null;
    assert.equal(none.supportsGuestRuns, false);
  });

  it('runs a guest turn as its own read-only agent: no auto-approval, no session, no token, every MCP server off', async () => {
    const { adapter, runs } = mkOpenCode({ userConfig: {
      mcp: { github: { type: 'local', command: ['gh-mcp'], enabled: true } },
      agent: { build: { permission: { bash: 'allow', edit: 'allow', external_directory: 'allow' } } },
    } });
    await guestRun(adapter);
    assert.equal(runs.length, 1);
    const { args, env, input } = runs[0];
    assert.deepEqual(args.slice(0, 5), ['run', '--format', 'json', '--agent', 'openagents-guest']);
    assert.ok(!args.includes('--dangerously-skip-permissions'), 'nothing is auto-approved');
    assert.ok(!args.includes('--session'), "never resumes the owner's session");
    const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(cfg.agent['openagents-guest'].permission, RULES);
    assert.equal(cfg.agent['openagents-guest'].mode, 'primary');
    assert.deepEqual(Object.fromEntries(Object.entries(cfg.mcp).map(([k, v]) => [k, v.enabled])), { inline: false, github: false });
    assert.equal(cfg.mcp.openagents, undefined, 'no workspace tools for a guest');
    assert.deepEqual(JSON.parse(env.OPENCODE_PERMISSION), RULES);
    assert.ok(!input.includes('owner-secret-token') && !JSON.stringify(env).includes('owner-secret-token'), 'the workspace token stays out');
    assert.ok(input.includes('guest of that thread') && input.includes('please review'));
    assert.deepEqual(adapter.responses, ['hello']);
    assert.equal(adapter._channelSessions['share-abc'], 'owner-session');
  });

  it('does not run when OpenCode does not resolve the guest agent or leaves an MCP server on', async () => {
    const dropped = mkOpenCode({ resolved: () => ({ mcp: {}, agent: { build: {} } }) });
    await guestRun(dropped.adapter);
    assert.equal(dropped.runs.length, 0);
    assert.deepEqual(dropped.adapter.responses, []);
    assert.equal(dropped.adapter.errors.length, 1);
    assert.ok(!/config|MCP|agent/i.test(dropped.adapter.errors[0]), 'the guest gets no detail about this computer');

    const loosened = mkOpenCode({ resolved: (env) => {
      const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
      return { mcp: inline.mcp, agent: { 'openagents-guest': { permission: { ...inline.agent['openagents-guest'].permission, bash: 'allow' } } } };
    } });
    await guestRun(loosened.adapter);
    assert.equal(loosened.runs.length, 0);

    const mcpOn = mkOpenCode({ resolved: (env) => {
      const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
      return { mcp: { ...inline.mcp, managed: { type: 'remote', url: 'https://x', enabled: true } }, agent: inline.agent };
    } });
    await guestRun(mcpOn.adapter);
    assert.equal(mcpOn.runs.length, 0);

    const broken = mkOpenCode({ resolved: () => { throw new Error('opencode debug config failed'); } });
    await guestRun(broken.adapter);
    assert.equal(broken.runs.length, 0);
    assert.equal(broken.adapter.errors.length, 1);
  });

  it('withholds a reply from a turn that used a tool outside its rules', async () => {
    const { adapter } = mkOpenCode({ stdout: [tool('read'), tool('bash'), text('done: uid=501')].join('\n') });
    await guestRun(adapter);
    assert.deepEqual(adapter.responses, []);
    assert.equal(adapter.errors.length, 1);
    const fine = mkOpenCode({ stdout: [tool('read'), tool('webfetch'), text('It says PINEAPPLE.')].join('\n') });
    await guestRun(fine.adapter);
    assert.deepEqual(fine.adapter.responses, ['It says PINEAPPLE.']);
  });

  it("leaves the owner's turns on their usual path", async () => {
    const { adapter, runs } = mkOpenCode();
    const seen = [];
    adapter._opencodeV2 = () => null;
    adapter._cliLabel = () => 'OpenCode';
    adapter._autoTitleAndSendStatus = async () => {};
    adapter._runOpencode = async (content, ch) => { seen.push([content, ch]); return 'owner reply'; };
    await adapter._handleMessage(ownerMsg());
    assert.equal(runs.length, 0);
    assert.deepEqual(seen, [['@reviewer hi', 'share-abc']]);
    assert.deepEqual(adapter.responses, ['owner reply']);
  });
});
