'use strict';

/**
 * Hermes keeps one session per workspace thread.
 *
 * Reported as "low cache hit rate — every conversation creates a new session,
 * history cannot be reused, work is repeated and replies get slower". Two
 * things in the adapter produced that:
 *
 *   - Hermes exits non-zero for every turn that does not finish (provider
 *     error, iteration limit, user stop) while still printing the session id.
 *     The adapter read any non-zero exit as "the resume failed", dropped the
 *     session and ran the prompt again in an empty one.
 *   - The ~18 KB of workspace instructions were prepended to every user
 *     message, so each turn wrote a new copy into the session.
 *
 * The contract pinned here:
 *   - a session is given up only when Hermes no longer has it;
 *   - an unfinished turn runs once and its own explanation reaches the user;
 *   - the instructions travel as a Hermes prefill (HERMES_PREFILL_MESSAGES_FILE)
 *     and a resumed turn's prompt is the user's message alone;
 *   - a Hermes too old to read that variable still gets the instructions, in
 *     the message as before.
 *
 * Run: node --test test/hermes-session-reuse.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/temp-home').useTempHome(); // keep session records out of the real ~/.openagents
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAdapter } = require('../src/adapters');

const CURRENT_HERMES = 'Hermes Agent v0.21.4 (2026.9.24)\nInstall directory: /opt/hermes';
const CHANNEL = 'thread-1';

let tmp;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-reuse-')); });
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** What a `_runHermes` call resolves with, with the uneventful defaults. */
const ran = (over) => ({ stopped: false, exitCode: 0, text: '', sessionId: null, detail: '', ...over });

/**
 * A hermes adapter wired to a fake workspace. `script` is the list of results
 * successive `_runHermes` calls resolve with; pass `script: null` to keep the
 * real `_runHermes` (the caller then points it at a stub CLI).
 */
function makeHermes({ script = [], session = null, transcript = [], version = CURRENT_HERMES, env = {} } = {}) {
  // A Hermes home of its own, so the machine's ~/.hermes/config.yaml never
  // decides whether the prefill is used.
  const hermesHome = fs.mkdtempSync(path.join(tmp, 'hermes-home-'));
  const agentEnv = { ...process.env, HERMES_HOME: hermesHome, ...env };
  delete agentEnv.HERMES_PREFILL_MESSAGES_FILE;
  if (env.HERMES_PREFILL_MESSAGES_FILE) agentEnv.HERMES_PREFILL_MESSAGES_FILE = env.HERMES_PREFILL_MESSAGES_FILE;
  const a = createAdapter('hermes', {
    workspaceId: 'w',
    channelName: 'general',
    token: 'tok-secret',
    agentName: 'hermes-test',
    endpoint: 'http://127.0.0.1:0',
    agentEnv,
  });
  a._hermesHome = hermesHome;
  a._log = () => {};
  a._hermesBin = '/fake/hermes';
  a._findHermesBinary = () => a._hermesBin;
  a._sessionsFile = path.join(tmp, `sessions-${Math.random().toString(36).slice(2)}.json`);
  for (const k of Object.keys(a._channelSessions)) delete a._channelSessions[k];
  if (session) a._channelSessions[CHANNEL] = session;

  const seen = { runs: [], responses: [], errors: [], versionProbes: 0, historyArgs: [] };
  a._hermesVersionText = async () => {
    seen.versionProbes++;
    if (version instanceof Error) throw version;
    return version;
  };
  a.client = {
    getAgents: async () => [{ agentName: 'hermes-test', role: 'member', status: 'online' }],
    getRecentMessages: async (...args) => { seen.historyArgs.push(args); return transcript; },
  };
  a.sendStatus = async () => {};
  a._autoTitleChannel = async () => {};
  a.sendResponse = async (_ch, text) => { seen.responses.push(text); };
  a.sendError = async (_ch, text) => { seen.errors.push(text); };
  if (script) {
    a._runHermes = async (prompt, channel, resumeId, prefillFile) => {
      seen.runs.push({
        prompt,
        resumeId,
        prefillFile,
        prefill: prefillFile ? JSON.parse(fs.readFileSync(prefillFile, 'utf-8')) : null,
      });
      return script.shift();
    };
  }
  return { a, seen };
}

const say = (a, content) => a._handleMessage({ content, sessionId: CHANNEL });
const savedSessions = (a) => JSON.parse(fs.readFileSync(a._sessionsFile, 'utf-8'));

