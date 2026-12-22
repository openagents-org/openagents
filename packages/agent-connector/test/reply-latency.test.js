'use strict';

/**
 * What the latency benchmark of 2026-12-17 found an agent's reply waiting
 * for, or paying for, that the CLI alone does not:
 *  - Codex: the reply was held until the `codex` process had exited (2.3 s);
 *  - the to-do rule made a short list cost a skill read and a workspace call;
 *  - Codex got the whole workspace reference again on every turn;
 *  - the thread name inside the instructions kept them from being cached
 *    across an agent's threads.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CodexAdapter = require('../src/adapters/codex');
const BaseAdapter = require('../src/adapters/base');
const { buildThreadHistory } = require('../src/adapters/thread-history');
const prompts = require('../src/adapters/workspace-prompt');

const IS_WINDOWS = process.platform === 'win32';
const BASE = { agentName: 'bot', workspaceId: 'ws1', endpoint: 'https://ws.example', token: 'tok' };

describe('to-do rule', () => {
  const texts = {
    'Codex reference': prompts.buildCodexWorkspaceReference(BASE),
    'OpenClaw prompt': prompts.buildOpenclawSystemPrompt({ ...BASE, channelName: 'c1' }),
    'Claude prompt (skills)': prompts.buildClaudeSystemPrompt({ ...BASE, channelName: 'c1', toolMode: 'skills' }),
    'Claude prompt (mcp)': prompts.buildClaudeSystemPrompt({ ...BASE, channelName: 'c1', toolMode: 'mcp' }),
    'Claude skill file': prompts.buildClaudeSkillMd(BASE),
  };
  for (const [name, text] of Object.entries(texts)) {
    it(`${name}: no list for a request answered in one reply`, () => {
      assert.ok(!/MUST create a to-do list BEFORE doing any work/.test(text));
      assert.ok(!/even for simple tasks/.test(text));
      assert.ok(!/ALWAYS create a to-do list/.test(text));
    });
  }
  it('says when a list is wanted and when it is not', () => {
    assert.match(prompts.TODO_RULE, /three or more steps that each take real work, you MUST create a to-do list/);
    assert.match(prompts.TODO_RULE, /Skip it for anything you can answer in one reply/);
    assert.ok(prompts.buildGuardrails().includes(prompts.TODO_RULE));
    assert.ok(texts['Codex reference'].includes(prompts.TODO_RULE));
    assert.ok(texts['Claude prompt (mcp)'].includes(prompts.TODO_RULE));
  });
});

describe('prompt length', () => {
  // Copilot takes the OpenClaw prompt on its command line; on Windows it sat
  // just under the limit before (15,553 characters with these options).
  it('the new to-do rule does not make the command-line prompt longer', () => {
    const text = prompts.buildOpenclawSystemPrompt({ ...BASE, channelName: 'c1', isWindows: true });
    const old = 'IMPORTANT: When the user gives you a numbered list, bulleted list, or multiple tasks in a single message, '
      + 'you MUST create a to-do list BEFORE doing any work. This is mandatory — no exceptions, even for simple tasks. '
      + 'The to-do list lets the user track your progress in real time.'
      + '**IMPORTANT:** When you receive a task with multiple steps or a list of things to do, '
      + 'ALWAYS create a to-do list first before starting work. This lets the user see your progress in real time.';
    const now = `To-do lists: ${prompts.TODO_RULE}**When:** ${prompts.TODO_RULE}`;
    assert.ok(now.length <= old.length, `${now.length} > ${old.length}`);
    assert.ok(text.includes(prompts.TODO_RULE));
  });
});

describe('instructions shared by an agent\'s threads', () => {
  it('Claude: with the channel in the request, the instructions are the same in every thread', () => {
    const a = prompts.buildClaudeSystemPrompt({ ...BASE, channelName: 'channel-aaa', toolMode: 'skills', channelInMessage: true });
    const b = prompts.buildClaudeSystemPrompt({ ...BASE, channelName: 'channel-bbb', toolMode: 'skills', channelInMessage: true });
    assert.strictEqual(a, b);
    assert.ok(!a.includes('channel-aaa'));
    assert.match(a, /\[OpenAgents workspace\] channel:/);
  });

  it('Claude: other callers still get the channel in the instructions', () => {
    const a = prompts.buildClaudeSystemPrompt({ ...BASE, channelName: 'channel-aaa', toolMode: 'skills' });
    assert.ok(a.includes('- Channel: channel-aaa'));
    assert.ok(a.includes('channel="channel-aaa"'));
  });

  it('the request header names the channel', () => {
    assert.strictEqual(prompts.buildChannelHeader('channel-aaa'), '[OpenAgents workspace] channel: channel-aaa');
  });

  it('Codex: the reference names no channel; the thread context does', () => {
    const reference = prompts.buildCodexWorkspaceReference(BASE);
    assert.ok(reference.includes(prompts.SHARED_SKILL_CHANNEL));
    assert.ok(reference.includes('X-Workspace-Token: tok'));
    const first = prompts.buildCodexThreadContext({ agentName: 'bot', channelName: 'channel-aaa', model: 'm1', reference });
    assert.ok(first.startsWith(reference), 'what the threads share comes first');
    assert.ok(first.endsWith("[OpenAgents workspace] channel: channel-aaa\nYou are agent 'bot'. Mode: execute. Model: m1 (the model you are running on — do not guess otherwise)."));
    const later = prompts.buildCodexThreadContext({ agentName: 'bot', channelName: 'channel-aaa', model: 'm1' });
    assert.ok(later.length < 400, `a later turn carries a short pointer, not ${later.length} characters`);
    assert.ok(later.startsWith('[OpenAgents workspace] channel: channel-aaa\n'));
    assert.match(later, /given earlier in this conversation still apply/);
  });

  it('Codex: pinned knowledge comes after what the threads share', () => {
    const glossary = { enabled: true, entryId: 'e1', content: 'TERM-XYZ means something' };
    const withPin = prompts.buildCodexWorkspaceReference({ ...BASE, glossary });
    const without = prompts.buildCodexWorkspaceReference(BASE);
    assert.ok(withPin.startsWith(without));
    assert.ok(withPin.includes('TERM-XYZ'));
  });
});

describe('thread excerpt for a resumed session', () => {
  const msg = (id, senderName, senderType, content, at) => ({
    messageId: id, sessionId: 'c1', senderName, senderType, content, createdAt: `2026-12-17T00:00:${at}Z`,
  });
  const messages = [
    msg('m1', 'ann', 'human', 'first request', '01'),
    msg('m2', 'bot', 'agent', 'first answer', '02'),
    msg('m3', 'ann', 'human', 'second request', '03'),
    msg('m4', 'bob', 'human', 'a remark while it worked', '04'),
    msg('m5', 'bot', 'agent', 'second answer', '05'),
    msg('m6', 'other', 'agent', 'another agent speaks', '06'),
  ];
  const current = msg('m7', 'ann', 'human', 'third request', '07');

  it('keeps only what was written after the last request the session handled, less its reply to it', () => {
    const block = buildThreadHistory(messages, 'c1', current, { messageId: 'm3', agentName: 'bot' });
    assert.ok(block.includes('a remark while it worked'));
    assert.ok(block.includes('another agent speaks'));
    assert.ok(!block.includes('second answer'), 'its own reply is already in its session');
    assert.ok(!block.includes('second request'));
    assert.ok(!block.includes('first request'));
    assert.ok(block.endsWith('CURRENT REQUEST from "ann":\n'));
  });

  it('still says who is asking when nobody else wrote since', () => {
    // Two people in one thread: without this line a resumed session could not tell them apart.
    assert.strictEqual(
      buildThreadHistory(messages.slice(0, 3).concat(messages[4]), 'c1', current, { messageId: 'm3', agentName: 'bot' }),
      'CURRENT REQUEST from "ann":\n',
    );
  });

  it('keeps what the agent itself said later, outside that session (a guest\'s turn)', () => {
    const withGuest = messages.concat([
      msg('g1', 'guest', 'human', 'a guest asks', '06'),
      msg('g2', 'bot', 'agent', 'the answer the guest got', '06'),
    ]);
    const block = buildThreadHistory(withGuest, 'c1', current, { messageId: 'm3', agentName: 'bot' });
    assert.ok(!block.includes('second answer'));
    assert.ok(block.includes('a guest asks'));
    assert.ok(block.includes('the answer the guest got'));
  });

  it('is the whole excerpt when that request is no longer among the messages', () => {
    assert.strictEqual(
      buildThreadHistory(messages, 'c1', current, { messageId: 'gone', agentName: 'bot' }),
      buildThreadHistory(messages, 'c1', current),
    );
  });

  it('the base adapter narrows the excerpt only for an adapter that tracks its session, and keeps the full one', async () => {
    const make = (seenThrough) => Object.assign(Object.create(BaseAdapter.prototype), {
      agentName: 'bot', workspaceId: 'ws1', token: 'tok', _log() {},
      client: { getRecentMessages: async () => messages },
      _threadHistorySeenThrough: () => seenThrough,
    });
    const plain = { ...current };
    await make(null)._applyThreadHistory('c1', plain);
    assert.ok(plain.content.includes('first request'));
    assert.strictEqual(plain._threadHistory, undefined);
    assert.strictEqual(plain._threadHistoryFetched, true);

    // Excerpt not available: the request is not marked as carrying it.
    const failed = { ...current };
    const offline = make('m3');
    offline.client = { getRecentMessages: async () => { throw new Error('timeout'); } };
    await offline._applyThreadHistory('c1', failed);
    assert.strictEqual(failed._threadHistoryFetched, undefined);
    assert.strictEqual(failed.content, 'third request');

    const narrowed = { ...current };
    await make('m3')._applyThreadHistory('c1', narrowed);
    assert.ok(!narrowed.content.includes('first request'));
    assert.ok(narrowed.content.endsWith('third request'));
    // Other steps put text in front of the request afterwards.
    const later = `SHARED CONTEXT\n${narrowed.content}`;
    assert.strictEqual(BaseAdapter.withFullThreadHistory(later, narrowed), `SHARED CONTEXT\n${plain.content}`);
    assert.strictEqual(BaseAdapter.withFullThreadHistory('hi', {}), 'hi');
    // The Codex adapter trims the request before it builds the prompt.
    const padded = { ...current, content: 'third request \n' };
    await make('m3')._applyThreadHistory('c1', padded);
    assert.strictEqual(BaseAdapter.withFullThreadHistory(padded.content.trim(), padded), plain.content);
    // A file sent with no text: the request ends right after the block.
    const empty = { ...current, content: '' };
    const emptyPlain = { ...current, content: '' };
    await make('m3')._applyThreadHistory('c1', empty);
    await make(null)._applyThreadHistory('c1', emptyPlain);
    assert.strictEqual(BaseAdapter.withFullThreadHistory(empty.content.trim(), empty), emptyPlain.content.trim());
  });
});

describe('Codex: the reference once per thread', () => {
  function make({ threadId = null, results } = {}) {
    const prompts_ = [];
    const cmds = [];
    let reference = 'REFERENCE-TEXT';
    const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
      agentName: 'bot', agentEnv: {}, workspaceModel: null, _directModel: '', _directApiKey: '', _directBaseUrl: '',
      _codexBin: 'codex', _useCliMode: true, _mode: 'execute', workingDir: '',
      _channelThreads: threadId ? { c1: threadId } : {}, _channelProcesses: {},
      _log() {}, _saveSessions() {}, _adoptImportedThread() {}, modelLabel: () => 'm1',
      _buildWorkspaceReference: () => reference,
      sendStatus: async () => {}, sendResponse: async () => {}, sendError: async () => {},
      _spawnCodex: async function (cmd, env, channel, prompt) {
        cmds.push(cmd);
        prompts_.push(prompt);
        const r = results && results.shift();
        if (r) return r;
        if (!this._channelThreads[channel]) this._channelThreads[channel] = 'thread-new';
        return { responseText: 'ok', exitCode: 0 };
      },
    });
    return { adapter, prompts: prompts_, cmds, setReference: (t) => { reference = t; } };
  }

  it('sends it on the first turn and a short pointer on the turns that resume the thread', async () => {
    const { adapter, prompts: sent, cmds } = make();
    await adapter._handleViaSubprocess('one', 'c1', [], { msg: { messageId: 'm1', _threadHistoryFetched: true } });
    await adapter._handleViaSubprocess('two', 'c1', [], { msg: { messageId: 'm2', _threadHistoryFetched: true } });
    assert.ok(sent[0].startsWith('REFERENCE-TEXT\n\n---\n\n[OpenAgents workspace] channel: c1\n'));
    assert.ok(sent[0].endsWith('User message:\none'));
    assert.ok(cmds[1].includes('resume'));
    assert.ok(!sent[1].includes('REFERENCE-TEXT'));
    assert.ok(sent[1].startsWith('[OpenAgents workspace] channel: c1\n'));
    assert.ok(sent[1].endsWith('User message:\ntwo'));
    assert.strictEqual(adapter._threadHistorySeenThrough('c1'), 'm2');
  });

  it('sends it to a thread this process has not run a turn in (after a restart, or an imported thread)', async () => {
    const { adapter, prompts: sent } = make({ threadId: 'thread-old' });
    assert.strictEqual(adapter._threadHistorySeenThrough('c1'), null);
    await adapter._handleViaSubprocess('one', 'c1', [], { msg: { messageId: 'm1', _threadHistoryFetched: true } });
    assert.ok(sent[0].startsWith('REFERENCE-TEXT'));
  });

  it('sends it again when it changed (mode, pinned knowledge, installed skills)', async () => {
    const { adapter, prompts: sent, setReference } = make();
    await adapter._handleViaSubprocess('one', 'c1', [], { msg: { messageId: 'm1', _threadHistoryFetched: true } });
    setReference('REFERENCE-CHANGED');
    await adapter._handleViaSubprocess('two', 'c1', [], { msg: { messageId: 'm2', _threadHistoryFetched: true } });
    await adapter._handleViaSubprocess('three', 'c1', [], { msg: { messageId: 'm3' } });
    assert.ok(sent[1].startsWith('REFERENCE-CHANGED'));
    assert.ok(!sent[2].includes('REFERENCE-CHANGED'));
  });

  it('sends it again every 20 turns, since Codex compacts a long thread', async () => {
    const { adapter, prompts: sent } = make();
    for (let i = 0; i < 22; i++) await adapter._handleViaSubprocess(`t${i}`, 'c1', [], { msg: { messageId: `m${i}` } });
    const withReference = sent.map((p, i) => (p.startsWith('REFERENCE-TEXT') ? i : -1)).filter((i) => i >= 0);
    assert.deepStrictEqual(withReference, [0, 20]);
  });

  it('a turn that falls back to a new thread gets the reference and the full thread excerpt', async () => {
    const { adapter, prompts: sent, cmds } = make();
    await adapter._handleViaSubprocess('one', 'c1', [], { msg: { messageId: 'm1', _threadHistoryFetched: true } });
    adapter._spawnCodex = (function (orig) {
      let n = 0;
      return async function (...args) {
        if (n++ === 0) { sent.push(args[3]); cmds.push(args[0]); return { responseText: '', exitCode: 1, errorMessage: 'no rollout found for thread id thread-new' }; }
        return orig.apply(this, args);
      };
    }(adapter._spawnCodex));
    const msg = { messageId: 'm2', _threadHistory: { applied: 'NEW-ONLY ', full: 'WHOLE-EXCERPT ' } };
    await adapter._handleViaSubprocess('NEW-ONLY two', 'c1', [], { msg });
    assert.ok(cmds[1].includes('resume'));
    assert.ok(!sent[1].includes('REFERENCE-TEXT') && sent[1].endsWith('User message:\nNEW-ONLY two'));
    assert.ok(!cmds[2].includes('resume'));
    assert.ok(sent[2].startsWith('REFERENCE-TEXT'));
    assert.ok(sent[2].endsWith('User message:\nWHOLE-EXCERPT two'));
  });

  it('a turn whose thread excerpt could not be fetched does not move the mark of what the thread has seen', async () => {
    const { adapter } = make();
    await adapter._handleViaSubprocess('one', 'c1', [], { msg: { messageId: 'm1', _threadHistoryFetched: true } });
    await adapter._handleViaSubprocess('two', 'c1', [], { msg: { messageId: 'm2' } });
    assert.strictEqual(adapter._threadHistorySeenThrough('c1'), 'm1');
  });

  it('a resumed turn that Codex continued in another thread leaves nothing recorded for it', async () => {
    const { adapter, prompts: sent } = make();
    await adapter._handleViaSubprocess('one', 'c1', [], { msg: { messageId: 'm1', _threadHistoryFetched: true } });
    const orig = adapter._spawnCodex;
    adapter._spawnCodex = async function (...args) {
      const r = await orig.apply(this, args);
      this._channelThreads.c1 = 'thread-other';       // thread.started named a different thread
      return r;
    };
    await adapter._handleViaSubprocess('two', 'c1', [], { msg: { messageId: 'm2', _threadHistoryFetched: true } });
    adapter._spawnCodex = orig;
    assert.ok(!sent[1].includes('REFERENCE-TEXT'));
    assert.strictEqual(adapter._threadHistorySeenThrough('c1'), null);
    await adapter._handleViaSubprocess('three', 'c1', [], { msg: { messageId: 'm3', _threadHistoryFetched: true } });
    assert.ok(sent[2].startsWith('REFERENCE-TEXT'), 'the other thread gets the reference');
  });

  it('a turn with no reply leaves what the thread is known to hold unchanged', async () => {
    const { adapter, prompts: sent } = make({ results: [{ responseText: '', exitCode: 1, errorMessage: 'boom' }] });
    adapter._sendRunFailure = async () => {};
    await adapter._handleViaSubprocess('one', 'c1', [], { msg: { messageId: 'm1', _threadHistoryFetched: true } });
    await adapter._handleViaSubprocess('two', 'c1', [], { msg: { messageId: 'm2', _threadHistoryFetched: true } });
    assert.ok(sent[1].startsWith('REFERENCE-TEXT'));
  });
});

describe('Codex: a lead-in line is not posted as the answer', { skip: IS_WINDOWS }, () => {
  let root;
  const script = (name, lines) => {
    const entry = path.join(root, `${name}.js`);
    fs.writeFileSync(entry, [
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      "  const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');",
      "  out({ type: 'thread.started', thread_id: 't-1' });",
      "  out({ type: 'turn.started' });",
      ...lines,
      "  out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });",
      "  process.exit(0);",
      "});",
    ].join('\n'));
    const bin = path.join(root, name);
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
    fs.chmodSync(bin, 0o755);
    return bin;
  };
  const LEAD = "  out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'I will check the agent list.' } });";
  const CMD = "  out({ type: 'item.completed', item: { id: 'i2', type: 'command_execution', command: 'curl x', exit_code: 0, output: '' } });";
  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-codex-leadin-')); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const make = () => Object.assign(Object.create(CodexAdapter.prototype), {
    agentEnv: { ...process.env }, _channelThreads: {}, _channelProcesses: {}, workingDir: root,
    _log() {}, _saveSessions() {}, _stoppedBeforeStart: () => false, _stopRequestedDuringTurn: () => false,
    _effectiveMode: () => 'execute',
    sendThinking: async () => {}, sendStatus: async () => {},
  });

  it('says so when Codex ends after its commands with no final answer', async () => {
    const bin = script('codex-empty', [LEAD, CMD]);
    const r = await make()._spawnCodex([bin, 'exec', '--json'], process.env, 'c1', 'hi');
    assert.ok(r.responseText.startsWith('I will check the agent list.'));
    assert.ok(r.responseText.includes(CodexAdapter.NO_FINAL_ANSWER_NOTE));
  });

  it('leaves a real final answer alone', async () => {
    const bin = script('codex-final', [LEAD, CMD,
      "  out({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'yumi' } });"]);
    const r = await make()._spawnCodex([bin, 'exec', '--json'], process.env, 'c1', 'hi');
    assert.strictEqual(r.responseText, 'yumi');
  });

  it('leaves an answer with no commands alone', async () => {
    const bin = script('codex-plain', [LEAD]);
    const r = await make()._spawnCodex([bin, 'exec', '--json'], process.env, 'c1', 'hi');
    assert.strictEqual(r.responseText, 'I will check the agent list.');
  });
});

describe('Codex: the reply does not wait for the process to exit', { skip: IS_WINDOWS }, () => {
  let root;
  let bin;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-codex-early-'));
    const entry = path.join(root, 'fake-codex.js');
    // Answers at once, then takes 1.5 s to shut down, as `codex exec` does.
    fs.writeFileSync(entry, [
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      "  const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');",
      "  out({ type: 'thread.started', thread_id: 't-1' });",
      "  out({ type: 'turn.started' });",
      "  out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'the answer' } });",
      "  out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });",
      "  setTimeout(() => process.exit(0), 1500);",
      "});",
    ].join('\n'));
    bin = path.join(root, 'codex');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
    fs.chmodSync(bin, 0o755);
  });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const make = () => Object.assign(Object.create(CodexAdapter.prototype), {
    agentEnv: { ...process.env }, _channelThreads: {}, _channelProcesses: {}, workingDir: root,
    _log() {}, _saveSessions() {}, _stoppedBeforeStart: () => false, _stopRequestedDuringTurn: () => false,
    _effectiveMode: () => 'execute',
    sendThinking: async () => {}, sendStatus: async () => {},
  });

  it('resolves when the turn completes, and the next run of the channel waits for the exit', async () => {
    const adapter = make();
    const t0 = Date.now();
    const first = await adapter._spawnCodex([bin, 'exec', '--json'], adapter.agentEnv, 'c1', 'hi');
    const answered = Date.now() - t0;
    assert.strictEqual(first.responseText, 'the answer');
    assert.strictEqual(first.exitCode, 0);
    assert.ok(answered < 1200, `the reply came after ${answered} ms, so it waited for the exit`);
    assert.strictEqual(adapter._channelProcesses.c1, undefined, 'the turn is over, so a stop finds nothing to stop');
    assert.ok(adapter._codexExiting.c1, 'the process is still exiting');

    const second = await adapter._spawnCodex([bin, 'exec', '--json'], adapter.agentEnv, 'c1', 'again');
    const secondAnswered = Date.now() - t0;
    assert.strictEqual(second.responseText, 'the answer');
    assert.ok(secondAnswered >= 1400, `the second run answered at ${secondAnswered} ms, before the first had exited`);
    await adapter._codexExiting.c1.exited;
  });

  it('a previous run that will not exit is ended (the whole process tree), not waited for', async () => {
    const adapter = make();
    adapter._exitWaitMs = 100;
    let stopped = 0;
    const stop = adapter._stopProcess;
    adapter._stopProcess = function (proc) { stopped++; return stop.call(this, proc); };
    const t0 = Date.now();
    await adapter._spawnCodex([bin, 'exec', '--json'], adapter.agentEnv, 'c1', 'hi');
    const second = await adapter._spawnCodex([bin, 'exec', '--json'], adapter.agentEnv, 'c1', 'again');
    assert.strictEqual(second.responseText, 'the answer');
    assert.ok(Date.now() - t0 < 1200, 'the second run did not wait the full shutdown');
    assert.strictEqual(stopped, 1);
    await adapter._codexExiting.c1.exited;
  });

  it('another channel does not wait', async () => {
    const adapter = make();
    await adapter._spawnCodex([bin, 'exec', '--json'], adapter.agentEnv, 'c1', 'hi');
    const t0 = Date.now();
    await adapter._spawnCodex([bin, 'exec', '--json'], adapter.agentEnv, 'c2', 'hi');
    assert.ok(Date.now() - t0 < 1200);
    await Promise.all([adapter._codexExiting.c1.exited, adapter._codexExiting.c2.exited]);
  });
});

describe('Codex on Windows: JSON bodies from PowerShell', () => {
  const ref = (powershell) => prompts.buildCodexWorkspaceReference({ ...BASE, powershell });

  it('gives the to-do update in a form PowerShell sends intact', () => {
    const text = ref(true);
    assert.match(text, /Windows PowerShell — JSON bodies/);
    assert.match(text, /\$b = @\{todos=@\(@\{content='First task';status='in_progress'\}/);
    assert.match(text, /Invoke-RestMethod -Method Put -Uri \S+\/v1\/todos /);
    assert.match(text, /\[Text\.Encoding\]::UTF8\.GetBytes\(\$b\)/);
    // the bash form of the to-do update is gone, so there is one way to do it
    assert.ok(!/\/v1\/todos -d '\{"todos"/.test(text));
    // each of the two commands stays on one line
    for (const line of text.split('\n').filter((l) => l.includes('Invoke-RestMethod'))) {
      assert.match(line, /^`\$b = @\{.*`$/);
    }
  });

  it('leaves every other platform and adapter as it was', () => {
    const text = ref(false);
    assert.ok(!text.includes('Invoke-RestMethod'));
    assert.match(text, /\/v1\/todos -d '\{"todos"/);
    assert.strictEqual(prompts.buildCodexWorkspaceReference({ ...BASE }), text);
    const openclaw = prompts.buildOpenclawSystemPrompt({ ...BASE, channelName: 'c1', isWindows: true });
    assert.ok(!openclaw.includes('Invoke-RestMethod'));
  });

  it('is used for a native Codex on Windows only', () => {
    const CodexAdapter = require('../src/adapters/codex');
    const a = Object.create(CodexAdapter.prototype);
    a._codexBin = 'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd';
    assert.strictEqual(a._usesPowershell(true), true);
    assert.strictEqual(a._usesPowershell(false), false);
    a._codexBin = 'wsl:/usr/bin/codex';
    assert.strictEqual(a._usesPowershell(true), false);
  });
});

describe('Codex workspace skill', () => {
  const skillName = prompts.workspaceSkillName('bot');
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-codex-skill-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const adapterIn = (env) => {
    const a = Object.create(CodexAdapter.prototype);
    Object.assign(a, {
      agentName: 'bot', workspaceId: 'ws1', endpoint: 'https://ws.example', token: 'tok',
      workingDir: dir, agentEnv: env, disabledModules: new Set(), _mode: 'execute', _codexBin: 'codex',
      _log: () => {}, pinnedPromptOpts: () => ({}),
    });
    return a;
  };
  const skillFile = () => path.join(dir, '.codex', 'skills', skillName, 'SKILL.md');

  it('the first request carries a pointer, the file carries the commands', () => {
    const full = prompts.buildCodexWorkspaceReference(BASE);
    const short = prompts.buildCodexWorkspaceReference({ ...BASE, skillName });
    assert.ok(short.length < full.length / 4, `${short.length} of ${full.length}`);
    assert.ok(!short.includes('X-Workspace-Token'));
    assert.ok(!short.includes('/v1/todos'));
    assert.match(short, new RegExp(`\\.codex/skills/${skillName}/SKILL\\.md`));
    // what must hold without reading the file: the to-do rule, the mode, the channel rule
    assert.ok(short.includes(prompts.TODO_RULE));
    assert.match(short, /Mode: EXECUTE/);
    assert.match(short, /CURRENT_CHANNEL/);
    const file = prompts.buildCodexSkillMd(BASE);
    assert.match(file, new RegExp(`^---\\nname: ${skillName}\\ndescription: "[^"\\n]+"\\n---\\n`));
    assert.ok(file.includes('X-Workspace-Token: tok'));
    assert.match(file, /\/v1\/todos/);
    assert.ok(!file.includes('channel-aaa'));
  });

  it('the file gets the PowerShell form when the reference would', () => {
    assert.ok(prompts.buildCodexSkillMd({ ...BASE, powershell: true }).includes('Invoke-RestMethod'));
    assert.ok(!prompts.buildCodexSkillMd(BASE).includes('Invoke-RestMethod'));
  });

  it('on by default: writes the file owner-only and sends the pointer', () => {
    const a = adapterIn({});
    const ref = a._buildWorkspaceReference('channel-aaa');
    assert.ok(!ref.includes('/v1/todos'));
    assert.ok(fs.readFileSync(skillFile(), 'utf-8').includes('X-Workspace-Token: tok'));
    if (!IS_WINDOWS) assert.strictEqual(fs.statSync(skillFile()).mode & 0o777, 0o600);
    // same text for every thread of the agent, and the file is not rewritten when unchanged
    const mtime = fs.statSync(skillFile()).mtimeMs;
    assert.strictEqual(a._buildWorkspaceReference('channel-bbb'), ref);
    assert.strictEqual(fs.statSync(skillFile()).mtimeMs, mtime);
  });

  it('OPENAGENTS_CODEX_WORKSPACE_SKILL=0: the commands stay in the request, and a file with its token is removed', () => {
    assert.ok(fs.existsSync(skillFile()));
    for (const off of ['0', 'false', 'off']) {
      adapterIn({})._buildWorkspaceReference('c');
      const ref = adapterIn({ OPENAGENTS_CODEX_WORKSPACE_SKILL: off })._buildWorkspaceReference('c');
      assert.ok(!fs.existsSync(skillFile()), off);
      assert.match(ref, /\/v1\/todos/);
    }
  });

  it('falls back to the full request when the file cannot be written', () => {
    const a = adapterIn({});
    fs.rmSync(path.join(dir, '.codex'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, '.codex'), 'not a folder');
    assert.match(a._buildWorkspaceReference('c'), /\/v1\/todos/);
    fs.rmSync(path.join(dir, '.codex'), { force: true });
    a.workingDir = '';
    assert.match(a._buildWorkspaceReference('c'), /\/v1\/todos/);
  });
});
