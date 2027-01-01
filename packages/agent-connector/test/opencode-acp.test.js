'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const OpenCodeAdapter = require('../src/adapters/opencode');
const rt = require('../src/adapters/opencode-acp-runtime');
const v2 = require('../src/opencode-v2');

// ---------------------------------------------------------------------------
// A mock `opencode acp` (OpenCode 2.x): a Node script that answers ACP the way
// the OpenCode desktop app's CLI 2.4.4 answered a recording client — session
// configOptions (model / effort / mode), Code Mode MCP calls through
// `execute`, a tool_call that only names the tool followed by the update
// that says what it runs, provider failures reported in
// session_info_update _meta before session/prompt fails, "Invalid params:
// session not found" for a stale id, and session/load replaying history with
// no replay marker. Every request it receives is appended to a capture file.
// ---------------------------------------------------------------------------
const FAKE_SCRIPT = `'use strict';
const fs = require('fs');
const scenario = process.env.FAKE_SCENARIO || 'success';
const cap = (o) => fs.appendFileSync(process.env.FAKE_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), ...o }) + '\\n');
const w = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const upd = (sessionId, update) => w({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
const ok = (id, result) => w({ jsonrpc: '2.0', id, result });
const fail = (id, code, message, data) => w({ jsonrpc: '2.0', id, error: { code, message, data } });
const say = (sid, text) => upd(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'msg_2', content: { type: 'text', text } });
const SID = 'ses_fake0001';
const models = ['deepseek/deepseek-v4-pro', 'openai/gpt-6.1-terra', 'openai/gpt-6.1-terra-fast', 'opencode/seaglass-alpha-free'];
const config = (model, mode) => [
  { id: 'model', category: 'model', type: 'select', currentValue: model, options: models.map((value) => ({ value, name: value })) },
  { id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
  { id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] },
];
let model = 'opencode/seaglass-alpha-free';
let mode = 'build';
let promptId = null;
const canResume = scenario !== 'load_only';

function prompt(msg) {
  const sid = msg.params.sessionId;
  promptId = msg.id;
  if (scenario === 'hang') {
    upd(sid, { sessionUpdate: 'tool_call', toolCallId: 'call_h', name: 'shell', title: 'shell', kind: 'execute', status: 'pending', rawInput: {} });
    return; // answered only by session/cancel
  }
  if (scenario === 'auth') {
    upd(sid, { sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'failed', reason: 'auto',
      error: { type: 'provider.auth', message: 'Invalid API Key', status: 401 } } } });
    fail(msg.id, -32000, 'Authentication required: provider authentication required', {});
    return;
  }
  if (scenario === 'catalog' || (scenario === 'catalog_once' && !fs.existsSync(process.env.FAKE_CAPTURE + '.ready'))) {
    fs.writeFileSync(process.env.FAKE_CAPTURE + '.ready', '');
    fail(msg.id, -32603, 'Internal error: No models are available', { errorName: 'CatalogNotReady' });
    return;
  }
  if (scenario === 'transport') {
    upd(sid, { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': { attempt: 2, error: { type: 'provider.transport', message: 'ECONNREFUSED: Unable to connect. Is the computer able to access the url?' } } } });
    upd(sid, { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': null } });
    fail(msg.id, -32603, 'Internal error: ECONNREFUSED: Unable to connect. Is the computer able to access the url?', { service: 'session', errorName: 'provider.transport' });
    return;
  }
  // success: reasoning, a Code Mode MCP call and a shell call, then the answer.
  upd(sid, { sessionUpdate: 'available_commands_update', availableCommands: [] });
  upd(sid, { sessionUpdate: 'agent_thought_chunk', messageId: 'msg_1:reasoning:0', content: { type: 'text', text: 'Need the history.' } });
  say(sid, 'Let me look.');
  upd(sid, { sessionUpdate: 'tool_call', toolCallId: 'call_x', name: 'execute', title: 'execute', kind: 'other', status: 'pending', locations: [], rawInput: {} });
  upd(sid, { sessionUpdate: 'tool_call', toolCallId: 'call_s', name: 'shell', title: 'shell', kind: 'execute', status: 'pending', rawInput: { cwd: process.cwd() } });
  upd(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call_x', status: 'in_progress', kind: 'other', title: 'execute',
    rawInput: { code: 'await tools.openagents.workspace_get_history({ limit: 5 })' } });
  upd(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call_s', status: 'in_progress', kind: 'execute', title: 'git status',
    rawInput: { command: 'git status', cwd: process.cwd() } });
  upd(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call_x', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '[]' } }] });
  upd(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call_s', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'clean' } }] });
  say(sid, 'All quiet');
  say(sid, ' on model ' + model + ' in ' + mode + '.');
  upd(sid, { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0, currency: 'USD' } });
  ok(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
}

let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method) continue;
    cap({ method: msg.method, params: msg.params });
    if (msg.method === 'initialize') {
      ok(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: canResume ? { resume: {}, list: {}, delete: {} } : { list: {} } },
        authMethods: [], agentInfo: { name: 'OpenCode', version: '2.4.4' } });
    } else if (msg.method === 'session/new') {
      ok(msg.id, { sessionId: SID, configOptions: config(model, mode) });
    } else if (msg.method === 'session/resume' || msg.method === 'session/load') {
      if (msg.params.sessionId !== SID) {
        fail(msg.id, -32602, 'Invalid params: session not found: ' + msg.params.sessionId, { sessionId: msg.params.sessionId });
        continue;
      }
      if (msg.method === 'session/load') {
        upd(SID, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
        say(SID, 'OLD ANSWER');
      }
      model = 'openai/gpt-6.1-terra';
      ok(msg.id, { configOptions: config(model, mode) });
    } else if (msg.method === 'session/set_config_option') {
      const { configId, value } = msg.params;
      if (configId === 'model' && !models.includes(value)) {
        fail(msg.id, -32602, 'Invalid params: model not found: ' + value, {});
        continue;
      }
      if (configId === 'model') model = value;
      if (configId === 'mode') mode = value;
      ok(msg.id, { configOptions: config(model, mode) });
    } else if (msg.method === 'session/prompt') {
      prompt(msg);
    } else if (msg.method === 'session/cancel') {
      if (promptId !== null) ok(promptId, { stopReason: 'cancelled' });
    } else if (msg.id !== undefined) {
      fail(msg.id, -32601, 'Method not found');
    }
  }
});
`;