describe('Hermes per-agent model selection', () => {
  it('passes each agent model to the CLI without changing its native config', () => {
    const first = makeHermes({ env: { LLM_MODEL: 'gpt-5.6-sol' } }).a;
    const second = makeHermes({ env: { LLM_MODEL: 'gpt-6-astra' } }).a;
    const config = path.join(first._hermesHome, 'config.yaml');
    const original = 'model:\n  default: native-default\n  provider: openai-codex\n';
    fs.writeFileSync(config, original);

    for (const [agent, expected] of [[first, 'gpt-5.6-sol'], [second, 'gpt-6-astra']]) {
      const args = agent._buildHermesCmd('hello');
      assert.equal(args[args.indexOf('--model') + 1], expected);
      assert.equal(args.filter((arg) => arg === '--model').length, 1);
    }
    assert.equal(fs.readFileSync(config, 'utf-8'), original);
  });

  it('uses a changed workspace model on resumed turns and preserves profile arguments', () => {
    const { a } = makeHermes({ env: { LLM_MODEL: 'saved-model' } });
    a.workspaceModel = ' workspace-model ';
    a.hermesProfile = 'work';
    const args = a._buildHermesCmd('hello', 'S1');
    assert.deepEqual(args.slice(0, 3), ['-p', 'work', 'chat']);
    assert.equal(args[args.indexOf('--model') + 1], 'workspace-model');
    assert.equal(args[args.indexOf('--resume') + 1], 'S1');

    a.workspaceModel = 'second-model';
    const next = a._buildHermesCmd('next', 'S1');
    assert.equal(next[next.indexOf('--model') + 1], 'second-model');
  });

  it('leaves the CLI default in control when no model is selected', () => {
    const { a } = makeHermes({ env: { HERMES_MODEL: '', LLM_MODEL: '' } });
    assert.equal(a._buildHermesCmd('hello').includes('--model'), false);
  });
});

/**
 * Until picks were passed to Hermes, one saved for an agent on Hermes's own
 * sign-in did nothing. Passed as `--model` it fails every turn when the
 * provider behind that sign-in does not serve it (the retired built-in list
 * named Nous Portal ids). Such a turn runs once more on the provider's default.
 */
describe('Hermes: a saved model pick the provider does not serve', () => {
  const NOT_SERVED = "Error: Error code: 404 - {'error': {'message': 'The model `anthropic/claude-sonnet-4.6` does not exist "
    + "or you do not have access to it.', 'type': 'invalid_request_error', 'code': 'model_not_found'}}";
  let stub;
  before(() => {
    // Stands in for `hermes chat`: refuses any --model, answers without one.
    stub = path.join(tmp, 'hermes-model-stub.js');
    fs.writeFileSync(stub, `
      const fs = require('fs');
      const args = process.argv.slice(2);
      const at = args.indexOf('--model');
      fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(at < 0 ? null : args[at + 1]) + '\\n');
      if (at < 0) {
        process.stdout.write('answer on the default model\\n');
        process.stderr.write('\\nsession_id: S-default\\n');
      } else {
        if (process.env.STUB_MODE === 'after-output') process.stdout.write('partial answer\\n');
        process.stderr.write(process.env.STUB_REFUSAL + '\\n\\nsession_id: S-refused\\n');
        process.exit(1);
      }
    `);
  });

  /** An adapter whose `hermes` is the stub; `models()` lists the --model of each run so far. */
  function withStub({ env = {}, pick = null, refusal = NOT_SERVED } = {}) {
    const log = path.join(tmp, `model-runs-${Math.random().toString(36).slice(2)}.log`);
    fs.writeFileSync(log, '');
    const made = makeHermes({ script: null, env: { HERMES_MODEL: '', LLM_MODEL: '', STUB_LOG: log, STUB_REFUSAL: refusal, ...env } });
    const { a, seen } = made;
    a._hermesBin = process.execPath;
    const build = a._buildHermesCmd.bind(a);
    a._buildHermesCmd = (...args) => [stub, ...build(...args)];
    a.workspaceModel = pick;
    seen.notices = [];
    a._postNotice = async (_ch, text) => { seen.notices.push(text); };
    const models = () => fs.readFileSync(log, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { a, seen, models };
  }

  it('runs the turn once more without --model, says so once, and leaves the pick out afterwards', async () => {
    const { a, seen, models } = withStub({ pick: 'anthropic/claude-sonnet-4.6' });

    await say(a, 'hello');

    assert.deepEqual(models(), ['anthropic/claude-sonnet-4.6', null]);
    assert.deepEqual(seen.responses, ['answer on the default model']);
    assert.deepEqual(seen.errors, []);
    assert.equal(seen.notices.length, 1);
    assert.match(seen.notices[0], /anthropic\/claude-sonnet-4\.6.*not available on this Hermes provider.*default model was used/);
    // The agent is no longer told it runs on a model it does not.
    assert.equal(a.modelLabel(), null);

    await say(a, 'and again');

    assert.deepEqual(models(), ['anthropic/claude-sonnet-4.6', null, null]);
    assert.deepEqual(seen.responses, ['answer on the default model', 'answer on the default model']);
    assert.equal(seen.notices.length, 1);

    // Another pick is a new question to the provider.
    a.workspaceModel = 'another-model';
    assert.equal(a._buildHermesCmd('x').includes('another-model'), true);
  });

  it('also when the shared classifier names the refusal itself', async () => {
    const { a, seen, models } = withStub({
      pick: 'openai/gpt-5.5-pro',
      refusal: "Error: The 'openai/gpt-5.5-pro' model is not supported when using Codex with a ChatGPT account.",
    });

    await say(a, 'hello');

    assert.deepEqual(models(), ['openai/gpt-5.5-pro', null]);
    assert.deepEqual(seen.responses, ['answer on the default model']);
    assert.equal(seen.notices.length, 1);
  });

  it("does not run again for a model set in the agent's own environment", async () => {
    for (const env of [{ LLM_MODEL: 'openai/gpt-5.5-pro' }, { HERMES_MODEL: 'openai/gpt-5.5-pro' }]) {
      const { a, seen, models } = withStub({ env });

      await say(a, 'hello');

      assert.deepEqual(models(), ['openai/gpt-5.5-pro']);
      assert.deepEqual(seen.responses, []);
      assert.equal(seen.errors.length, 1);
      assert.match(seen.errors[0], /does not exist or you do not have access/);
      assert.deepEqual(seen.notices, []);
      assert.equal(a.modelLabel(), 'openai/gpt-5.5-pro');
    }
  });

  it('does not run again once the turn has printed anything', async () => {
    const { a, seen, models } = withStub({ pick: 'anthropic/claude-sonnet-4.6', env: { STUB_MODE: 'after-output' } });

    await say(a, 'hello');

    assert.deepEqual(models(), ['anthropic/claude-sonnet-4.6']);
    assert.deepEqual(seen.errors, ['partial answer']);
    assert.deepEqual(seen.notices, []);
    assert.equal(a.modelLabel(), 'anthropic/claude-sonnet-4.6');
  });

  it('does not run again for another kind of failure, or for an agent on its own endpoint', async () => {
    const refused = () => ran({ exitCode: 1, detail: NOT_SERVED });
    const quota = makeHermes({ script: [ran({ exitCode: 1, detail: 'Error: HTTP 429: rate limit exceeded for model x' })] });
    quota.a.workspaceModel = 'anthropic/claude-sonnet-4.6';
    await say(quota.a, 'hello');
    assert.equal(quota.seen.runs.length, 1);

    const keyed = makeHermes({ script: [refused()], env: { LLM_BASE_URL: 'https://relay.example/v1', LLM_API_KEY: 'sk-test-1' } });
    keyed.a.workspaceModel = 'anthropic/claude-sonnet-4.6';
    await say(keyed.a, 'hello');
    assert.equal(keyed.seen.runs.length, 1);
    assert.equal(keyed.seen.errors.length, 1);
  });

  it('keeps the pick when the default is refused as well: one more run, never a loop', async () => {
    const refused = () => ran({ exitCode: 1, detail: NOT_SERVED });
    const { a, seen } = makeHermes({ script: [refused(), refused(), refused(), refused()] });
    const notices = [];
    a._postNotice = async (_ch, text) => { notices.push(text); };
    a.workspaceModel = 'anthropic/claude-sonnet-4.6';

    await say(a, 'hello');

    assert.equal(seen.runs.length, 2);
    assert.equal(seen.errors.length, 1);
    assert.deepEqual(notices, []);
    assert.equal(a.modelLabel(), 'anthropic/claude-sonnet-4.6');
  });
});

describe('Hermes: a thread keeps its session', () => {
  it('resumes the stored session and sends the user message alone', async () => {
    const { a, seen } = makeHermes({
      script: [ran({ text: 'noted', sessionId: 'S1' }), ran({ text: '4', sessionId: 'S1' })],
    });

    await say(a, 'remember BANANA-42');
    await say(a, 'what is 2+2?');

    assert.equal(seen.runs[0].resumeId, null);
    assert.equal(seen.runs[1].resumeId, 'S1');
    assert.equal(seen.runs[1].prompt, 'what is 2+2?');
    assert.deepEqual(seen.responses, ['noted', '4']);
    assert.deepEqual(savedSessions(a), { [CHANNEL]: 'S1' });
  });

  it('a turn that does not finish keeps the session and is not run again', async () => {
    const why = 'custom rate-limited every one of 3 attempts — it looks temporarily unavailable.';
    const { a, seen } = makeHermes({
      session: 'S1',
      script: [ran({ exitCode: 1, text: why, sessionId: 'S1' })],
    });

    await say(a, 'asked during a rate limit');

    assert.equal(seen.runs.length, 1, 'the prompt must not be replayed in a fresh session');
    assert.equal(a._channelSessions[CHANNEL], 'S1');
    assert.deepEqual(seen.errors, [why], "Hermes's own explanation reaches the user");
    assert.deepEqual(seen.responses, []);
  });

  it('a first turn that fails still leaves a session to resume', async () => {
    const { a, seen } = makeHermes({
      script: [ran({ exitCode: 1, text: 'provider said no', sessionId: 'S1' }), ran({ text: 'ok', sessionId: 'S1' })],
    });

    await say(a, 'first');
    await say(a, 'second');

    assert.deepEqual(savedSessions(a), { [CHANNEL]: 'S1' });
    assert.equal(seen.runs[1].resumeId, 'S1');
  });

  it('a stopped turn keeps the session and posts nothing', async () => {
    for (const stopped of [
      ran({ stopped: true, exitCode: 130, sessionId: 'S1' }), // interrupted mid-turn
      ran({ stopped: true, exitCode: null }),                 // killed while starting up
    ]) {
      const { a, seen } = makeHermes({ session: 'S1', script: [stopped] });

      await say(a, 'long task');

      assert.equal(seen.runs.length, 1);
      assert.equal(a._channelSessions[CHANNEL], 'S1');
      assert.deepEqual([seen.responses, seen.errors], [[], []]);
    }
  });

  it('follows Hermes to the session id it reports', async () => {
    const { a } = makeHermes({ session: 'S1', script: [ran({ text: 'ok', sessionId: 'S2' })] });

    await say(a, 'hello');

    assert.deepEqual(savedSessions(a), { [CHANNEL]: 'S2' });
  });
});

describe('Hermes: a session that is gone', () => {
  const transcript = [
    { messageId: 'm1', messageType: 'chat', senderType: 'human', senderName: 'alice', content: 'remember BANANA-42' },
    { messageId: 'm2', messageType: 'status', senderType: 'agent', senderName: 'hermes-test', content: 'thinking...' },
    { messageId: 'm3', messageType: 'chat', senderType: 'agent', senderName: 'hermes-test', content: 'noted' },
    { messageId: 'm4', messageType: 'chat', senderType: 'human', senderName: 'alice', content: 'what was the codeword?' },
  ];
  const notFound = ran({ exitCode: 1, detail: 'Session not found: S1\nUse a session ID from a previous CLI run (hermes sessions list).' });

  it('is replaced by a new one that is told what was said before', async () => {
    const { a, seen } = makeHermes({
      session: 'S1',
      transcript,
      script: [notFound, ran({ text: 'BANANA-42', sessionId: 'S2' })],
    });

    await say(a, 'what was the codeword?');

    assert.deepEqual(seen.runs.map((r) => r.resumeId), ['S1', null]);
    const fresh = seen.runs[1].prompt;
    assert.match(fresh, /## Recent Workspace Messages\n- alice: remember BANANA-42\n- hermes-test: noted\n/);
    assert.doesNotMatch(fresh, /thinking\.\.\./, 'status noise is not conversation');
    assert.equal(fresh.split('what was the codeword?').length - 1, 1, 'the message being answered appears once');
    assert.match(fresh, /\n---\n\nUser message:\nwhat was the codeword\?$/);
    assert.deepEqual(seen.historyArgs[0], ['w', CHANNEL, 'tok-secret', 30]);
    assert.deepEqual(savedSessions(a), { [CHANNEL]: 'S2' });
    assert.deepEqual(seen.responses, ['BANANA-42']);
  });

  it('is replaced when it was started on credentials no longer in config.yaml', async () => {
    const pinned = "⚠️ This chat can't use the API key it was started with any more "
      + '(model.api_key: removed from config.yaml since this session started), so nothing can run in it.';
    for (const stale of [
      ran({ exitCode: 1, text: pinned, sessionId: 'S1' }),
      ran({ exitCode: 1, detail: pinned }),
    ]) {
      const { a, seen } = makeHermes({
        session: 'S1',
        transcript,
        script: [stale, ran({ text: 'BANANA-42', sessionId: 'S2' })],
      });

      await say(a, 'what was the codeword?');

      assert.deepEqual(seen.runs.map((r) => r.resumeId), ['S1', null]);
      assert.match(seen.runs[1].prompt, /## Recent Workspace Messages\n- alice: remember BANANA-42\n/);
      assert.deepEqual(savedSessions(a), { [CHANNEL]: 'S2' });
      assert.deepEqual([seen.responses, seen.errors], [['BANANA-42'], []]);
    }
  });

  it('is forgotten even when the new session cannot start either', async () => {
    const { a, seen } = makeHermes({
      session: 'S1',
      script: [notFound, ran({ exitCode: 1, detail: 'No inference provider configured' })],
    });
    a._saveSessions();

    await say(a, 'hello');

    assert.deepEqual(savedSessions(a), {});
    assert.equal(seen.errors.length, 1);
    assert.match(seen.errors[0], /^Hermes has no inference provider configured\. Set LLM_API_KEY/);
    assert.match(seen.errors[0], /Details: No inference provider configured$/);
  });

  it('a Hermes that cannot start at all does not cost the thread its session', async () => {
    const broken = ran({ exitCode: 1, detail: 'No inference provider configured' });
    const { a, seen } = makeHermes({ session: 'S1', script: [broken, { ...broken }] });

    await say(a, 'hello');

    assert.equal(a._channelSessions[CHANNEL], 'S1');
    assert.equal(seen.errors.length, 1);
  });
});

describe('Hermes: workspace instructions travel as a prefill', () => {
  it('writes them to the prefill file and keeps them out of the message', async () => {
    const { a, seen } = makeHermes({ script: [ran({ text: 'hi', sessionId: 'S1' }), ran({ text: 'hi', sessionId: 'S1' })] });

    await say(a, 'hello');
    await say(a, 'again');

    for (const run of seen.runs) {
      assert.equal(run.prefill.length, 1);
      assert.equal(run.prefill[0].role, 'user');
      const text = run.prefill[0].content;
      assert.match(text, /^You are agent 'hermes-test' connected to an OpenAgents workspace\./);
      assert.match(text, /## OpenAgents-specific Rules/);
      assert.match(text, /not a message to answer\. The conversation follows\.$/);
      assert.doesNotMatch(run.prompt, /You are agent 'hermes-test'/);
      assert.equal(fs.existsSync(run.prefillFile), false, 'the file carries the workspace token and is removed after the run');
    }
    assert.equal(seen.runs[0].prefill[0].content, seen.runs[1].prefill[0].content, 'identical from one turn to the next');
    assert.match(seen.runs[0].prompt, /^## Available Workspace Agents\n- hermes-test \(member, online\)\n\n---\n\nUser message:\nhello$/);
    assert.equal(seen.versionProbes, 1, 'the version is asked once per binary');
  });

  it('a message that starts with a dash is not handed to -q bare', async () => {
    const { a, seen } = makeHermes({ session: 'S1', script: [ran({ text: 'ok', sessionId: 'S1' })] });

    await say(a, '--help');

    assert.equal(seen.runs[0].prompt, 'User message:\n--help');
  });

  it('a Hermes too old to read the variable gets them in every message', async () => {
    for (const version of ['Hermes Agent v0.10.0 (2026.4.16)', new Error('spawn ENOENT')]) {
      const { a, seen } = makeHermes({ session: 'S1', version, script: [ran({ text: 'ok', sessionId: 'S1' })] });

      await say(a, 'hello');

      assert.equal(seen.runs[0].prefillFile, null);
      assert.match(seen.runs[0].prompt, /^You are agent 'hermes-test' connected to an OpenAgents workspace\./);
      assert.match(seen.runs[0].prompt, /\n---\n\nUser message:\nhello$/);
    }
  });

  it('reads the release date out of `hermes --version`', () => {
    const { a } = makeHermes();
    const cases = {
      'Hermes Agent v0.10.0 (2026.4.16)': false,
      'Hermes Agent v0.15.1 (2026.5.29)': false,
      'Hermes Agent v0.16.0 (2026.6.5)': true,
      'Hermes Agent v0.16.1 (2026.6.15)': true,
      'Hermes Agent vgit.7951ddd (2026.9.24) · upstream 7951ddd7': true,
      'Hermes Agent v1.0.0 (2027.1.2)': true,
      'hermes: command not found': false,
      '': false,
    };
    for (const [text, expected] of Object.entries(cases)) {
      assert.equal(a._readsPrefillEnv(text), expected, text);
    }
  });

  it('reads the version when the desktop app prints no release date', () => {
    const { a } = makeHermes();
    const cases = {
      'Hermes Agent v0.21.6 · stable': true,
      'Hermes Agent v0.16.0 · stable': true,
      'Hermes Agent v1.0.0 · beta': true,
      'Hermes Agent v0.15.1 · stable': false,
      'Hermes Agent v0.10.0': false,
      'Hermes Agent v2026.4.16': false,
    };
    for (const [text, expected] of Object.entries(cases)) {
      assert.equal(a._readsPrefillEnv(text), expected, text);
    }
  });

  it("keeps a user's own prefill file and sends the instructions in the message", async () => {
    const setups = [
      { env: { HERMES_PREFILL_MESSAGES_FILE: '/home/u/mine.json' } },
      { config: 'model:\n  default: x\nprefill_messages_file: ~/prefill.json\n' },
      { config: 'agent:\n  max_turns: 9\n  prefill_messages_file: "/home/u/godmode.json"  # jailbreak\n' },
    ];
    for (const { env, config } of setups) {
      const { a, seen } = makeHermes({ session: 'S1', env, script: [ran({ text: 'ok', sessionId: 'S1' })] });
      const logs = [];
      a._log = (line) => logs.push(line);
      if (config) fs.writeFileSync(path.join(a._hermesHome, 'config.yaml'), config);

      await say(a, 'hello');

      assert.equal(seen.runs[0].prefillFile, null, JSON.stringify({ env, config }));
      assert.match(seen.runs[0].prompt, /^You are agent 'hermes-test' connected to an OpenAgents workspace\./);
      assert.equal(logs.filter((l) => /already has a prefill_messages_file/.test(l)).length, 1);
    }
  });

  it('an empty prefill_messages_file in config.yaml does not count', async () => {
    for (const config of [
      'prefill_messages_file: ""\n',
      "agent:\n  prefill_messages_file: ''\n",
      'prefill_messages_file:\n',
      'prefill_messages_file: null  # off\n',
      '# prefill_messages_file: /x.json\n',
    ]) {
      const { a, seen } = makeHermes({ script: [ran({ text: 'ok', sessionId: 'S1' })] });
      fs.writeFileSync(path.join(a._hermesHome, 'config.yaml'), config);

      await say(a, 'hello');

      assert.notEqual(seen.runs[0].prefillFile, null, config);
    }
  });

  it("a profile's own config.yaml is consulted too", async () => {
    const { a, seen } = makeHermes({ script: [ran({ text: 'ok', sessionId: 'S1' })] });
    a.hermesProfile = 'coder';
    fs.mkdirSync(path.join(a._hermesHome, 'profiles', 'coder'), { recursive: true });
    fs.writeFileSync(path.join(a._hermesHome, 'profiles', 'coder', 'config.yaml'), 'prefill_messages_file: /p.json\n');

    await say(a, 'hello');

    assert.equal(seen.runs[0].prefillFile, null);
  });
});

describe('Hermes: prefill files left by a killed daemon', () => {
  it('removes only our own files, and only once they are over an hour old', () => {
    const HermesAdapter = require('../src/adapters/hermes');
    const dir = fs.mkdtempSync(path.join(tmp, 'sweep-'));
    const old = Date.now() / 1000 - 2 * 3600;
    const files = {
      'openagents-hermes-0123456789abcdef.json': { age: old, gone: true },
      'openagents-hermes-fedcba9876543210.json': { age: null, gone: false },
      'openagents-hermes-notes.txt': { age: old, gone: false },
      'someone-else.json': { age: old, gone: false },
    };
    for (const [name, { age }] of Object.entries(files)) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, '[]');
      if (age) fs.utimesSync(file, age, age);
    }
    fs.mkdirSync(path.join(dir, 'openagents-hermes-aaaa.json'));
    fs.utimesSync(path.join(dir, 'openagents-hermes-aaaa.json'), old, old);

    assert.equal(HermesAdapter.sweepStalePrefillFiles(dir), 1);

    for (const [name, { gone }] of Object.entries(files)) {
      assert.equal(fs.existsSync(path.join(dir, name)), !gone, name);
    }
    assert.ok(fs.existsSync(path.join(dir, 'openagents-hermes-aaaa.json')), 'directories are left alone');
    assert.equal(HermesAdapter.sweepStalePrefillFiles(path.join(dir, 'missing')), 0, 'a missing dir is not an error');
  });

  it('runs when the adapter starts', () => {
    const HermesAdapter = require('../src/adapters/hermes');
    const original = HermesAdapter.sweepStalePrefillFiles;
    let calls = 0;
    HermesAdapter.sweepStalePrefillFiles = () => { calls++; return 0; };
    try {
      makeHermes();
    } finally {
      HermesAdapter.sweepStalePrefillFiles = original;
    }
    assert.equal(calls, 1);
  });
});

// ---------------------------------------------------------------------------
// _runHermes against a real child process: a stub that behaves like
// `hermes chat -Q` — body on stdout, bookkeeping on stderr, exit code by
// outcome.
// ---------------------------------------------------------------------------

describe('Hermes: what a run reports', () => {
  let stub;
  before(() => {
    stub = path.join(tmp, 'hermes-stub.js');
    fs.writeFileSync(stub, `
      const mode = process.argv[2];
      if (mode === 'unfinished') {
        process.stdout.write('partial answer\\n\\n⚠️ No reply: the maximum tool-iteration limit was reached.\\n');
        process.stderr.write('↻ Resumed session S1 "t" (2 user messages, 4 total messages)\\n\\nsession_id: S1\\n');
        process.exit(1);
      } else if (mode === 'gone') {
        process.stderr.write('Session not found: S1\\nUse a session ID from a previous CLI run (hermes sessions list).\\n');
        process.exit(1);
      } else if (mode === 'env') {
        process.stdout.write(String(process.env.HERMES_PREFILL_MESSAGES_FILE));
        process.stderr.write('\\nsession_id: S1\\n');
      } else if (mode === 'slow') {
        process.stderr.write('started\\n');
        setTimeout(() => {}, 60000);
      }
    `);
  });

  function stubbed(mode) {
    const made = makeHermes({ script: null, session: 'S1' });
    made.a._hermesBin = process.execPath;
    made.a._buildHermesCmd = () => [stub, mode];
    return made;
  }

  it('an unfinished turn: exit code, the session it is in, and what Hermes said', async () => {
    const { a } = stubbed('unfinished');

    assert.deepEqual(await a._runHermes('p', CHANNEL, 'S1'), {
      stopped: false,
      exitCode: 1,
      text: 'partial answer\n⚠️ No reply: the maximum tool-iteration limit was reached.',
      sessionId: 'S1',
      detail: '',
    });
  });

  it('a resume of a missing session: no session, and the reason without bookkeeping', async () => {
    const { a } = stubbed('gone');

    const run = await a._runHermes('p', CHANNEL, 'S1');

    assert.equal(run.sessionId, null);
    assert.equal(run.exitCode, 1);
    assert.match(run.detail, /^Session not found: S1\n/);
  });

  it('hands the prefill file to the CLI through its environment', async () => {
    const { a } = stubbed('env');

    assert.equal((await a._runHermes('p', CHANNEL, null, '/tmp/prefill.json')).text, '/tmp/prefill.json');
    assert.equal((await a._runHermes('p', CHANNEL, null)).text, 'undefined');
  });

  it('a CLI that cannot be started reports why', async () => {
    const { a } = stubbed('env');
    a._hermesBin = path.join(tmp, 'no-such-hermes');

    const run = await a._runHermes('p', CHANNEL, 'S1');

    assert.equal(run.exitCode, -1);
    assert.equal(run.sessionId, null);
    assert.match(run.detail, /ENOENT/);
  });

  it('a user stop mid-turn ends the run as stopped and the thread keeps its session', async () => {
    const { a, seen } = stubbed('slow');
    a._announceUserStop = async () => {};
    a.cleanupTodos = async () => {};
    a._prefetchPinnedContext = async () => {};

    const msg = { content: 'long task', sessionId: CHANNEL, _acceptedGeneration: a._stopGenerationFor(CHANNEL) };
    const turn = a._channelWorker(CHANNEL, msg);
    // Wait for the stub to be up before stopping it.
    for (let i = 0; i < 200 && !a._channelProcesses[CHANNEL]; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(a._channelProcesses[CHANNEL], 'the stub CLI should be running');
    await a._handleUserStop(CHANNEL);
    await turn;

    assert.equal(a._channelSessions[CHANNEL], 'S1');
    assert.deepEqual([seen.responses, seen.errors], [[], []]);
  });
});

// Daily errors dashboard, 2026-12-14: "Error processing message: spawn
// ENAMETOOLONG" on Windows, where a whole command line stops at 32,767
// characters and the message is the value of `-q`.
describe('Hermes: a message too long for the command line', () => {
  const HermesAdapter = require('../src/adapters/hermes');

  it('knows the limit of each platform, quoting included on Windows', () => {
    assert.equal(HermesAdapter.queryTooLong('x'.repeat(30998), 'win32'), false);
    assert.equal(HermesAdapter.queryTooLong('x'.repeat(30999), 'win32'), true, 'the quotes around it count');
    assert.equal(HermesAdapter.queryTooLong('"'.repeat(15500), 'win32'), true, 'each quote is escaped');
    assert.equal(HermesAdapter.queryTooLong('\\'.repeat(30000), 'win32'), true, 'trailing backslashes are doubled');
    assert.equal(HermesAdapter.queryTooLong('C:\\a\\b '.repeat(3000), 'win32'), false, 'other backslashes are not');
    assert.equal(HermesAdapter.queryTooLong('x'.repeat(31001), 'linux'), false);
    assert.equal(HermesAdapter.queryTooLong('字'.repeat(40000), 'darwin'), true, 'counted in bytes');
  });

  it('is read by Hermes from an owner-only file with --query-file, removed after the run', async () => {
    const long = 'please summarise: ' + 'x'.repeat(200 * 1024);
    const { a, seen } = makeHermes({ script: [ran({ text: 'summary', sessionId: 's1' })] });
    a._supportsQueryFile = async () => true;
    let saved = null;
    const run = a._runHermes;
    a._runHermes = async (prompt, channel, resumeId, prefillFile, queryFile) => {
      saved = { queryFile, text: fs.readFileSync(queryFile, 'utf-8'), mode: fs.statSync(queryFile).mode & 0o777 };
      return run(prompt, channel, resumeId, prefillFile, queryFile);
    };
    await say(a, long);
    assert.ok(saved.text.includes(long));
    if (process.platform !== 'win32') assert.equal(saved.mode, 0o600);
    assert.equal(fs.existsSync(saved.queryFile), false);
    assert.deepEqual(seen.responses, ['summary']);
    const args = a._buildHermesCmd('ignored', null, saved.queryFile);
    assert.deepEqual(args.slice(0, 3), ['chat', '--query-file', saved.queryFile]);
    assert.ok(!args.includes('-q'));
  });

  it('a Hermes without --query-file is told to update, and nothing runs', async () => {
    const { a, seen } = makeHermes({ script: [] });
    a._supportsQueryFile = async () => false;
    await say(a, 'x'.repeat(200 * 1024));
    assert.equal(seen.runs.length, 0);
    assert.match(seen.errors.join('\n'), /too old to read it from a file \(`--query-file`\)\. Update Hermes/);
  });

  it('a message that fits still goes with -q', async () => {
    const { a, seen } = makeHermes({ script: [ran({ text: 'ok', sessionId: 's1' })] });
    let queryFile = 'unset';
    const run = a._runHermes;
    a._runHermes = async (prompt, channel, resumeId, prefillFile, qf) => { queryFile = qf; return run(prompt, channel, resumeId, prefillFile, qf); };
    await say(a, 'hello there');
    assert.equal(queryFile, null);
    assert.match(seen.runs[0].prompt, /hello there/);
    assert.deepEqual(a._buildHermesCmd('hello', null).slice(0, 3), ['chat', '-q', 'hello']);
  });

  it('reads --query-file support from the help of the hermes it runs', async () => {
    const { a } = makeHermes();
    const dir = fs.mkdtempSync(path.join(tmp, 'hermes-bin-'));
    const bin = path.join(dir, 'hermes');
    fs.writeFileSync(bin, '#!/bin/sh\necho "usage: hermes chat [-h] [-q QUERY | --query-file PATH]"\n', { mode: 0o755 });
    if (process.platform === 'win32') return;
    a._hermesBin = bin;
    assert.equal(await a._supportsQueryFile(), true);
    fs.writeFileSync(bin, '#!/bin/sh\necho "usage: hermes chat [-h] [-q QUERY]"\n', { mode: 0o755 });
    assert.equal(await a._supportsQueryFile(), true, 'cached for the same binary');
    a._hermesBin = bin + '2';
    fs.copyFileSync(bin, a._hermesBin);
    fs.chmodSync(a._hermesBin, 0o755);
    assert.equal(await a._supportsQueryFile(), false);
  });
});

describe('Hermes: a CLI that moved after the agent started', () => {
  const HermesAdapter = require('../src/adapters/hermes');
  const missing = { stopped: false, exitCode: -1, text: '', sessionId: null, detail: 'spawn hermes.exe ENOENT', missing: true };

  function moved(found, workingDir = tmp) {
    const a = Object.create(HermesAdapter.prototype);
    const ran = [];
    Object.assign(a, {
      workingDir, _hermesBin: '/old/hermes', _log() {}, _findHermesBinary: () => found,
      _runHermes: async () => { ran.push(a._hermesBin); return a._hermesBin === '/new/hermes' ? { exitCode: 0, text: 'hi' } : missing; },
    });
    return { a, ran };
  }

  it('is looked up again and the message runs there', async () => {
    const { a, ran } = moved('/new/hermes');
    assert.equal((await a._runHermesFound('p', CHANNEL)).text, 'hi');
    assert.deepEqual(ran, ['/old/hermes', '/new/hermes']);
  });

  it('works for two channels at once, whichever looks first', async () => {
    const { a } = moved('/new/hermes');
    a._runHermes = async () => {
      const bin = a._hermesBin;
      await new Promise((r) => setImmediate(r));
      return bin === '/new/hermes' ? { exitCode: 0, text: 'hi' } : missing;
    };
    const runs = await Promise.all([a._runHermesFound('p', 'c1'), a._runHermesFound('p', 'c2')]);
    assert.deepEqual(runs.map((r) => r.text), ['hi', 'hi']);
  });

  it('is looked up before the turn, for the steps ahead of the run', () => {
    const { a } = moved('/new/hermes');
    a._hermesBin = path.join(tmp, 'gone', 'hermes');
    a._refreshHermesBin();
    assert.equal(a._hermesBin, '/new/hermes');
    a._hermesBin = process.execPath;
    a._refreshHermesBin();
    assert.equal(a._hermesBin, process.execPath);
  });

  it('says so when it is nowhere, and keeps the path to look again', async () => {
    const { a, ran } = moved(null);
    await assert.rejects(a._runHermesFound('p', CHANNEL), /is missing or cannot be run.*updating/s);
    assert.equal(ran.length, 1);
    assert.equal(a._hermesBin, '/old/hermes');
  });

  it('names a missing working directory instead of the CLI', async () => {
    const { a } = moved('/new/hermes', path.join(tmp, 'no-such-folder'));
    await assert.rejects(a._runHermesFound('p', CHANNEL), /working directory does not exist/);
    assert.equal(a._hermesBin, '/old/hermes');
  });
});