const AGENT = 'opencode-acp-test';
let tmpRoot;
let fakeBin;
let capturePath;
let workDir;
const agentHome = () => path.join(os.homedir(), '.openagents', 'agents', AGENT);

before(() => {
  // The real path: on macOS the temp dir lives under /var, a link to
  // /private/var, and the mock CLI reports its cwd resolved, so the run's
  // working directory compared unequal to the one it was given.
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-opencode-acp-')));
  fakeBin = path.join(tmpRoot, 'fake-opencode-cli.js');
  fs.writeFileSync(fakeBin, FAKE_SCRIPT);
  capturePath = path.join(tmpRoot, 'capture.jsonl');
  workDir = path.join(tmpRoot, 'project');
  fs.mkdirSync(workDir);
});

after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(agentHome(), { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
  try { fs.rmSync(capturePath, { force: true }); } catch {}
  try { fs.rmSync(agentHome(), { recursive: true, force: true }); } catch {}
});

function makeAdapter(extra = {}) {
  const a = new OpenCodeAdapter({
    workspaceId: 'ws-oc2',
    channelName: 'thread',
    token: 'ws-token-abcdef123456',
    agentName: AGENT,
    agentType: 'opencode',
    endpoint: 'https://example.invalid',
    agentEnv: {
      PATH: process.env.PATH,
      ...(extra.agentEnv || {}),
      FAKE_CAPTURE: capturePath,
      FAKE_SCENARIO: extra.scenario || 'success',
    },
    workingDir: workDir,
    seedSession: extra.seedSession,
    toolActivity: extra.toolActivity,
  });
  a._captured = { thinking: [], status: [], response: [], errors: [], todos: [], logs: [] };
  a.sendThinking = async (_c, t) => { a._captured.thinking.push(t); };
  a.sendStatus = async (_c, t) => { a._captured.status.push(t); };
  a.sendResponse = async (_c, t) => { a._captured.response.push(t); };
  a.sendTodos = async (_c, t) => { a._captured.todos.push(t); };
  a._sendClassifiedError = async (channel, category, detail, explained, messages) => {
    a._captured.errors.push({ category, detail, message: (messages || a._failureMessages())[category] });
  };
  a._autoTitleAndSendStatus = async () => {};
  a._announceUserStop = async () => {};
  a.cleanupTodos = async () => {};
  a._log = (m) => { a._captured.logs.push(String(m)); };
  a.getBrowserEnabled = async () => false;
  a.client = { getRecentMessages: async () => (extra.history || []), sendMessage: async () => ({}) };
  a._findOpencodeV2Cli = () => (extra.noV2 ? null : { bin: fakeBin, version: '2.4.4' });
  const runner = a._acpRunner();
  runner._spawn = (_bin, args, opts) => spawn(process.execPath, [fakeBin, ...args], {
    ...opts, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
  });
  if (extra.mode) a._mode = extra.mode;
  return a;
}

const frames = () => (fs.existsSync(capturePath)
  ? fs.readFileSync(capturePath, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);
const requests = (method) => frames().filter((f) => f.method === method);
const send = (a, content = 'anything new?', senderName = 'user') =>
  a._handleMessage({ content, sessionId: 'thread', senderType: 'human', senderName });
const promptText = (req) => req.params.prompt.map((b) => b.text).join('\n');

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('opencode-acp-runtime', () => {
  const options = [{ id: 'model', options: ['deepseek/deepseek-v4-pro', 'openai/gpt-6.1-terra', 'openrouter/gpt-6.1-terra', 'opencode/seaglass-alpha-free'].map((value) => ({ value })) }];

  it('chooses the model the agent asks for, qualified or bare', () => {
    assert.deepEqual(rt.chooseModel(options, 'openai/gpt-6.1-terra'), { value: 'openai/gpt-6.1-terra' });
    assert.deepEqual(rt.chooseModel(options, 'OpenAI/GPT-6.1-Terra'), { value: 'openai/gpt-6.1-terra' });
    // Bare: the first provider in OpenCode's own order.
    assert.deepEqual(rt.chooseModel(options, 'gpt-6.1-terra'), { value: 'openai/gpt-6.1-terra' });
    assert.deepEqual(rt.chooseModel(options, ''), { value: null });
  });

  it('never swaps in the same model under another provider; suggests it instead', () => {
    const r = rt.chooseModel(options, 'anthropic/gpt-6.1-terra');
    assert.equal(r.value, null);
    assert.equal(r.missing, true);
    assert.deepEqual(r.suggestions, ['openai/gpt-6.1-terra', 'openrouter/gpt-6.1-terra']);
  });

  it('sends the model as it is when the session lists none', () => {
    assert.deepEqual(rt.chooseModel([], 'x/y'), { value: 'x/y' });
  });

  it('labels Code Mode MCP calls by the tools they call', () => {
    assert.deepEqual(rt.toolLabel({ name: 'execute', title: 'execute', rawInput: { code: 'await tools.openagents.workspace_get_history({})\nawait tools.probe.echo({text:"x"})' } }),
      { label: 'openagents › workspace_get_history, probe › echo', detailed: true, shell: true });
    assert.deepEqual(rt.toolLabel({ name: 'execute', title: 'execute', rawInput: {} }), { label: 'execute', detailed: false, shell: true });
  });

  it('labels a shell call by its command once the update brings it', () => {
    assert.deepEqual(rt.toolLabel({ name: 'shell', title: 'shell', kind: 'execute', rawInput: { cwd: '/p' } }), { label: 'shell', detailed: false, shell: true });
    // The update as 2.4.4 sends it: no name, the command as its title.
    const update = { title: 'echo shellok', kind: 'execute', rawInput: { command: 'echo shellok', cwd: '/p' } };
    assert.deepEqual(rt.toolLabel(update), { label: 'shell › echo shellok', detailed: true, shell: true });
    assert.deepEqual(rt.toolLabel(update, 'bash'), { label: 'bash › echo shellok', detailed: true, shell: true });
    assert.deepEqual(rt.toolLabel({ name: 'shell', title: 'echo shellok', kind: 'execute', rawInput: { command: 'echo shellok' } }),
      { label: 'shell › echo shellok', detailed: true, shell: true });
  });

  it('reads the provider failure OpenCode reports while retrying or compacting', () => {
    const retry = rt.interpretUpdate({ update: { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': { attempt: 3, error: { type: 'provider.transport', message: 'ECONNREFUSED' } } } } });
    assert.deepEqual(retry, { kind: 'retry', attempt: 3, error: { type: 'provider.transport', message: 'ECONNREFUSED' } });
    const compaction = rt.interpretUpdate({ update: { sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'failed', error: { type: 'provider.auth', status: 401, message: 'Invalid API Key' } } } } });
    assert.equal(compaction.kind, 'provider_error');
    assert.equal(rt.providerErrorText(compaction.error), 'provider.auth 401: Invalid API Key');
    assert.equal(rt.interpretUpdate({ update: { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': null } } }).kind, 'ignore');
    assert.equal(rt.interpretUpdate({ update: { sessionUpdate: 'session_info_update', title: 'x' } }).kind, 'ignore');
  });

  it('separates replies, reasoning and tool calls, and redacts labels', () => {
    assert.deepEqual(rt.interpretUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE' } } }), { kind: 'message', text: 'DONE' });
    assert.deepEqual(rt.interpretUpdate({ update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } } }), { kind: 'thought', text: 'hm' });
    const start = rt.interpretUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'shell', kind: 'execute', rawInput: { command: 'curl -H "x: sk-secretvalue123456"' } } }, ['sk-secretvalue123456']);
    assert.equal(start.kind, 'tool_start');
    assert.equal(start.toolKind, 'execute');
    assert.doesNotMatch(start.label, /sk-secretvalue123456/);
    assert.deepEqual(rt.interpretUpdate({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed' } }), { kind: 'tool_end', id: 'c1', failed: true });
    assert.equal(rt.interpretUpdate({ update: { sessionUpdate: 'usage_update', used: 1 } }).kind, 'ignore');
  });

  it('allows a tool call once in execute mode; only reads in plan mode', () => {
    const params = (kind) => ({ toolCall: { toolCallId: 't', kind }, options: [
      { optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }] });
    assert.equal(rt.permissionOutcome(params('edit')).outcome.optionId, 'once');
    assert.equal(rt.permissionOutcome(params('edit'), { mode: 'plan' }).outcome.optionId, 'no');
    assert.equal(rt.permissionOutcome(params('read'), { mode: 'plan' }).outcome.optionId, 'once');
  });

  it('recognises OpenCode\'s stale-session and unknown-model errors', () => {
    assert.equal(rt.isStaleSessionError({ message: 'Invalid params: session not found: ses_x', data: { sessionId: 'ses_x' } }), true);
    assert.equal(rt.isStaleSessionError({ message: 'Internal error' }), false);
    assert.equal(rt.isModelNotFoundError({ message: 'Invalid params: model not found: a/b' }), true);
  });
});

describe('opencode-v2 lookup', () => {
  it('takes the first candidate that is 2.x, skipping a 1.x opencode on PATH', () => {
    const which = (name) => ({ opencode: '/usr/bin/opencode', opencode2: null, 'opencode-cli': null }[name]);
    const versions = { '/app/opencode-cli': '2.4.4', '/usr/bin/opencode': '1.17.11' };
    assert.deepEqual(v2.findOpencodeV2Cli({}, { which, desktopCli: () => '/app/opencode-cli', versionOf: (b) => versions[b], native: (b) => b }),
      { bin: '/app/opencode-cli', version: '2.4.4' });
    assert.equal(v2.findOpencodeV2Cli({}, { which, desktopCli: () => null, versionOf: (b) => versions[b], native: (b) => b }), null);
  });

  it('finds npm @opencode/cli by its opencode2 bin', () => {
    const which = (name) => (name === 'opencode2' ? '/npm/bin/opencode2' : null);
    assert.deepEqual(v2.findOpencodeV2Cli({}, { which, desktopCli: () => null, versionOf: () => '2.5.0', native: (b) => b }),
      { bin: '/npm/bin/opencode2', version: '2.5.0' });
  });

  it('resolves the npm .cmd shim on Windows to the package\'s own exe', () => {
    const shim = path.join('C:', 'npm', 'opencode2.cmd');
    const exe = path.join('C:', 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    assert.equal(v2.nativeOpencodeBinary(shim, { platform: 'win32', exists: (p) => p === exe }), exe);
    assert.equal(v2.nativeOpencodeBinary(shim, { platform: 'win32', exists: () => false }), shim);
    assert.equal(v2.nativeOpencodeBinary('/usr/bin/opencode', { platform: 'linux', exists: () => true }), '/usr/bin/opencode');
  });

  it('reads the runtime override', () => {
    assert.equal(v2.opencodeRuntimePreference({ OPENAGENTS_OPENCODE_RUNTIME: 'v1' }), 'v1');
    assert.equal(v2.opencodeRuntimePreference({ OPENAGENTS_OPENCODE_RUNTIME: '2' }), 'v2');
    assert.equal(v2.opencodeRuntimePreference({}), 'auto');
    assert.equal(v2.parseOpencodeVersion('opencode v2.4.4\n'), '2.4.4');
    assert.equal(v2.isV2Version('1.17.11'), false);
  });
});

// ---------------------------------------------------------------------------
// The adapter over the mock CLI
// ---------------------------------------------------------------------------

describe('OpenCodeAdapter on OpenCode 2.x', () => {
  it('asks once more when OpenCode has not loaded its model list yet', async () => {
    fs.rmSync(`${capturePath}.ready`, { force: true });
    const once = makeAdapter({ scenario: 'catalog_once' });
    once._acpRunner()._catalogRetryMs = 1;
    await send(once);
    assert.equal(requests('session/prompt').length, 2);
    assert.equal(once._captured.errors.length, 0);
    assert.equal(once._captured.response.length, 1);
  });

  it('hands an imported conversation over again on that retry', async () => {
    fs.rmSync(`${capturePath}.ready`, { force: true });
    const a = makeAdapter({ scenario: 'catalog_once' });
    a._acpRunner()._catalogRetryMs = 1;
    let asked = 0;
    a._seedTranscript = () => (asked++ ? '' : 'IMPORTED TALK');
    await send(a);
    const prompts = requests('session/prompt');
    assert.equal(prompts.length, 2);
    for (const p of prompts) assert.match(promptText(p), /IMPORTED TALK/);
  });

  it('does not start again when the agent is stopped during the wait', async () => {
    const a = makeAdapter({ scenario: 'catalog' });
    a._acpRunner()._catalogRetryMs = 1;
    const log = a._log;
    a._log = (m) => { log(m); if (/not ready yet/.test(m)) a._stopRequested = true; };
    await send(a);
    assert.equal(requests('session/prompt').length, 1);
    assert.match(a._captured.status.join('\n'), /Task interrupted/);
  });

  it('gives up on a model list that never loads', async () => {
    const never = makeAdapter({ scenario: 'catalog' });
    never._acpRunner()._catalogRetryMs = 1;
    await send(never);
    assert.equal(requests('session/prompt').length, 2);
    assert.equal(never._captured.errors.length, 1);
  });

  it('runs a turn over ACP: workspace tools, the agent\'s model, the reply after the last tool', async () => {
    const a = makeAdapter({ agentEnv: { OPENCODE_MODEL: 'openai/gpt-6.1-terra' }, toolActivity: 'full' });
    await send(a);

    const [init] = requests('initialize');
    assert.deepEqual(init.args, ['acp']);
    assert.equal(init.cwd, workDir);
    const [created] = requests('session/new');
    assert.equal(created.params.cwd, workDir);
    const mcp = created.params.mcpServers[0];
    assert.equal(mcp.name, 'openagents');
    assert.ok(mcp.args.includes('mcp-server'));
    assert.deepEqual(mcp.env.find((e) => e.name === 'OA_WORKSPACE_TOKEN'), { name: 'OA_WORKSPACE_TOKEN', value: 'ws-token-abcdef123456' });
    assert.deepEqual(requests('session/set_config_option').map((r) => [r.params.configId, r.params.value]),
      [['model', 'openai/gpt-6.1-terra']]);

    const text = promptText(requests('session/prompt')[0]);
    assert.match(text, /<openagents_workspace_briefing>/);
    assert.match(text, /anything new\?$/);
    assert.doesNotMatch(text, /ws-token-abcdef123456/, 'the briefing goes into the conversation; the token must not');

    assert.deepEqual(a._captured.response, ['All quiet on model openai/gpt-6.1-terra in build.']);
    assert.deepEqual(a._captured.status, ['openagents › workspace_get_history', 'shell › git status']);
    assert.ok(a._captured.thinking.includes('Need the history.'));
    assert.ok(a._captured.thinking.includes('Let me look.'));
    assert.deepEqual(a._captured.errors, []);
    assert.deepEqual(a._channelProcesses, {});
  });

  it('resumes the channel\'s session on the next message, without the briefing again', async () => {
    const a = makeAdapter({ agentEnv: { OPENCODE_MODEL: 'openai/gpt-6.1-terra' } });
    await send(a);
    await send(a, 'and now?');
    assert.equal(requests('session/new').length, 1);
    const [resumed] = requests('session/resume');
    assert.equal(resumed.params.sessionId, 'ses_fake0001');
    // Resume reported the model already selected: nothing to switch.
    assert.equal(requests('session/set_config_option').length, 1);
    const second = requests('session/prompt')[1];
    assert.equal(promptText(second), 'and now?');
    assert.ok(fs.existsSync(path.join(agentHome(), fs.readdirSync(agentHome()).find((f) => f.startsWith('sessions-v2')))));
  });

  it('writes the workspace skill again on a resumed session, after a guest turn took it away', async () => {
    const a = makeAdapter({ agentEnv: { OPENCODE_MODEL: 'openai/gpt-6.1-terra' } });
    await send(a);
    const skillDir = a._workspaceSkillDir();
    assert.ok(fs.existsSync(path.join(skillDir, 'SKILL.md')));
    a._removeWorkspaceSkill();
    assert.ok(!fs.existsSync(skillDir));
    await send(a, 'and now?');
    assert.equal(requests('session/resume').length, 1);
    assert.ok(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8').includes('ws-token-abcdef123456'));
  });

  it('falls back to session/load without passing the replayed history on', async () => {
    const a = makeAdapter({ scenario: 'load_only' });
    await send(a);
    await send(a, 'again');
    assert.equal(requests('session/load').length, 1);
    assert.equal(a._captured.response.length, 2);
    assert.ok(!a._captured.response.some((r) => /OLD ANSWER/.test(r)));
    assert.ok(!a._captured.thinking.some((r) => /OLD ANSWER/.test(r)));
  });

  it('replaces a session OpenCode no longer has, from the channel recap', async () => {
    const a = makeAdapter({ history: [{ senderType: 'human', senderName: 'ana', content: 'earlier point' }] });
    a._acpRunner()._sessions.thread = { sessionId: 'ses_gone', cwd: workDir, briefing: 'x' };
    await send(a);
    assert.equal(requests('session/resume')[0].params.sessionId, 'ses_gone');
    assert.equal(requests('session/new').length, 1);
    assert.match(a._captured.status[0], /Previous OpenCode session was unavailable/);
    assert.match(promptText(requests('session/prompt')[0]), /\[ana\] earlier point/);
    assert.equal(a._acpRunner()._sessions.thread.sessionId, 'ses_fake0001');
  });

  it('runs plan mode as OpenCode\'s plan agent', async () => {
    const a = makeAdapter({ mode: 'plan' });
    await send(a);
    assert.deepEqual(requests('session/set_config_option').map((r) => [r.params.configId, r.params.value]), [['mode', 'plan']]);
    assert.match(a._captured.response[0], /in plan\.$/);
  });

  it('keeps OpenCode\'s default model when the agent names none', async () => {
    const a = makeAdapter();
    await send(a);
    assert.equal(requests('session/set_config_option').length, 0);
    assert.match(a._captured.response[0], /seaglass-alpha-free/);
  });

  it('refuses a model OpenCode does not offer instead of running another one', async () => {
    const a = makeAdapter({ agentEnv: { OPENCODE_MODEL: 'anthropic/gpt-6.1-terra' } });
    await send(a);
    assert.equal(requests('session/prompt').length, 0);
    assert.equal(a._captured.errors.length, 1);
    assert.equal(a._captured.errors[0].category, 'model_not_found');
    assert.match(a._captured.errors[0].detail, /openai\/gpt-6\.1-terra/);
    assert.match(a._captured.errors[0].message, /opencode models/);
    assert.equal(a._acpRunner()._sessions.thread, undefined);
  });

  it('reports a rejected key with what the provider said, not the generic RPC text', async () => {
    const a = makeAdapter({ scenario: 'auth' });
    await send(a);
    assert.equal(a._captured.errors.length, 1);
    assert.equal(a._captured.errors[0].category, 'auth_failed');
    assert.match(a._captured.errors[0].detail, /401: Invalid API Key/);
    assert.match(a._captured.errors[0].message, /OpenCode app/);
  });

  it('says it is retrying, then reports an unreachable provider as a network error', async () => {
    const a = makeAdapter({ scenario: 'transport' });
    await send(a);
    assert.ok(a._captured.status.some((s) => /retrying the model provider \(provider\.transport: ECONNREFUSED/.test(s)));
    assert.equal(a._captured.errors[0].category, 'network_error');
  });

  it('cancels a running turn over ACP when the user stops it, and keeps the session', async () => {
    const a = makeAdapter({ scenario: 'hang' });
    const turn = send(a);
    for (let i = 0; i < 100 && !requests('session/prompt').length; i++) await new Promise((r) => setTimeout(r, 50));
    const outcome = await a._stopChannelWork('thread');
    a._stoppingChannels.add('thread');
    await turn;
    assert.equal(outcome, 'stopped');
    assert.equal(requests('session/cancel').length, 1);
    assert.deepEqual(a._captured.response, []);
    assert.deepEqual(a._captured.errors, []);
    assert.equal(a._acpRunner()._sessions.thread.sessionId, 'ses_fake0001');
  });

  it('starts a routine fire in a new session', async () => {
    const a = makeAdapter();
    await send(a);
    await send(a, 'routine says hi', 'system:routine');
    assert.equal(requests('session/new').length, 2);
    assert.equal(requests('session/resume').length, 0);
  });

  it('starts a channel from the conversation the agent was joined from', async () => {
    const file = path.join(tmpRoot, 'seed.txt');
    fs.writeFileSync(file, 'User: remember the word PAPAYA\nYou: noted');
    const a = makeAdapter({ seedSession: { session_id: 'ses_desktop', transcript_file: file } });
    await send(a);
    await send(a, 'second');
    assert.match(promptText(requests('session/prompt')[0]), /<previous_conversation>[\s\S]*PAPAYA/);
    assert.doesNotMatch(promptText(requests('session/prompt')[1]), /PAPAYA/);
  });

  it('stays on 1.x when there is no 2.x CLI, when told to, and for the CLIs built on it', () => {
    assert.equal(makeAdapter({ noV2: true })._opencodeV2(), null);
    assert.equal(makeAdapter({ agentEnv: { OPENAGENTS_OPENCODE_RUNTIME: 'v1' } })._opencodeV2(), null);
    const fork = makeAdapter();
    fork._cliLabel = () => 'CodeArts Agent';
    assert.equal(fork._opencodeV2(), null);
    assert.deepEqual(makeAdapter()._opencodeV2(), { bin: fakeBin, version: '2.4.4' });
  });

  it('says so when 2.x is required and missing', async () => {
    const a = makeAdapter({ noV2: true, agentEnv: { OPENAGENTS_OPENCODE_RUNTIME: 'v2' } });
    await send(a);
    assert.equal(a._captured.errors[0].category, 'cli_not_found');
    assert.match(a._captured.errors[0].message, /OPENAGENTS_OPENCODE_RUNTIME/);
    assert.equal(requests('initialize').length, 0);
  });
});
