'use strict';

/**
 * Codex adapter failure-surfacing tests.
 *
 * Covers the fix for the generic "No response generated. Please try again."
 * reply: turn.failed / error event messages, stderr, and exit codes are now
 * surfaced to the user (redacted), mirroring the OpenCode adapter. All
 * fixtures are synthetic — no network, no CLI.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CodexAdapter = require('../src/adapters/codex');

// ---------------------------------------------------------------------------
// live workspace model selection
// ---------------------------------------------------------------------------

it('Codex streams text before tools and skips the preview next to turn.completed', async () => {
  const previews = [];
  const a = Object.assign(new CodexAdapter({
    workspaceId: 'ws-stream-test', channelName: 'general', agentName: 'codex', token: 'test',
    workingDir: os.tmpdir(), agentEnv: {},
  }), {
    _log() {},
    sendThinking: async (_, text) => { previews.push(text); },
    sendStatus: async () => {},
  });
  const events = [
    { type: 'item.completed', item: { type: 'agent_message', text: 'Checking' } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
    { type: 'turn.completed' },
  ];
  const output = events.map(event => JSON.stringify(event)).join('\n') + '\n';
  const cmd = [process.execPath, '-e', 'process.stdout.write(' + JSON.stringify(output) + ')'];
  const result = await a._spawnCodex(cmd, process.env, 'general', 'hello');
  assert.deepStrictEqual(previews, ['Checking']);
  assert.strictEqual(result.responseText, 'Done');
});

describe('Codex — live workspace model selection', () => {
  it('passes a custom Responses provider to the real CLI without exposing its key in arguments', async () => {
    let invocation;
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      agentEnv: {}, workspaceModel: null, _directModel: 'test-model',
      _directApiKey: 'test-secret', _directBaseUrl: 'https://relay.example/v1',
      _customProvider: { baseUrl: 'https://relay.example/v1', reasoningEffort: 'low' },
      _codexBin: 'codex', _channelThreads: {}, workingDir: '',
      _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context', _log: () => {},
      _spawnCodex: async (cmd, env) => { invocation = { cmd, env }; return { responseText: 'ok', exitCode: 0 }; },
      sendResponse: async () => {},
    });
    await fake._handleViaSubprocess('hello', 'general');
    assert.ok(invocation.cmd.includes('model_providers.openagents.wire_api="responses"'));
    assert.ok(invocation.cmd.includes('model_providers.openagents.base_url="https://relay.example/v1"'));
    assert.ok(!invocation.cmd.join(' ').includes('test-secret'));
    assert.equal(invocation.env.OPENAI_API_KEY, 'test-secret');
  });

  it('uses a model.set selection for the next codex exec invocation', async () => {
    let invocation;
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      agentEnv: { CODEX_MODEL: 'startup-model' },
      workspaceModel: null,
      _directModel: 'startup-model',
      _directApiKey: '',
      _directBaseUrl: '',
      _codexBin: 'codex',
      _channelThreads: {},
      workingDir: '',
      _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context',
      _log: () => {},
      _spawnCodex: async (cmd, env) => {
        invocation = { cmd, env };
        return { responseText: 'ok', exitCode: 0 };
      },
      sendResponse: async () => {},
    });

    await fake._onControlAction('model.set', { model: 'selected-model' });
    await fake._handleViaSubprocess('hello', 'general');

    assert.deepStrictEqual(
      invocation.cmd.slice(invocation.cmd.indexOf('-m'), invocation.cmd.indexOf('-m') + 2),
      ['-m', 'selected-model'],
    );
    assert.strictEqual(invocation.env.CODEX_MODEL, 'selected-model');
  });
});

// ---------------------------------------------------------------------------
// _redact
// ---------------------------------------------------------------------------

describe('Codex — secret redaction', () => {
  it('redacts OpenAI-style keys', () => {
    const out = CodexAdapter._redact('Incorrect API key provided: sk-Mzax7abcdef123456');
    assert.ok(!out.includes('sk-Mzax7'));
    assert.ok(out.includes('sk-[REDACTED]'));
  });

  it('redacts bearer tokens', () => {
    const out = CodexAdapter._redact('bearer abc123def456');
    assert.ok(!out.includes('abc123def456'));
  });

  it('passes plain text through', () => {
    assert.strictEqual(CodexAdapter._redact('model not found'), 'model not found');
  });
});

// ---------------------------------------------------------------------------
// _failureDetail
// ---------------------------------------------------------------------------

describe('Codex — failure detail selection', () => {
  // Field report: a custom endpoint with no Responses API failed every
  // message as "Codex failed to complete this run".
  it('says an endpoint without /v1/responses is the cause', () => {
    const detail = CodexAdapter._failureDetail({
      errorMessage: 'unexpected status 404 Not Found: 404 page not found, url: http://8.136.44.20:7863/v1/responses',
      exitCode: 1,
    }, { customProvider: { baseUrl: 'http://8.136.44.20:7863/v1' } });
    assert.match(detail, /^unexpected status 404/);
    assert.match(detail, /\(8\.136\.44\.20:7863\) has no Responses API/);
    assert.match(detail, /Chat only · Chat Completions API/);
  });

  it('prefers the turn.failed / error event message', () => {
    const detail = CodexAdapter._failureDetail({
      errorMessage: 'Incorrect API key provided: sk-Mzax7abcdef123456',
      stderr: 'some stderr noise',
      exitCode: 1,
    });
    assert.ok(detail.startsWith('Incorrect API key provided'));
    assert.ok(detail.includes('sk-[REDACTED]'));
  });

  it('falls back to the stderr tail', () => {
    const stderr = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
    const detail = CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 1 });
    assert.ok(detail.includes('line 9'));
    assert.ok(!detail.includes('line 0'), 'only the tail should be kept');
  });

  it('quotes the headline of a Node exception from codex.js, not its stack', () => {
    // Daily errors dashboard, 2026-11-25: a scoop Node install whose Codex
    // lacked its native build read "> at file:///…/codex.js:113:20 at
    // ModuleJob.run" on every message.
    const stderr = [
      'file:///C:/Users/Qa/scoop/persist/nodejs-lts/bin/node_modules/@openai/codex/bin/codex.js:108',
      '  throw new Error(',
      '        ^',
      '',
      'Error: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex: npm install -g @openai/codex@latest',
      '    at findCodexExecutable (file:///C:/Users/Qa/scoop/persist/nodejs-lts/bin/node_modules/@openai/codex/bin/codex.js:108:9)',
      '    at file:///C:/Users/Qa/scoop/persist/nodejs-lts/bin/node_modules/@openai/codex/bin/codex.js:113:20',
      '    at ModuleJob.run (node:internal/modules/esm/module_job:343:25)',
      '    at async onImport.tracePromise.__proto__ (node:internal/modules/esm/loader:665:26)',
      '    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:117:5)',
      '',
      'Node.js v22.20.0',
    ].join('\n');
    const detail = CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 1 });
    assert.match(detail, /^Error: Missing optional dependency @openai\/codex-win32-x64\. Reinstall Codex/);
    assert.ok(!/\bat ModuleJob/.test(detail), detail);
  });

  it('keeps the tail when "at …" lines are not a stack under an exception', () => {
    const stderr = ['Error: model refused request', 'at most 3 tool calls are allowed per turn; reduce parallelism'].join('\n');
    const detail = CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 1 });
    assert.match(detail, /Error: model refused request\nat most 3 tool calls/);
  });

  it('drops tracing noise so the CLI\'s own sentence is what reaches the chat', () => {
    const stderr = [
      'Reading prompt from stdin...',
      'Reading additional input from stdin...',
      '2026-10-27T09:39:59.971283Z  WARN codex_skills::interface: ignoring interface.icon_small: icon path with \'..\' must stay inside the skill',
      '2026-10-27T09:44:46.677023Z  WARN codex_core_plugins::manager: failed to refresh remote installed plugins cache',
      "You've hit your usage limit. Upgrade to Pro or try again later.",
      '2026-10-27T09:44:47.000000Z  WARN codex_core::session: shutting down',
    ].join('\n');
    const detail = CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 1 });
    assert.strictEqual(detail, "You've hit your usage limit. Upgrade to Pro or try again later.");
  });

  it('falls back to ERROR records, stripped of timestamp and module, when the CLI printed nothing else', () => {
    const stderr = [
      'Reading prompt from stdin...',
      '2026-10-27T04:08:56.500724Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out',
      '2026-10-27T04:08:56.600000Z  WARN codex_core::client: retrying',
      '2026-10-27T04:08:57.500724Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out',
    ].join('\n');
    const detail = CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 1 });
    const [quoted, advice] = detail.split('\n\n');
    assert.strictEqual(quoted, 'failed to refresh available models: request timed out');
    // A request that timed out is a connection problem, so the network advice follows.
    assert.match(advice, /network, proxy or firewall/);
  });

  it('keeps the raw tail when every line is a warning', () => {
    const stderr = '2026-10-27T04:08:56.500724Z  WARN codex_core::x: only a warning';
    const detail = CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 1 });
    assert.ok(detail.includes('only a warning'));
  });

  it('never quotes the stdin banner as the reason', () => {
    // Every failure in one channel read "> Reading prompt from stdin..." —
    // the banner was the only stderr line, and the fallback quoted it.
    const stderr = 'Reading prompt from stdin...\n';
    assert.strictEqual(
      CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 1 }),
      'codex exited with code 1',
    );
    assert.strictEqual(CodexAdapter._failureDetail({ errorMessage: '', stderr, exitCode: 0 }), '');
  });

  it('names the signal when codex was killed', () => {
    assert.strictEqual(
      CodexAdapter._failureDetail({ errorMessage: '', stderr: 'Reading prompt from stdin...', exitCode: null, signal: 'SIGKILL' }),
      'codex was terminated by SIGKILL',
    );
  });

  it('falls back to the exit code', () => {
    assert.strictEqual(
      CodexAdapter._failureDetail({ errorMessage: '', stderr: '', exitCode: 2 }),
      'codex exited with code 2',
    );
  });

  it('is empty for a clean run with no diagnostics', () => {
    assert.strictEqual(CodexAdapter._failureDetail({ exitCode: 0 }), '');
    assert.strictEqual(CodexAdapter._failureDetail({}), '');
  });

  it('caps detail length', () => {
    const detail = CodexAdapter._failureDetail({ errorMessage: 'x'.repeat(2000) });
    assert.ok(detail.length <= 500);
  });
});

/**
 * Field report 2026-10-29: every failed Codex turn in one team's channels read
 * "Codex failed to complete this run. > Reading prompt from stdin..." —
 * codex's startup banner, quoted as the reason. Behind it were two timestamped
 * log lines and, when the cut allowed, the real error.
 */
describe('Codex — what of stderr is quoted', () => {
  const BANNER = 'Reading prompt from stdin...';
  const REFRESH = '2026-10-29T00:41:21.779976Z ERROR codex_models_manager::manager: failed to refresh available models: '
    + 'timeout waiting for child process to exit';
  const WEBSOCKET = '2026-10-29T03:23:15.645472Z ERROR codex_api::endpoint::responses_websocket: failed to connect to '
    + 'websocket: IO error: tls handshake eof, url: wss://chatgpt.com/backend-api/codex/responses';
  const FINAL = 'Error: stream disconnected before completion: error sending request for url '
    + '(https://chatgpt.com/backend-api/codex/responses)';

  it('a banner alone is not a reason: a clean exit reads as "no reply"', async () => {
    assert.strictEqual(CodexAdapter._failureDetail({ stderr: `${BANNER}\n`, exitCode: 0 }), '');
    const sent = [];
    await CodexAdapter.prototype._sendRunFailure.call(
      { sendError: async (c, content) => { sent.push(content); } },
      'chan', { stderr: `${BANNER}\n`, exitCode: 0 },
    );
    assert.match(sent[0], /without producing a reply/);
    assert.ok(!sent[0].includes(BANNER));
  });

  it('a banner alone with a failed exit names the exit code', () => {
    assert.strictEqual(
      CodexAdapter._failureDetail({ stderr: `Reading additional input from stdin...\n`, exitCode: 1 }),
      'codex exited with code 1',
    );
  });

  it('quotes the error line whole, without the banner, timestamps or side notes', () => {
    const detail = CodexAdapter._failureDetail({ stderr: [BANNER, REFRESH, WEBSOCKET, FINAL].join('\n'), exitCode: 1 });
    assert.ok(!detail.includes(BANNER), detail);
    assert.ok(!detail.includes('failed to refresh available models'), 'side note left out when more was said');
    assert.ok(!/2026-10-29T/.test(detail), 'log timestamps stripped');
    assert.ok(detail.includes(FINAL), 'the final error survives the cut whole');
  });

  it('keeps the END of a long stderr', () => {
    const noise = Array.from({ length: 4 }, (_, i) => `ERROR something_else::module: ${'x'.repeat(200)} ${i}`);
    const detail = CodexAdapter._failureDetail({ stderr: [BANNER, ...noise, FINAL].join('\n'), exitCode: 1 });
    assert.ok(detail.includes(FINAL), detail);
    assert.ok(detail.startsWith('…'), 'says it was cut');
  });

  it('leaves out the unknown-model metadata warning', () => {
    const detail = CodexAdapter._failureDetail({
      stderr: [BANNER, 'warning: Model metadata for `gpt-6-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.'].join('\n'),
      exitCode: 1,
    });
    assert.strictEqual(detail, 'codex exited with code 1');
  });

  // Field report 2026-11-14: "Codex stopped partway > …item_id=… dropping
  // turn-scoped item for unknown turn id `0…" — history bookkeeping codex
  // logs while resuming a thread, quoted because nothing else was in stderr.
  const DROPPED = (n) => `2026-11-14T02:44:0${n}.123456Z  WARN codex_app_server_protocol::protocol::thread_history: `
    + `dropping turn-scoped item for unknown turn id \`019a8${n}\` thread_id=\`01a1d7b9-09c0-7151-9017-5e1aaea1a2c8\` item_id="item_${n}"`;

  it('never quotes the dropped turn-scoped item records', () => {
    const stderr = [BANNER, DROPPED(1), DROPPED(2), DROPPED(3)].join('\n');
    assert.strictEqual(CodexAdapter._failureDetail({ stderr, exitCode: 1 }), 'codex exited with code 1');
    const withWarn = CodexAdapter._failureDetail({ stderr: [stderr, REFRESH].join('\n'), exitCode: 1 });
    assert.ok(withWarn.includes('failed to refresh available models'), withWarn);
    assert.ok(!withWarn.includes('turn-scoped'), withWarn);
  });

  // Review of the first fix: the same records coloured (FORCE_COLOR, --color
  // always) were not read as log records at all, and so were quoted.
  it('never quotes them coloured either', () => {
    const coloured = (n) => DROPPED(n)
      .replace(/^(\S+)\s+WARN /, '\x1b[2m$1\x1b[0m \x1b[33m WARN\x1b[0m ');
    const stderr = [BANNER, coloured(1), coloured(2)].join('\n');
    assert.strictEqual(CodexAdapter._failureDetail({ stderr, exitCode: 1 }), 'codex exited with code 1');
  });

  it("never quotes the analytics reducer's dropped-item records", () => {
    const at = '2026-11-14T02:44:09.000000Z  WARN codex_analytics::reducer: ';
    const stderr = [
      BANNER,
      `${at}dropping turn tool count update: missing turn state thread_id=t turn_id=u item_id=i`,
      `${at}dropping sub-agent activity tool count update: missing turn state thread_id=t turn_id=u`,
      `${at}dropping tool item analytics event: missing item started notification thread_id=t item_id=i`,
    ].join('\n');
    assert.strictEqual(CodexAdapter._failureDetail({ stderr, exitCode: 1 }), 'codex exited with code 1');
  });

  it('still quotes an ERROR that says the same words', () => {
    const stderr = [BANNER, '2026-11-14T02:44:09.000000Z ERROR codex_core::x: dropping turn-scoped item for unknown turn id `t`'].join('\n');
    assert.ok(CodexAdapter._failureDetail({ stderr, exitCode: 1 }).includes('turn-scoped'));
  });

  // A 401 followed by a run of them was read as a stale thread: the thread was
  // dropped and the refused request sent a second time.
  it('sees a refusal behind a run of bookkeeping records', () => {
    const stderr = [
      BANNER,
      '2026-11-14T02:44:00.000000Z ERROR codex_core::client: unexpected status 401 Unauthorized',
      ...[1, 2, 3, 4, 5, 6].map(DROPPED),
    ].join('\n');
    assert.strictEqual(CodexAdapter._serviceRefused({ stderr }), true);
  });

  // Review of the second fix: with those records left out, an earlier 401 came
  // back into the last five lines, and a thread codex said was gone was kept.
  it('drops a thread codex says is gone, whatever came before', () => {
    const stderr = [
      BANNER,
      '2026-11-14T02:44:00.000000Z ERROR codex_models_manager::manager: failed to refresh available models: 401 Unauthorized',
      ...[1, 2, 3, 4, 5, 6].map(DROPPED),
      '2026-11-14T02:44:09.000000Z ERROR codex_exec: no rollout found for thread id thread-1',
    ].join('\n');
    assert.strictEqual(CodexAdapter._serviceRefused({ stderr }), false);
    assert.strictEqual(CodexAdapter._serviceRefused({ errorMessage: 'no rollout found for thread id t', stderr: 'quota exceeded' }), false);
  });

  // Review of the third fix: a WARN mentioning another thread's missing
  // rollout outranked the run's own 401, and a good thread was dropped.
  it("keeps the thread when the run's own error is a refusal", () => {
    const warn = '2026-11-14T02:44:00.000000Z  WARN codex_core::x: no rollout found for thread id different-thread';
    assert.strictEqual(CodexAdapter._serviceRefused({ errorMessage: '401 Unauthorized', stderr: warn }), true);
    // Nor does such a WARN alone count against a refusal at the end of stderr.
    const stderr = [warn, '2026-11-14T02:44:01.000000Z ERROR codex_core::client: unexpected status 429 Too Many Requests'].join('\n');
    assert.strictEqual(CodexAdapter._serviceRefused({ stderr }), true);
  });

  it('says a lost connection is the network, after the quote and whatever its length', () => {
    const noise = Array.from({ length: 4 }, (_, i) => `ERROR other::module: ${'y'.repeat(200)} ${i}`);
    const detail = CodexAdapter._failureDetail({ stderr: [BANNER, ...noise, FINAL].join('\n'), exitCode: 1 });
    assert.match(detail, /lost its connection to the model service/);
    assert.match(detail, /network, proxy or firewall/);
    assert.ok(detail.indexOf(FINAL) < detail.indexOf('lost its connection'));
  });

  it('gives no network advice when the service answered with a refusal', () => {
    const detail = CodexAdapter._failureDetail({
      stderr: 'ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 401 Unauthorized',
      exitCode: 1,
    });
    assert.doesNotMatch(detail, /lost its connection/);
    const quota = CodexAdapter._failureDetail({
      errorMessage: "stream disconnected before completion: You've hit your usage limit.",
    });
    assert.doesNotMatch(quota, /lost its connection/);
  });

  // Daily errors dashboard, 2026-12-10: every message failed this way and
  // said only "Codex failed to complete this run".
  it('a run that sent no credential says to sign Codex in', () => {
    const errorMessage = 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses';
    const detail = CodexAdapter._failureDetail({ errorMessage });
    assert.match(detail, /Codex is not signed in on this device/);
    assert.match(detail, /codex login/);
    assert.doesNotMatch(detail, /lost its connection/);
    // A key is set: it did not arrive, and asking for one again would not help.
    const custom = CodexAdapter._failureDetail({ errorMessage }, { customProvider: { baseUrl: 'https://relay.example/v1' } });
    assert.match(custom, /has an API key set, but it did not reach relay\.example/);
    assert.match(custom, /Authorization header/);
    const keyed = CodexAdapter._failureDetail({ errorMessage }, { hasKey: true });
    assert.match(keyed, /has an OpenAI API key set, but Codex sent no credential/);
    assert.doesNotMatch(keyed, /give this agent an OpenAI API key/);
    // The ChatGPT sign-in's own step: a sign-in, whatever key is set.
    const routing = CodexAdapter._failureDetail({ errorMessage: 'workspace routing discovery unauthorized (401)' }, { hasKey: true });
    assert.match(routing, /Codex is not signed in on this device/);
    assert.doesNotMatch(routing, /give this agent an OpenAI API key/);
  });

  it('a stream that dropped mid-run gets the same advice', () => {
    const detail = CodexAdapter._failureDetail({
      errorMessage: 'stream disconnected before completion: stream closed before response.completed',
    });
    assert.match(detail, /lost its connection/);
  });

  // codex warns of a timed-out model refresh on runs that then fail for
  // another reason; that warning is not evidence of a lost connection.
  const REFRESH_WARN = '2026-10-29T13:09:20.000000Z  WARN codex_models_manager::manager: failed to refresh available models: request timed out';

  it('gives no network advice for a quota, with a timed-out refresh warning in stderr', () => {
    const detail = CodexAdapter._failureDetail({
      errorMessage: 'Quota exceeded. Check your plan and billing details.',
      stderr: [BANNER, REFRESH_WARN].join('\n'),
      exitCode: 1,
    });
    assert.strictEqual(detail, 'Quota exceeded. Check your plan and billing details.');
  });

  it('gives no network advice for a rejected model, with a timed-out refresh warning in stderr', () => {
    const detail = CodexAdapter._failureDetail({
      errorMessage: 'stream error: 400 Bad Request: model not supported',
      stderr: [BANNER, REFRESH_WARN].join('\n'),
      exitCode: 1,
    });
    assert.strictEqual(detail, 'stream error: 400 Bad Request: model not supported');
  });

  it('keeps the upgrade hint, not network advice, for a model that needs a newer Codex (#649)', () => {
    const detail = CodexAdapter._failureDetail({
      errorMessage: '{"detail":"The \'gpt-5.6-sol\' model requires a newer version of Codex."}',
      stderr: [BANNER, REFRESH_WARN].join('\n'),
      exitCode: 1,
    });
    assert.ok(detail.startsWith("The 'gpt-5.6-sol' model requires a newer version of Codex."), detail);
    assert.match(detail, /Update the Codex CLI from OpenAgents Launcher/);
    assert.doesNotMatch(detail, /lost its connection/);
  });

  it('says to pick another model when the ChatGPT plan does not include it', () => {
    const detail = CodexAdapter._failureDetail({
      errorMessage: '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6.1-sol\' model is not supported when using Codex with a ChatGPT account."}}',
      stderr: [BANNER, REFRESH_WARN].join('\n'),
      exitCode: 1,
    });
    assert.ok(detail.startsWith("The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."), detail);
    assert.match(detail, /Pick another model for this agent/);
    assert.doesNotMatch(detail, /lost its connection/);
  });

  it('still names the network when stderr ends in a real connection error', () => {
    const detail = CodexAdapter._failureDetail({
      stderr: [
        BANNER,
        REFRESH_WARN,
        '2026-10-29T13:09:30.000000Z ERROR codex_core::client: stream disconnected before completion: error sending request for url (https://api.openai.com/v1/responses)',
      ].join('\n'),
      exitCode: 1,
    });
    assert.match(detail, /stream disconnected before completion/);
    assert.match(detail, /lost its connection to the model service/);
  });
});

/**
 * Field report 2026-11-08: one agent's channel read "Codex failed to complete
 * this run. > failed to load skill …/impeccable/SKILL.md: invalid YAML" twice,
 * and other channels quoted codex's ChatGPT connector ("worker quit with fatal:
 * Transport channel closed …"). codex-cli 0.167 skips a skill it cannot parse
 * and answers anyway: the line is logged on every run, failed or not.
 */
describe('Codex — log lines written beside a run are not its failure', () => {
  // Verbatim from codex-cli 0.167.0 with a SKILL.md whose front matter has a line without a colon.
  const SKILL = '2026-11-08T05:00:34.736481Z ERROR codex_core::session::session: failed to load skill '
    + '/Users/u/.codex/skills/impeccable/SKILL.md: invalid YAML: could not find expected \':\' at line 4 column 1, '
    + 'while scanning a simple key at line 3 column 1';
  const RMCP = '2026-11-08T02:50:52.116025Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel '
    + 'closed, when Client(HttpRequest(HttpRequest("error decoding response body")))';
  const QUOTA = '2026-11-08T05:00:40.000000Z ERROR codex_core::session: turn error: You\'ve hit your usage limit.';

  it('a clean exit with no reply says so, whatever stderr holds', async () => {
    for (const stderr of [SKILL, RMCP, `${SKILL}\n${RMCP}`]) {
      assert.strictEqual(CodexAdapter._failureDetail({ stderr, exitCode: 0 }), '');
      const sent = [];
      await CodexAdapter.prototype._sendRunFailure.call(
        { sendError: async (c, content) => { sent.push(content); } },
        'chan', { responseText: '', stderr, exitCode: 0, turnStarted: true },
      );
      assert.match(sent[0], /finished without producing a reply/);
      assert.doesNotMatch(sent[0], /failed to load skill|Transport channel closed/);
    }
  });

  it('a clean exit still quotes codex\'s own error event', () => {
    const detail = CodexAdapter._failureDetail({ errorMessage: 'Reconnecting... 5/5 (request timed out)', stderr: SKILL, exitCode: 0 });
    assert.match(detail, /Reconnecting/);
  });

  it('a failed run quotes the real error, not the skill or connector line before it', () => {
    const detail = CodexAdapter._failureDetail({ stderr: [SKILL, RMCP, QUOTA].join('\n'), exitCode: 1 });
    assert.match(detail, /usage limit/);
    assert.doesNotMatch(detail, /failed to load skill|Transport channel closed/);
  });

  it('quotes them only when codex logged nothing else', () => {
    const detail = CodexAdapter._failureDetail({ stderr: SKILL, exitCode: 1 });
    assert.match(detail, /failed to load skill/);
  });
});

// ---------------------------------------------------------------------------
// _sendRunFailure
// ---------------------------------------------------------------------------

describe('Codex — user-visible failure message', () => {
  async function capture(result) {
    const sent = [];
    const fake = { sendError: async (channel, content) => { sent.push({ channel, content }); } };
    await CodexAdapter.prototype._sendRunFailure.call(fake, 'chan', result);
    return sent[0];
  }

  it('includes the failure reason as a quoted detail', async () => {
    const msg = await capture({ errorMessage: 'stream error: 401 Unauthorized', exitCode: 1 });
    assert.ok(msg.content.includes("Codex couldn't run"));
    assert.ok(msg.content.includes('> stream error: 401 Unauthorized'));
  });

  it('falls back to a retry message when there is nothing to report', async () => {
    const msg = await capture({ exitCode: 0 });
    assert.ok(msg.content.includes("Codex couldn't run"));
    assert.ok(msg.content.includes('without producing a reply'));
    assert.ok(!msg.content.includes('>'), 'no empty quote block');
  });
});

// What codex-cli 0.167.0 emits when its Responses endpoint refuses a field
// it sends on every turn, verbatim from a run against a relay that does.
// Reported 2026-11-07: the channel only ever read "Unsupported Responses
// request parameter." — no field, nothing to do about it.
const PARAM_REFUSED_TURN = '{"error":{"message":"Unsupported Responses request parameter.","type":"invalid_request_error","param":"client_metadata","code":"unsupported_parameter"}}';

describe('Codex — a Responses endpoint that refuses a field Codex sends', () => {
  const relay = { baseUrl: 'https://relay.example.com/v1', reasoningEffort: null };

  it('names the field the endpoint refused', () => {
    assert.strictEqual(CodexAdapter._unwrap(PARAM_REFUSED_TURN),
      'Unsupported Responses request parameter. (parameter: client_metadata)');
    // Not twice when the message already says it.
    assert.strictEqual(
      CodexAdapter._unwrap('{"error":{"message":"Unknown parameter: client_metadata","param":"client_metadata"}}'),
      'Unknown parameter: client_metadata');
  });

  it('says every run there will fail, and what to change, on a custom provider', () => {
    const detail = CodexAdapter._failureDetail({ errorMessage: PARAM_REFUSED_TURN, stderr: '', exitCode: 1 }, { customProvider: relay });
    const [quoted, advice] = detail.split('\n\n');
    assert.strictEqual(quoted, 'Unsupported Responses request parameter. (parameter: client_metadata)');
    assert.match(advice, /\(relay\.example\.com\) takes Responses API requests but refuses the "client_metadata" field/);
    assert.match(advice, /every run here will fail the same way/);
    assert.match(advice, /Agent capabilities to "Chat only · Chat Completions API"/);
    assert.doesNotMatch(detail, /lost its connection/);
  });

  it('reaches the channel through the adapter\'s own provider', async () => {
    const sent = [];
    const fake = { _customProvider: relay, sendError: async (_c, content) => { sent.push(content); } };
    await CodexAdapter.prototype._sendRunFailure.call(fake, 'chan', { errorMessage: PARAM_REFUSED_TURN, exitCode: 1, turnFailed: true });
    assert.match(sent[0], /Codex couldn't run/);
    assert.match(sent[0], /> Unsupported Responses request parameter\. \(parameter: client_metadata\)/);
    assert.match(sent[0], /Chat only · Chat Completions API/);
  });

  it('gives no such advice on OpenAI itself, or for a refusal that is not about a field', () => {
    const native = CodexAdapter._failureDetail({ errorMessage: PARAM_REFUSED_TURN, exitCode: 1 });
    assert.strictEqual(native, 'Unsupported Responses request parameter. (parameter: client_metadata)');
    const model = CodexAdapter._failureDetail(
      { errorMessage: '{"error":{"message":"The model `gpt-9` does not exist","param":"model"}}', exitCode: 1 },
      { customProvider: relay });
    assert.doesNotMatch(model, /Agent capabilities/);
  });

  it('leaves a setting the chosen model does not support to the model, not the endpoint', () => {
    const detail = CodexAdapter._failureDetail(
      { errorMessage: '{"error":{"message":"Unsupported parameter: \'reasoning.effort\' is not supported with this model.","param":"reasoning.effort","code":"unsupported_parameter"}}', exitCode: 1 },
      { customProvider: relay });
    assert.doesNotMatch(detail, /every run here will fail|Agent capabilities/);
  });
});

// ---------------------------------------------------------------------------
// a run that spoke, then died
// ---------------------------------------------------------------------------

/**
 * Field report (2026-10, Windows): every Codex turn posted one opening line
 * ("I'll check the install script first…") as its finished reply and stopped.
 * The run had failed after that line, but any text at all was treated as
 * success, so the error only reached daemon.log.
 */
describe('Codex — daily errors dashboard, 2026-12-31', () => {
  const T = '2026-12-30T13:16:00.000Z';

  it('leaves a thread that outgrew an OpenAI-compatible model', () => {
    const over = "This model's maximum context length is 1048576 tokens. However, you requested 1117873 tokens (1117472 in the messages, 401 in the completion).";
    for (const errorMessage of [
      over,
      `Error running remote compact task: {"error":{"message":"${over}"}}`,
      'Your input exceeds the context window of this model. Please adjust your input and try again.',
    ]) assert.match(CodexAdapter._unusableThread({ errorMessage }).status, /continues in a new one/);
    assert.equal(CodexAdapter._unusableThread({ errorMessage: 'You\u2019ve hit your usage limit.' }), null);
  });

  it('never quotes a failed tool call as why the run stopped', () => {
    const tools = `${T} ERROR codex_core::tools::router: error=unsupported custom tool call: exec\n`
      + `${T} ERROR codex_core::tools::router: error=exec_command failed: 403`;
    assert.equal(CodexAdapter._failureDetail({ stderr: tools, exitCode: 1 }), 'codex exited with code 1');
    assert.equal(CodexAdapter._serviceRefused({ stderr: tools }), false);
    // Nor as evidence of a lost connection.
    const timedOut = `${T} ERROR codex_core::tools::router: error=exec_command failed: request timed out`;
    assert.equal(CodexAdapter._failureDetail({ stderr: timedOut, exitCode: 1 }), 'codex exited with code 1');
    assert.match(CodexAdapter._failureDetail({ stderr: `${T} ERROR codex_core::session: stream broke\n${tools}`, exitCode: 1 }), /^stream broke/);
  });

  it('says to sign in when the ChatGPT sign-in cannot be renewed', () => {
    for (const errorMessage of [
      'Failed to refresh token: 400 Bad Request',
      'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
    ]) {
      const out = CodexAdapter._failureDetail({ errorMessage, exitCode: 1 });
      assert.ok(out.startsWith(errorMessage));
      assert.match(out, /codex login/);
    }
    assert.doesNotMatch(CodexAdapter._failureDetail({ errorMessage: 'Failed to refresh token: 503 Service Unavailable' }), /codex login/);
  });

  it('names the settings file when Codex cannot read it', () => {
    const out = CodexAdapter._failureDetail({ stderr: 'Error loading config.toml: unknown variant `default`, expected `fast` or `flex`\nin `service_tier`', exitCode: 1 });
    assert.match(out, /~\/\.codex\/config\.toml/);
  });
});

describe('Codex — partial run that then failed', () => {
  function fakeAdapter(result) {
    const sent = [];
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      agentEnv: {},
      workspaceModel: null,
      _directModel: '',
      _directApiKey: '',
      _directBaseUrl: '',
      _codexBin: 'codex',
      _channelThreads: {},
      workingDir: '',
      _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context',
      _log: () => {},
      _spawnCodex: async () => result,
      sendResponse: async (channel, content, options) => { sent.push({ kind: 'response', content, options }); },
      sendError: async (channel, content) => { sent.push({ kind: 'error', content }); },
    });
    return { fake, sent };
  }

  it('posts the text and then why the run stopped', async () => {
    const { fake, sent } = fakeAdapter({
      responseText: "I'll check the install script first.",
      exitCode: 1,
      turnFailed: true,
      errorMessage: 'stream disconnected before completion',
    });
    await fake._handleViaSubprocess('fix it', 'general');
    assert.deepStrictEqual(sent.map((m) => m.kind), ['response', 'error']);
    assert.equal(sent[0].options.statusKind, 'error');
    assert.ok(sent[1].content.includes('stopped partway'));
    assert.ok(sent[1].content.includes('> stream disconnected before completion'));
  });

  it('treats a non-zero exit with no turn.failed as stopped too', async () => {
    const { fake, sent } = fakeAdapter({ responseText: 'Looking…', exitCode: 1, stderr: 'boom' });
    await fake._handleViaSubprocess('fix it', 'general');
    assert.deepStrictEqual(sent.map((m) => m.kind), ['response', 'error']);
  });

  it('looks the binary up again when the cached path has gone (ENOENT)', async () => {
    const { fake, sent } = fakeAdapter({ responseText: 'Done.', exitCode: 0 });
    const spawned = [];
    fake._codexBin = '/old/runtimes/codex/node_modules/.bin/codex';
    fake._findCodexBinary = () => '/new/bin/codex';
    fake._spawnCodex = async (cmd) => {
      spawned.push(cmd[0]);
      if (cmd[0].startsWith('/old/')) throw Object.assign(new Error(`spawn ${cmd[0]} ENOENT`), { code: 'ENOENT' });
      return { responseText: 'Done.', exitCode: 0 };
    };
    await fake._handleViaSubprocess('fix it', 'general');
    assert.deepStrictEqual(spawned, ['/old/runtimes/codex/node_modules/.bin/codex', '/new/bin/codex']);
    assert.deepStrictEqual(sent.map((m) => m.kind), ['response']);
  });

  it('says the CLI is gone when no binary can be found any more', async () => {
    const { fake, sent } = fakeAdapter({});
    fake._findCodexBinary = () => null;
    fake._spawnCodex = async () => { throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }); };
    await fake._handleViaSubprocess('fix it', 'general');
    assert.equal(sent.length, 1);
    assert.ok(sent[0].content.includes('no longer installed'));
  });

  // Daily errors dashboard, 2026-12-14: "Codex couldn't run — ENOSPC: no
  // space left on device, write" and nothing about what to do.
  it('says the disk is full when a write of its own hit a full disk', async () => {
    const { fake, sent } = fakeAdapter({});
    fake._spawnCodex = async () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
    await fake._handleViaSubprocess('fix it', 'general');
    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /^⚠️ \*\*Codex couldn't run\*\* — The device this agent runs on is out of disk space/);
    assert.match(sent[0].content, /Details: ENOSPC: no space left on device, write$/);
  });

  it('stays quiet when the run reconnected and completed', async () => {
    // codex emits `error` events for retries it recovers from.
    const { fake, sent } = fakeAdapter({
      responseText: 'Done.',
      exitCode: 0,
      errorMessage: 'Reconnecting... 2/5',
    });
    await fake._handleViaSubprocess('fix it', 'general');
    assert.deepStrictEqual(sent.map((m) => m.kind), ['response']);
    assert.equal(sent[0].options.statusKind, 'completed');
  });
});

/**
 * #649: a run died with the API's raw envelope —
 * {"detail":"The 'gpt-5.6-sol' model requires a newer version of Codex..."} —
 * posted into workspace chat braces and all, with no hint about what to do.
 */
describe('CodexAdapter._failureDetail — backend rejections', () => {
  it('unwraps the JSON envelope and names the remedy', () => {
    const out = CodexAdapter._failureDetail({
      errorMessage: JSON.stringify({
        detail: "The 'gpt-5.6-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.",
      }),
    });
    assert.ok(!out.includes('{'), 'no JSON braces reach the user');
    assert.ok(out.includes("requires a newer version of Codex"), 'keeps the backend sentence');
    assert.ok(/Agents → Codex → Update/.test(out), 'says where the update button is');
    assert.ok(/@openai\/codex@latest/.test(out), 'gives the CLI escape hatch');
  });

  it('unwraps the nested { error: { message } } shape', () => {
    const out = CodexAdapter._failureDetail({
      errorMessage: JSON.stringify({ error: { message: 'rate limit exceeded' } }),
    });
    assert.equal(out, 'rate limit exceeded');
  });

  it('leaves an unrelated failure exactly as it was', () => {
    assert.equal(
      CodexAdapter._failureDetail({ errorMessage: 'connection reset by peer' }),
      'connection reset by peer',
    );
    assert.equal(CodexAdapter._failureDetail({ exitCode: 2 }), 'codex exited with code 2');
  });

  it('still redacts secrets after unwrapping', () => {
    const out = CodexAdapter._failureDetail({
      errorMessage: JSON.stringify({ detail: 'bad key sk-abcdef123456789' }),
    });
    assert.ok(!out.includes('sk-abcdef123456789'));
  });
});

/**
 * Field test 2026-10-29: with the device's way to OpenAI cut, the channel sat
 * on "thinking" and the hint above never showed. Reproduced against
 * codex-cli 0.160 behind a dead proxy: it retries in silence (21s when the
 * connection is refused, over four minutes when packets are dropped), then
 * fails with only "workspace routing discovery failed" — the connection
 * errors are in stderr. These fixtures are that run's own output.
 */
describe('Codex — a device that cannot reach the model service', () => {
  const REFUSED_STDERR = [
    '2026-10-29T13:09:22.594334Z ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request',
    '2026-10-29T13:09:25.989624Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when Client(HttpRequest(HttpRequest("http/request failed: error sending request for url (https://chatgpt.com/backend-api/ps/mcp)")))',
  ].join('\n');
  const DROPPED_STDERR = '2026-10-29T13:09:24.317400Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out';

  it('names the network when the run fails with only "workspace routing discovery failed"', () => {
    const detail = CodexAdapter._failureDetail({ errorMessage: 'workspace routing discovery failed', stderr: REFUSED_STDERR, exitCode: 1 });
    assert.ok(detail.startsWith('workspace routing discovery failed'), detail);
    assert.match(detail, /lost its connection to the model service/);
  });

  it('and when it timed out instead', () => {
    const detail = CodexAdapter._failureDetail({ errorMessage: 'workspace routing discovery timed out', stderr: DROPPED_STDERR, exitCode: 1 });
    assert.match(detail, /lost its connection to the model service/);
  });

  it('does not let a sign-in note from codex\'s own MCP connector rule it out', () => {
    const stderr = `${REFUSED_STDERR}\n2026-10-29T13:09:30Z ERROR rmcp::transport::worker: worker quit with fatal: AuthRequired 401 Unauthorized`;
    const detail = CodexAdapter._failureDetail({ errorMessage: 'workspace routing discovery failed', stderr, exitCode: 1 });
    assert.match(detail, /lost its connection/);
  });

  // codex-cli 0.172 against an endpoint answering 403 with a web page
  // (2026-12-07): a network turned away, which the advice above did not cover.
  it('says the network was turned away when the service answered 403 with a web page', () => {
    const page = '<html>\n<head><title>403 Forbidden</title></head>\n<body>\n<center>cloudflare</center>\n</body>\n</html>';
    const raw = CodexAdapter._failureDetail({ errorMessage: `unexpected status 403 Forbidden: ${page}, url: https://chatgpt.com/backend-api/codex/responses`, exitCode: 1 });
    assert.ok(raw.startsWith('unexpected status 403 Forbidden: <html><title>403 Forbidden</title>…</html>, url: https://chatgpt.com/'), raw);
    assert.match(raw, /turned this device's network away/);
    assert.match(raw, /HTTPS_PROXY/);
    assert.doesNotMatch(raw, /<center>/);

    const cloudflare = CodexAdapter._failureDetail({ errorMessage: 'Access blocked by Cloudflare. This usually happens when connecting from a restricted region (status 403 Forbidden), url: https://chatgpt.com/backend-api/codex/responses, cf-ray: 8f1a2b3c4d5e6f70-HKG', exitCode: 1 });
    assert.match(cloudflare, /turned this device's network away/);
  });

  it('finds the page in the model-list refresh when a ChatGPT sign-in fails as routing discovery', () => {
    const stderr = [
      '2026-12-07T06:40:11.123456Z ERROR codex_models_manager::manager: failed to refresh available models: unexpected status 403 Forbidden: <html>',
      '<head><title>403 Forbidden</title></head>',
      '</html>, url: https://chatgpt.com/backend-api/codex/models?client_version=0.172.0',
      ...Array.from({ length: 10 }, (_, i) => `ERROR: Reconnecting... ${(i % 5) + 1}/5`),
      'ERROR: workspace routing discovery failed',
    ].join('\n');
    const detail = CodexAdapter._failureDetail({ errorMessage: 'workspace routing discovery failed', stderr, exitCode: 1 });
    assert.ok(detail.startsWith('workspace routing discovery failed'), detail);
    assert.match(detail, /turned this device's network away/);
    assert.doesNotMatch(detail, /lost its connection/);
  });

  it('still says it is retrying when the retry quotes a web page', () => {
    const status = CodexAdapter._reconnectStatus('Reconnecting... 1/5 (unexpected status 403 Forbidden: <html>\n<head><title>403 Forbidden</title></head>\n<body></body>\n</html>, url: https://chatgpt.com/backend-api/codex/responses)');
    assert.match(status, /^Codex is having trouble reaching the model service and is retrying \(unexpected status 403 Forbidden: <html><title>403 Forbidden<\/title>…<\/html>/);
    assert.doesNotMatch(status, /<body>/);
  });

  it('leaves a refusal of the run\'s own alone, with a blocked page logged beside it', () => {
    const stderr = '2026-12-07T06:40:11Z ERROR codex_models_manager::manager: failed to refresh available models: unexpected status 403 Forbidden: <html><title>403</title></html>';
    const detail = CodexAdapter._failureDetail({ errorMessage: "You've hit your usage limit. Upgrade to Plus to continue.", stderr, exitCode: 1 });
    assert.doesNotMatch(detail, /turned this device's network away/);
  });

  // The page has to be the failure itself, not something a tool was answered
  // with on the way to a failure of another kind.
  it('does not blame the network for a 403 page a tool logged before the run failed for another reason', () => {
    const fetched = '2026-12-07T06:40:11.123456Z ERROR codex_core::tools::web_fetch: fetch https://example.com/report failed: unexpected status 403 Forbidden: <html>\n<head><title>403 Forbidden</title></head>\n<body></body>\n</html>, url: https://example.com/report';
    const work = Array.from({ length: 8 }, (_, i) => `2026-12-07T06:41:0${i}.000000Z ERROR codex_core::exec: command ${i} exited with code 1`);

    // A reason of the run's own, with the page logged right before it.
    const own = CodexAdapter._failureDetail({
      errorMessage: 'Your input exceeds the context window of this model. Please adjust your input and try again.',
      stderr: fetched, exitCode: 1,
    });
    assert.doesNotMatch(own, /turned this device's network away/);

    // A connection dropped long after the fetch: lost, not blocked.
    const dropped = CodexAdapter._failureDetail({
      errorMessage: 'stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)',
      stderr: [fetched, ...work].join('\n'), exitCode: 1,
    });
    assert.doesNotMatch(dropped, /turned this device's network away/);
    assert.match(dropped, /lost its connection/);

    // No error event at all: the reason comes from the end of stderr.
    const fromStderr = CodexAdapter._failureDetail({
      stderr: [fetched, ...work, 'ERROR: stream disconnected before completion: request timed out'].join('\n'), exitCode: 1,
    });
    assert.doesNotMatch(fromStderr, /turned this device's network away/);
  });

  it('does blame the network when the 403 page is what the run failed on', () => {
    const page = '<html>\n<head><title>403 Forbidden</title></head>\n<body></body>\n</html>';
    // Earlier work in the log does not hide it.
    const work = Array.from({ length: 8 }, (_, i) => `2026-12-07T06:41:0${i}.000000Z ERROR codex_core::exec: command ${i} exited with code 1`);
    const last = CodexAdapter._failureDetail({
      stderr: [...work, `ERROR: unexpected status 403 Forbidden: ${page}, url: https://chatgpt.com/backend-api/codex/responses?api_key=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789`].join('\n'),
      exitCode: 1,
    });
    assert.match(last, /turned this device's network away/);
    assert.match(last, /<html><title>403 Forbidden<\/title>…<\/html>/);
    // What is quoted is still redacted.
    assert.doesNotMatch(last, /abcdefghijklmnopqrstuvwxyz0123456789/);

    // Retries that quote the page, then the run gives up.
    const retried = CodexAdapter._failureDetail({
      errorMessage: 'workspace routing discovery failed',
      stderr: [
        ...work,
        ...Array.from({ length: 5 }, (_, i) => `ERROR: Reconnecting... ${i + 1}/5 (unexpected status 403 Forbidden: ${page}, url: https://chatgpt.com/backend-api/codex/responses)`),
        'ERROR: workspace routing discovery failed',
      ].join('\n'),
      exitCode: 1,
    });
    assert.match(retried, /turned this device's network away/);
  });

  it('reads a retry as a status, and anything else as nothing', () => {
    assert.equal(
      CodexAdapter._reconnectStatus('Reconnecting... 2/5 (workspace routing discovery failed)'),
      'Codex is having trouble reaching the model service and is retrying (workspace routing discovery failed)…',
    );
    assert.equal(
      CodexAdapter._reconnectStatus('Reconnecting... 3/5'),
      'Codex is having trouble reaching the model service and is retrying…',
    );
    assert.equal(CodexAdapter._reconnectStatus('workspace routing discovery failed'), '');
    assert.equal(CodexAdapter._reconnectStatus(''), '');
    assert.ok(!CodexAdapter._reconnectStatus('Reconnecting... 1/5 (bad key sk-abcdef1234567890xyz)').includes('sk-abcdef1234567890xyz'));
  });

  describe('end to end, through a CLI that replays that run', () => {
    const IS_WINDOWS = process.platform === 'win32';
    let root;
    let bin;
    let runsLog;
    before(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-codex-offline-'));
      const events = [
        { type: 'thread.started', thread_id: 't-1' },
        { type: 'turn.started' },
        ...[2, 3, 4, 5].map((n) => ({ type: 'error', message: `Reconnecting... ${n}/5 (workspace routing discovery failed)` })),
        { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Falling back from WebSockets to HTTPS transport. workspace routing discovery failed' } },
        ...[1, 2, 3, 4, 5].map((n) => ({ type: 'error', message: `Reconnecting... ${n}/5 (workspace routing discovery failed)` })),
        { type: 'error', message: 'workspace routing discovery failed' },
        { type: 'turn.failed', error: { message: 'workspace routing discovery failed' } },
      ];
      const entry = path.join(root, 'fake-codex.js');
      runsLog = path.join(root, 'runs.log');
      fs.writeFileSync(entry, [
        `require('fs').appendFileSync(${JSON.stringify(runsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        `  process.stderr.write(${JSON.stringify(`Reading prompt from stdin...\n${REFUSED_STDERR}\n`)});`,
        `  for (const e of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(e) + '\\n');`,
        "  process.exitCode = 1;",
        "});",
      ].join('\n'));
      if (IS_WINDOWS) {
        bin = path.join(root, 'codex.cmd');
        fs.writeFileSync(bin, '@ECHO off\r\n"%_prog%"  "%dp0%\\fake-codex.js" %*\r\n');
      } else {
        fs.chmodSync(entry, 0o755);
        fs.writeFileSync(path.join(root, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
        fs.chmodSync(path.join(root, 'codex'), 0o755);
        bin = path.join(root, 'codex');
      }
    });
    after(() => { fs.rmSync(root, { recursive: true, force: true }); });

    const runs = () => (fs.existsSync(runsLog) ? fs.readFileSync(runsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

    it('says once that it is retrying, then fails with the network named', async () => {
      fs.rmSync(runsLog, { force: true });
      const posted = [];
      const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
        agentEnv: { ...process.env }, workspaceModel: null, _directModel: '', _directApiKey: '', _directBaseUrl: '',
        _codexBin: bin, _channelThreads: {}, _channelProcesses: {}, workingDir: root,
        _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context', _log: () => {}, _saveSessions: () => {},
        _stoppedBeforeStart: () => false, _stopRequestedDuringTurn: () => false,
        sendThinking: async () => {},
        sendStatus: async (ch, m) => { posted.push({ kind: 'status', m }); },
        sendResponse: async (ch, m) => { posted.push({ kind: 'response', m }); },
        sendError: async (ch, m) => { posted.push({ kind: 'error', m }); },
      });
      await adapter._handleViaSubprocess('hi', 'general');
      assert.deepEqual(posted.map((p) => p.kind), ['status', 'error'], JSON.stringify(posted));
      assert.match(posted[0].m, /retrying \(workspace routing discovery failed\)/);
      assert.match(posted[1].m, /> workspace routing discovery failed/);
      assert.match(posted[1].m, /network, proxy or firewall/);
      assert.ok(!posted[1].m.includes('Reading prompt from stdin'));
    });

    // The field test that found this: the status showed twice and the
    // failure took seven minutes, because the failed resumed run was taken
    // for a stale thread, the thread dropped and the whole run repeated.
    it('runs once on a resumed thread, and keeps the thread', async () => {
      fs.rmSync(runsLog, { force: true });
      const posted = [];
      let saved = 0;
      const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
        agentEnv: { ...process.env }, workspaceModel: null, _directModel: '', _directApiKey: '', _directBaseUrl: '',
        _codexBin: bin, _channelThreads: { general: 't-1' }, _channelProcesses: {}, workingDir: root,
        _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context', _log: () => {}, _saveSessions: () => { saved++; },
        _stoppedBeforeStart: () => false, _stopRequestedDuringTurn: () => false,
        sendThinking: async () => {},
        sendStatus: async (ch, m) => { posted.push({ kind: 'status', m }); },
        sendResponse: async (ch, m) => { posted.push({ kind: 'response', m }); },
        sendError: async (ch, m) => { posted.push({ kind: 'error', m }); },
      });
      await adapter._handleViaSubprocess('hi', 'general');
      assert.equal(runs().length, 1, JSON.stringify(runs()));
      assert.deepEqual(runs()[0].slice(-2), ['resume', 't-1']);
      assert.deepEqual(posted.map((p) => p.kind), ['status', 'error'], JSON.stringify(posted));
      assert.equal(adapter._channelThreads.general, 't-1');
    });
  });
});

describe('Codex — what counts as a stale thread', () => {
  function fakeAdapter(results) {
    const calls = [];
    const sent = [];
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      agentEnv: {}, workspaceModel: null, _directModel: '', _directApiKey: '', _directBaseUrl: '',
      _codexBin: 'codex', _channelThreads: { general: 'old-thread' }, workingDir: '', _busyRetryMs: 0,
      _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context', _log: () => {}, _saveSessions: () => {},
      _spawnCodex: async (cmd) => { calls.push(cmd); return results[calls.length - 1]; },
      sendStatus: async (ch, m) => { sent.push({ kind: 'status', m }); },
      sendResponse: async (ch, m) => { sent.push({ kind: 'response', m }); },
      sendError: async (ch, m) => { sent.push({ kind: 'error', m }); },
    });
    return { fake, calls, sent };
  }

  // Field report (core 0.2.226): one channel failed every message with this,
  // because codex resends the whole thread and one item in it is over the limit.
  it('a thread the API refuses as too large is dropped, said so, and the turn run fresh', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
        errorMessage: "[ArrayParam] [input[77].content] [array_above_max_length] Invalid 'input[77].content': array too long. Expected an array with maximum length 128" },
      { exitCode: 0, responseText: 'fresh answer', turnStarted: true },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('resume'));
    assert.ok(!calls[1].includes('resume'));
    assert.deepEqual(sent.map((s) => s.kind), ['status', 'response'], JSON.stringify(sent));
    assert.match(sent[0].m, /continues in a new one/);
    assert.equal(sent[1].m, 'fresh answer');
  });

  it('a new thread that is still too large is reported, not run a third time', async () => {
    const tooLarge = { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
      errorMessage: "Invalid 'input[3].content': array too long [array_above_max_length]" };
    const { fake, calls, sent } = fakeAdapter([tooLarge, tooLarge]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.equal(sent[sent.length - 1].kind, 'error');
    assert.match(sent[sent.length - 1].m, /array_above_max_length/);
    // The message itself is over the limit, so the conversation is kept.
    assert.equal(fake._channelThreads.general, 'old-thread');
    assert.ok(!sent.some((s) => s.kind === 'status'), JSON.stringify(sent));
  });

  // A Codex agent on deepseek-flash behind a relay (2026-12-30): every message
  // resumed a thread past the model's window and failed the same way.
  const OVER = "This model's maximum context length is 1048576 tokens. However, you requested 1113147 tokens "
    + '(1112746 in the messages, 401 in the completion). Please reduce the length of the messages or completion. '
    + '(request_id: 41d20ae7-098e-4b70-affe-c4e12af07e66)';

  it("a thread past an OpenAI-compatible model's context length is dropped, said so, and the turn run fresh", async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true, errorMessage: OVER },
      { exitCode: 0, responseText: 'fresh answer', turnStarted: true },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('resume'));
    assert.ok(!calls[1].includes('resume'));
    assert.deepEqual(sent.map((s) => s.kind), ['status', 'response'], JSON.stringify(sent));
    assert.match(sent[0].m, /continues in a new one/);
    assert.doesNotMatch(sent[0].m, /not run again/);
  });

  it('a turn that crossed the limit after it acted is not run again, and the next message starts a new thread', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true, ranTools: true, acted: true, errorMessage: OVER },
    ]);
    await fake._handleViaSubprocess('send the weekly report', 'general');
    assert.equal(calls.length, 1);
    assert.equal(fake._channelThreads.general, undefined);
    assert.deepEqual(sent.map((s) => s.kind), ['error', 'status'], JSON.stringify(sent));
    assert.match(sent[0].m, /stopped partway/);
    assert.match(sent[0].m, /maximum context length/);
    assert.match(sent[1].m, /continues in a new one/);
    assert.match(sent[1].m, /not run again/);
    assert.match(sent[1].m, /next message starts a new Codex thread/);
  });

  it('what a turn did before it failed decides whether it may run again', () => {
    for (const item of [
      { type: 'command_execution', command: 'git push' },
      { type: 'file_change', changes: [{ path: 'a.js' }] },
      { type: 'mcp_tool_call', server: 'mail', tool: 'send' },
      { type: 'collab_tool_call', tool: 'spawn_agent' },
      { type: 'collab_tool_call', tool: 'send_message' },
      // codex reports resuming an agent as `wait` too.
      { type: 'collab_tool_call', tool: 'wait' },
      { type: 'collab_tool_call', tool: 'interrupt_agent' },
      // A message to a sub-agent shows as nothing else (codex's own JSONL test).
      { type: 'sub_agent_activity', kind: 'interacted' },
      { type: 'sub_agent_activity', kind: 'interrupted' },
      { type: 'tool_call', tool: 'exec' },
      { type: 'tool_call', tool: 'send_message_to_user_async' },
    ]) assert.equal(CodexAdapter._itemActs(item), true, JSON.stringify(item));
    for (const item of [
      { type: 'tool_call', tool: 'view_image' },
      { type: 'tool_call', tool: 'sleep' },
      { type: 'tool_call', tool: 'tool_search' },
      { type: 'collab_tool_call', tool: 'list_agents' },
      // Multi-agent v2, codex-cli 0.180.0.
      { type: 'tool_call', tool: 'collaborationlist_agents' },
      { type: 'sub_agent_activity', kind: 'completed' },
      { type: 'web_search', query: 'deepseek context length' },
      { type: 'reasoning', text: '...' },
      { type: 'agent_message', text: 'Checking' },
      { type: 'todo_list', items: [] },
      null,
    ]) assert.equal(CodexAdapter._itemActs(item), false, JSON.stringify(item));
  });

  it('only the run error or the stderr reason counts as a too-large thread', () => {
    assert.equal(CodexAdapter._threadTooLarge({ errorMessage: 'context_length_exceeded: input too long' }), true);
    assert.equal(CodexAdapter._threadTooLarge({ stderr: 'Error: array_above_max_length' }), true);
    assert.equal(CodexAdapter._threadTooLarge({ errorMessage: 'usage limit', stderr: 'Error: array_above_max_length' }), false);
    assert.equal(CodexAdapter._threadTooLarge({}), false);
  });

  // Daily errors dashboard, 2026-11-17: two agents failed every message for
  // hours after their user signed Codex in to another ChatGPT account.
  it('a thread whose encrypted content this account cannot verify is dropped, said so, and run fresh', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
        errorMessage: 'Error running remote compact task: {"type":"error","error":{"message":"The encrypted content for item '
          + 'rs_0c2f9e1d7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f could not be verified. Reason: Encrypted content item_id did not '
          + 'match the target item id.","type":"invalid_request_error","param":null,"code":"invalid_encrypted_content"}}' },
      { exitCode: 0, responseText: 'fresh answer', turnStarted: true },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('resume'));
    assert.ok(!calls[1].includes('resume'));
    assert.deepEqual(sent.map((s) => s.kind), ['status', 'response'], JSON.stringify(sent));
    assert.match(sent[0].m, /different account/);
    assert.equal(sent[1].m, 'fresh answer');
  });

  it('a new thread that still fails verification is reported, not run a third time', async () => {
    const unverifiable = { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
      errorMessage: 'The encrypted content for item rs_1 could not be verified.' };
    const { fake, calls, sent } = fakeAdapter([unverifiable, unverifiable]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.equal(sent[sent.length - 1].kind, 'error');
    assert.match(sent[sent.length - 1].m, /could not be verified/);
  });

  it('a reply cut short by unverifiable content is posted, and the next message starts a new thread', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: 'Looking at the skill list', turnStarted: true, turnFailed: true,
        errorMessage: 'Error running remote compact task: {"error":{"code":"invalid_encrypted_content"}}' },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 1);
    assert.equal(fake._channelThreads.general, undefined);
    assert.equal(sent[0].kind, 'response');
    assert.match(sent[sent.length - 1].m, /continues in a new one/);
  });

  it('only the run error or the stderr reason counts as unverifiable content', () => {
    assert.equal(CodexAdapter._threadUnverifiable({ errorMessage: 'code: invalid_encrypted_content' }), true);
    assert.equal(CodexAdapter._threadUnverifiable({ stderr: 'Error: The encrypted content for item rs_9 could not be decrypted' }), true);
    assert.equal(CodexAdapter._threadUnverifiable({ errorMessage: 'usage limit', stderr: 'Error: invalid_encrypted_content' }), false);
    assert.equal(CodexAdapter._threadUnverifiable({ errorMessage: 'stream disconnected before completion' }), false);
    assert.equal(CodexAdapter._threadUnverifiable({}), false);
  });

  // Daily errors dashboard, 2026-12-02/03: Responses bridges in front of other
  // models refused the thread's compacted state on every message of a channel.
  it('a thread whose compacted state the endpoint cannot replay is dropped, said so, and run fresh', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
        errorMessage: 'Error running remote compact task: {"error":{"message":"This compaction checkpoint cannot be '
          + 'converted to a text summary for this upstream","type":"invalid_request_error"}}' },
      { exitCode: 0, responseText: 'fresh answer', turnStarted: true },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('resume'));
    assert.ok(!calls[1].includes('resume'));
    assert.deepEqual(sent.map((s) => s.kind), ['status', 'response'], JSON.stringify(sent));
    assert.match(sent[0].m, /compacted summary/);
    assert.equal(sent[1].m, 'fresh answer');
  });

  it('a reply cut short by state the bridge cannot replay is posted, and the next message starts a new thread', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: 'Checking the POS code', turnStarted: true, turnFailed: true,
        errorMessage: 'Persisted response contains hosted-tool, compaction, or unverifiable hidden reasoning state '
          + 'that Rustponses cannot replay' },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 1);
    assert.equal(fake._channelThreads.general, undefined);
    assert.equal(sent[0].kind, 'response');
    assert.match(sent[sent.length - 1].m, /continues in a new one/);
  });

  // Daily errors dashboard, 2026-12-02: four messages in a row failed while
  // another codex process held the channel's thread.
  const BUSY = { exitCode: 1, responseText: '', turnStarted: false,
    stderr: 'WARN codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request\n'
      + 'Error: thread/resume: thread/resume failed: thread old-thread already has an active writer' };

  it('a thread another codex process holds is resumed again once, since the writer may be a run of ours still exiting', async () => {
    const { fake, calls, sent } = fakeAdapter([BUSY, { exitCode: 0, responseText: 'same thread', turnStarted: true }]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('resume'));
    assert.ok(calls[1].includes('resume'));
    assert.equal(fake._channelThreads.general, 'old-thread');
    assert.deepEqual(sent, [{ kind: 'response', m: 'same thread' }]);
  });

  it('a run that acted is not resumed again for a busy thread, nor run in a new one', async () => {
    // codex reports a busy thread before the turn starts; this keeps it so if
    // a run that acted ever says so.
    const { fake, calls, sent } = fakeAdapter([{ ...BUSY, acted: true }]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 1);
    assert.equal(fake._channelThreads.general, undefined);
    assert.deepEqual(sent.map((s) => s.kind), ['error', 'status'], JSON.stringify(sent));
    assert.match(sent[1].m, /Another Codex process/);
    assert.match(sent[1].m, /not run again/);
  });

  it('a thread another codex process keeps holding is left to it, and the turn runs in a new one', async () => {
    const { fake, calls, sent } = fakeAdapter([BUSY, BUSY, { exitCode: 0, responseText: 'fresh answer', turnStarted: true }]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 3);
    assert.ok(calls[1].includes('resume'));
    assert.ok(!calls[2].includes('resume'));
    assert.deepEqual(sent.map((s) => s.kind), ['status', 'response'], JSON.stringify(sent));
    assert.match(sent[0].m, /Another Codex process/);
    assert.equal(sent[1].m, 'fresh answer');
  });

  it('a new thread that fails for another reason keeps the old one, and says nothing about moving on', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
        errorMessage: 'Error running remote compact task: This compaction checkpoint cannot be converted to a text summary' },
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true, errorMessage: 'stream disconnected before completion' },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.equal(fake._channelThreads.general, 'old-thread');
    assert.deepEqual(sent.map((s) => s.kind), ['error'], JSON.stringify(sent));
  });

  it('a stop during the new thread keeps the old one', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
        errorMessage: "Invalid 'input[3].content': array too long [array_above_max_length]" },
      { stopped: true, responseText: '', exitCode: null },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.equal(fake._channelThreads.general, 'old-thread');
    assert.deepEqual(sent, []);
  });

  it('a LiteLLM context-window refusal counts as a too-large thread', () => {
    assert.equal(CodexAdapter._threadTooLarge({ errorMessage: 'litellm.ContextWindowExceededError: litellm.BadRequestError: '
      + 'ContextWindowExceededError: Nvidia_nimException - This model\'s maximum context length is 196608 tokens' }), true);
    assert.equal(CodexAdapter._threadUnreplayable({ errorMessage: 'usage limit', stderr: 'Error: This compaction checkpoint cannot be converted' }), false);
    assert.equal(CodexAdapter._threadBusy({ errorMessage: 'stream disconnected before completion' }), false);
  });

  it("codex's own context-window error counts as a too-large thread, and the turn runs in a new one", async () => {
    // Daily errors dashboard, 2026-12-16: nineteen messages in a row resumed
    // the same thread and failed the same way.
    const FULL = 'Error running remote compact task: Codex ran out of room in the model\'s context window. '
      + 'Start a new thread or clear earlier history before retrying.';
    assert.equal(CodexAdapter._threadTooLarge({ errorMessage: FULL }), true);
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true, errorMessage: FULL },
      { exitCode: 0, responseText: 'fresh answer', turnStarted: true },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('resume'));
    assert.ok(!calls[1].includes('resume'));
    assert.deepEqual(sent.map((s) => s.kind), ['status', 'response'], JSON.stringify(sent));
    assert.match(sent[0].m, /continues in a new one/);
    assert.equal(CodexAdapter._threadTooLarge({ errorMessage: 'unexpected status 413 Payload Too Large: minimax-shim: '
      + 'request body too large (12009137 bytes > 12000000), url: http://127.0.0.1:8080/v1/responses' }), true);
    assert.equal(CodexAdapter._threadTooLarge({ errorMessage: 'unexpected status 413 Request Entity Too Large: <html>' }), true);
  });

  it('a thread this codex cannot reopen is replaced, even with a usage limit in the same stderr', async () => {
    // Daily errors dashboard, 2026-12-21.
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: false, turnFailed: false, errorMessage: '',
        stderr: "ERROR: You've hit your usage limit.\n"
          + 'Error: thread/resume: thread/resume failed: list_turns is not supported yet (code -32601)' },
      { exitCode: 0, responseText: 'fresh answer', turnStarted: true },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(!calls[1].includes('resume'));
    assert.deepEqual(sent.map((s) => s.kind), ['status', 'response'], JSON.stringify(sent));
    assert.match(sent[0].m, /could not reopen this conversation/);
  });

  it('a thread codex cannot find is dropped and the turn run fresh', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: false,
        stderr: 'Error: thread/resume: thread/resume failed: no rollout found for thread id old-thread (code -32600)' },
      { exitCode: 0, responseText: 'fresh answer', turnStarted: true },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('resume'));
    assert.ok(!calls[1].includes('resume'));
    assert.equal(fake._channelThreads.general, undefined);
    assert.deepEqual(sent, [{ kind: 'response', m: 'fresh answer' }]);
  });

  it('a resumed turn that failed keeps its thread and is not run again', async () => {
    const { fake, calls, sent } = fakeAdapter([
      { exitCode: 1, responseText: '', turnStarted: true, turnFailed: true,
        errorMessage: 'workspace routing discovery failed', stderr: 'ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request' },
    ]);
    await fake._handleViaSubprocess('hi', 'general');
    assert.equal(calls.length, 1);
    assert.equal(fake._channelThreads.general, 'old-thread');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].kind, 'error');
    assert.match(sent[0].m, /lost its connection/);
  });
});

/**
 * Field report 2026-11-17 (daily errors dashboard): two agents acknowledged
 * each other in a channel, codex ended each turn with nothing to add, and one
 * agent posted "Codex couldn't run — Codex finished without producing a
 * reply" 14 times in two minutes.
 */
describe('Codex — a turn another agent started may end without a reply', () => {
  const fakeAdapter = (result) => {
    const errors = [];
    const statuses = [];
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      agentEnv: {}, workspaceModel: null, _directModel: 'gpt-test',
      _directApiKey: '', _directBaseUrl: '', _codexBin: 'codex',
      _channelThreads: {}, workingDir: '',
      _buildSystemContext: () => 'system context', _buildWorkspaceReference: () => 'system context', _log: () => {},
      _spawnCodex: async () => result,
      sendError: async (c, content) => { errors.push(content); },
      sendStatus: async (c, content) => { statuses.push(content); },
      sendResponse: async () => { throw new Error('no reply expected'); },
    });
    return { fake, errors, statuses };
  };
  const QUIET = { responseText: '', stderr: '', exitCode: 0, turnStarted: true };

  it('posts a status, not an error, when codex finished cleanly', async () => {
    const { fake, errors, statuses } = fakeAdapter(QUIET);
    await fake._handleViaSubprocess('Noted, thanks.', 'general', [], { fromAgent: true });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(statuses, ['Nothing to add, so no reply was posted.']);
  });

  it('a turn that ran commands or edited files and said nothing still gets the error', async () => {
    // Review of PR #1112: another agent asked for a task, codex did work and
    // wrote no reply; a status alone left whoever asked waiting.
    const { fake, errors, statuses } = fakeAdapter({ ...QUIET, ranTools: true });
    await fake._handleViaSubprocess('Please run the migration', 'general', [], { fromAgent: true });
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /finished without producing a reply/);
    assert.deepStrictEqual(statuses, []);
  });

  it('a person\'s message still gets the error', async () => {
    const { fake, errors } = fakeAdapter(QUIET);
    await fake._handleViaSubprocess('hello', 'general');
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /finished without producing a reply/);
  });

  it('a run that failed is reported whoever sent the message', async () => {
    for (const result of [
      { ...QUIET, errorMessage: 'stream disconnected before completion' },
      { ...QUIET, turnFailed: true, errorMessage: 'turn failed' },
      { ...QUIET, exitCode: 1 },
      { ...QUIET, exitCode: null, signal: 'SIGTERM' },
    ]) {
      const { fake, errors } = fakeAdapter(result);
      await fake._handleViaSubprocess('Noted, thanks.', 'general', [], { fromAgent: true });
      assert.strictEqual(errors.length, 1, JSON.stringify(result));
      assert.doesNotMatch(errors[0], /finished without producing a reply/);
    }
  });

  it('_handleMessage marks another agent\'s message, but not a workflow step handed on', async () => {
    const seen = [];
    const fake = Object.assign(Object.create(CodexAdapter.prototype), {
      channelName: 'general', _useCliMode: true, _log: () => {},
      _autoTitleChannel: async () => {}, sendStatus: async () => {},
      _handleViaSubprocess: async (content, channel, atts, opts) => { seen.push(opts.fromAgent); },
    });
    await fake._handleMessage({ content: 'noted', senderType: 'agent' });
    await fake._handleMessage({ content: 'next step', senderType: 'agent', metadata: { orchestration: { action: 'next' } } });
    await fake._handleMessage({ content: 'hi', senderType: 'human' });
    assert.deepStrictEqual(seen, [true, false, false]);
  });
});

/**
 * Field report 2026-11-17: an agent pointed at a DeepSeek-compatible endpoint
 * with no model set failed every message with "The supported API model names
 * are deepseek-flash, deepseek-v4-pro, but you passed gpt-6.1-sol": Codex had
 * sent its own default.
 */
describe('Codex — an endpoint that serves other models', () => {
  const REFUSAL = 'The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed gpt-6.1-sol. (request_id: 5f3a55aa)';

  it('names the default Codex sent when no model is set, and the models the endpoint serves', () => {
    const detail = CodexAdapter._failureDetail({ errorMessage: REFUSAL, exitCode: 1 }, { modelChosen: false });
    assert.ok(detail.startsWith(REFUSAL), detail);
    assert.match(detail, /This endpoint serves deepseek-flash, deepseek-v4-pro\./);
    assert.match(detail, /No model is set for this agent, so Codex sent its own default \(gpt-6\.1-sol\)\./);
    assert.match(detail, /Pick one of those models/);
  });

  it('does not blame a missing model when one was chosen', () => {
    const detail = CodexAdapter._failureDetail({ errorMessage: REFUSAL, exitCode: 1 });
    assert.match(detail, /This endpoint serves deepseek-flash, deepseek-v4-pro\. Pick one/);
    assert.doesNotMatch(detail, /No model is set/);
  });

  it('the channel is told which case it is', async () => {
    const sent = [];
    const ctx = Object.assign(Object.create(CodexAdapter.prototype), {
      workspaceModel: null, _directModel: '', _planFallbackModel: null, _customProvider: null,
      sendError: async (c, content) => { sent.push(content); },
    });
    await ctx._sendRunFailure('chan', { errorMessage: REFUSAL, exitCode: 1 });
    assert.match(sent[0], /Codex couldn't run/);
    assert.match(sent[0], /sent its own default \(gpt-6\.1-sol\)/);
  });
});

describe('Codex — an endpoint with a long list of models', () => {
  it('still explains when the list pushes the passed model past the quoted cap', () => {
    const names = Array.from({ length: 60 }, (_, i) => `vendor-model-${i}`).join(', ');
    const errorMessage = `The supported API model names are ${names}, but you passed gpt-6.1-sol.`;
    const detail = CodexAdapter._failureDetail({ errorMessage, exitCode: 1 }, { modelChosen: false });
    assert.match(detail, /sent its own default \(gpt-6\.1-sol\)/);
    assert.match(detail, /This endpoint serves vendor-model-0, .*…\./);
  });
});

/**
 * Daily errors 2026-12-01: codex agents on third-party models behind a local
 * LiteLLM relay posted "Codex finished without producing a reply" 16 times,
 * and the daemon log held nothing about those runs. A clean exit with no
 * reply now logs what the run produced, and the channel is told which of the
 * known shapes it was.
 */
describe('Codex — a clean exit with no reply', () => {
  const run = async (events, stderr = '') => {
    const logs = [];
    const a = Object.assign(new CodexAdapter({
      workspaceId: 'ws-empty-test', channelName: 'general', agentName: 'codex', token: 'test',
      workingDir: os.tmpdir(), agentEnv: {},
    }), {
      _log(line) { logs.push(line); },
      sendThinking: async () => {},
      sendStatus: async () => {},
    });
    const output = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
    const script = `process.stdout.write(${JSON.stringify(output)}); process.stderr.write(${JSON.stringify(stderr)})`;
    const result = await a._spawnCodex([process.execPath, '-e', script], process.env, 'general', 'hello');
    return { result, logs };
  };
  const failure = async (result, customProvider = null) => {
    const sent = [];
    await CodexAdapter.prototype._sendRunFailure.call(
      { _customProvider: customProvider, sendError: async (c, content) => { sent.push(content); } },
      'chan', { stderr: '', exitCode: 0, ...result },
    );
    return sent[0];
  };

  it('keeps the reasoning, the token usage and the notes codex left', async () => {
    const { result, logs } = await run([
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'reasoning', text: 'Thinking about it' } },
      { type: 'item.completed', item: { type: 'error', message: 'skills scan reached its traversal limit' } },
      { type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 40 } },
    ], 'Reading prompt from stdin...\n');
    assert.strictEqual(result.responseText, '');
    assert.strictEqual(result.reasoningChars, 'Thinking about it'.length);
    assert.deepStrictEqual(result.usage, { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 40 });
    assert.deepStrictEqual(result.warnings, ['skills scan reached its traversal limit']);
    const line = logs.find((l) => l.startsWith('Codex exited 0 with no reply'));
    assert.ok(line, logs.join('\n'));
    assert.match(line, /reasoning×1/);
    assert.match(line, /out 40/);
    assert.match(line, /skills scan/);
    assert.match(line, /Reading prompt from stdin/);
  });

  it('logs nothing extra for a run that replied', async () => {
    const { logs } = await run([
      { type: 'item.completed', item: { type: 'agent_message', text: 'Hi' } },
      { type: 'turn.completed', usage: { output_tokens: 3 } },
    ]);
    assert.ok(!logs.some((l) => l.startsWith('Codex exited 0 with no reply')));
  });

  it('says the model reasoned but wrote no answer', async () => {
    const msg = await failure({ reasoningChars: 300, usage: { output_tokens: 90 } });
    assert.match(msg, /finished without producing a reply/);
    assert.match(msg, /reasoned about the task but ended its turn without writing an answer/);
  });

  it('says the model returned nothing at all', async () => {
    const msg = await failure({ usage: { output_tokens: 0 } });
    assert.match(msg, /empty response \(0 output tokens\)/);
  });

  it('marks a run that acted, from a tool that only started, but not one that only looked', async () => {
    const failed = { type: 'turn.failed', error: { message: "This model's maximum context length is 1048576 tokens." } };
    const { result: acted } = await run([
      { type: 'turn.started' },
      { type: 'item.started', item: { type: 'mcp_tool_call', server: 'mail', tool: 'send' } },
      failed,
    ]);
    assert.strictEqual(acted.acted, true);
    assert.strictEqual(acted.ranTools, false);
    const { result: told } = await run([
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_4', type: 'sub_agent_activity', kind: 'interacted' } },
      failed,
    ]);
    assert.strictEqual(told.acted, true);
    const { result: looked } = await run([
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'tool_call', tool: 'view_image' } },
      { type: 'item.completed', item: { type: 'tool_call', tool: 'tool_search' } },
      { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'list_agents', status: 'completed' } },
      { type: 'item.completed', item: { type: 'sub_agent_activity', kind: 'completed' } },
      { type: 'item.completed', item: { type: 'web_search', query: 'x' } },
      failed,
    ]);
    assert.strictEqual(looked.acted, false);
  });

  it('says commands ran with no reply after them', async () => {
    const msg = await failure({ ranTools: true, usage: { output_tokens: 500 } });
    assert.match(msg, /ran commands, then the model ended its turn/);
  });

  it('names a third-party endpoint, and quotes a note beside the cause', async () => {
    const msg = await failure(
      { usage: { output_tokens: 0 }, warnings: ['model sent an empty message'] },
      { baseUrl: 'http://127.0.0.1:4000/v1' },
    );
    assert.match(msg, /third-party endpoint \(127\.0\.0\.1:4000\)/);
    assert.match(msg, /> Codex also noted: model sent an empty message/);
  });

  it('keeps the plain wording when the run left nothing to go on', async () => {
    const msg = await failure({ usage: { output_tokens: 12 } });
    assert.match(msg, /Codex finished without producing a reply\. Please try again\./);
  });

  it('a failed run still quotes its own reason, not these', async () => {
    const msg = await failure({ exitCode: 1, errorMessage: 'stream disconnected before completion', reasoningChars: 10 });
    assert.match(msg, /failed to complete this run/);
    assert.doesNotMatch(msg, /reasoned about the task/);
  });
});

/**
 * Second review of the no-rerun guard (2026-12-31): the run was settled on
 * 'exit', which can fire with events still in the pipes. A tool call read
 * after it made a run that had acted look as if it had not, and it was run
 * again in a new thread (10 of 96 runs in a stress simulation).
 */
describe('Codex — output still in the pipes when codex exits', () => {
  const adapter = (drainWaitMs, extra = {}) => Object.assign(new CodexAdapter({
    workspaceId: 'ws-drain-test', channelName: 'general', agentName: 'codex', token: 'test',
    workingDir: os.tmpdir(), agentEnv: {},
  }), {
    _log() {}, _saveSessions() {}, sendThinking: async () => {}, sendStatus: async () => {},
    ...(drainWaitMs ? { _drainWaitMs: drainWaitMs } : {}),
    ...extra,
  });
  const release = (result) => {
    const held = /held-by (\d+)/.exec(result.stderr);
    if (held) try { process.kill(Number(held[1])); } catch {}
  };
  const jsonl = (events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const ACTED_THEN_OVER = jsonl([
    { type: 'turn.started' },
    { type: 'item.started', item: { type: 'mcp_tool_call', server: 'mail', tool: 'send' } },
    { type: 'turn.failed', error: { message: "This model's maximum context length is 1048576 tokens." } },
  ]);
  // How the process codex started is spawned. Detached, as on Windows Node
  // puts every other child in a job that kills it when its parent exits, so
  // it would die with codex and never write or hold the pipe (seen on
  // Windows 10, Node 22.24). Elsewhere it only gets its own session.
  const HOLDER_OPTS = "{ stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true }";
  // codex exits at once; a process it started writes the events afterwards
  // on the same pipe, so they arrive after 'exit' and before 'close'.
  // untilKilled: codex stays up until the test kills it. A process that
  // signals itself exits with code 1 and no signal on Windows; only a kill
  // from its parent is reported as the signal.
  const writesAfterExit = (output, { delayMs, holdMs = 0, untilKilled = false }) => {
    const writer = `setTimeout(() => process.stdout.write(${JSON.stringify(output)}), ${delayMs}); `
      + `setTimeout(() => {}, ${delayMs + holdMs});`;
    return [
      "const { spawn } = require('child_process');",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], ${HOLDER_OPTS});`,
      "process.stderr.write('held-by ' + child.pid + '\\n');",
      'child.unref();',
      untilKilled ? 'setInterval(() => {}, 1000);' : 'process.exit(1);',
    ].join('\n');
  };

  // codex writes its events and exits; a process it started keeps the pipe
  // open, so 'close' does not come. The events are in the pipe before the
  // exit, so how fast that process starts does not matter.
  const leavesPipeHeld = (output, holdMs) => [
    "const { spawn } = require('child_process');",
    `const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${holdMs})'], ${HOLDER_OPTS});`,
    'child.unref();',
    "process.stderr.write('held-by ' + child.pid + '\\n', () => "
      + `process.stdout.write(${JSON.stringify(output)}, () => process.exit(1)));`,
  ].join('\n');

  it('reads the events that arrive after exit before deciding whether the run acted', async () => {
    const result = await adapter()._spawnCodex(
      [process.execPath, '-e', writesAfterExit(ACTED_THEN_OVER, { delayMs: 50 })], process.env, 'general', 'hello');
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(result.acted, true);
    assert.match(result.errorMessage, /maximum context length/);
  });

  it('does not wait for a process codex left holding the pipe', { timeout: 10000 }, async () => {
    const started = Date.now();
    const result = await adapter(200)._spawnCodex(
      [process.execPath, '-e', leavesPipeHeld(ACTED_THEN_OVER, 30000)], process.env, 'general', 'hello');
    release(result);
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    assert.strictEqual(result.acted, true);
  });

  it('is no longer a run to stop once it has exited, while its pipes drain', { timeout: 10000 }, async () => {
    // A stop pressed in that window waited 5 s on an exit that had already
    // come (a signal leaves exitCode null) and then dropped the next run's
    // registration.
    const a = adapter(300);
    const running = a._spawnCodex(
      [process.execPath, '-e', writesAfterExit('', { delayMs: 0, holdMs: 30000, untilKilled: true })],
      process.env, 'general', 'hello');
    const proc = a._channelProcesses.general;
    assert.ok(proc);
    let err = '';
    await new Promise((r) => proc.stderr.on('data', (c) => { err += c; if (/held-by \d+\n/.test(err)) r(); }));
    const exited = new Promise((r) => proc.once('exit', r));
    proc.kill('SIGTERM');
    await exited;
    assert.strictEqual(proc.signalCode, 'SIGTERM');
    assert.strictEqual(a._channelProcesses.general, undefined);
    const result = await running;
    release(result);
    assert.strictEqual(result.signal, 'SIGTERM');
  });

  it('takes no output after its result is read', { timeout: 10000 }, async () => {
    const statuses = [];
    const a = adapter(100, { sendStatus: async (_, m) => { statuses.push(m); } });
    a._channelThreads.general = 'next-thread';
    const late = jsonl([
      { type: 'thread.started', thread_id: 'late-thread' },
      { type: 'item.completed', item: { type: 'command_execution', command: 'ls', exit_code: 0 } },
    ]);
    const result = await a._spawnCodex(
      [process.execPath, '-e', writesAfterExit(late, { delayMs: 400, holdMs: 400 })], process.env, 'general', 'hello');
    await new Promise((r) => setTimeout(r, 800));
    release(result);
    assert.strictEqual(result.acted, false);
    assert.strictEqual(a._channelThreads.general, 'next-thread');
    assert.deepStrictEqual(statuses, []);
  });

  it('takes the thread from the first thread.started only, also after the reply', { timeout: 10000 }, async () => {
    // The reply returns at turn.completed while the process is still up; the
    // next run moves the channel on, and a second thread.started from this
    // one must not point it back.
    const a = adapter();
    const head = jsonl([
      { type: 'thread.started', thread_id: 'this-thread' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
      { type: 'turn.completed', usage: { output_tokens: 1 } },
    ]);
    const tail = jsonl([{ type: 'thread.started', thread_id: 'this-thread' }]);
    const script = `process.stdout.write(${JSON.stringify(head)}); `
      + `setTimeout(() => { process.stdout.write(${JSON.stringify(tail)}); setTimeout(() => process.exit(0), 50); }, 200);`;
    const running = a._spawnCodex([process.execPath, '-e', script], process.env, 'general', 'hello');
    const proc = a._channelProcesses.general;
    const closed = new Promise((r) => proc.once('close', r));
    const result = await running;
    assert.strictEqual(result.responseText, 'done');
    assert.strictEqual(a._channelThreads.general, 'this-thread');
    a._channelThreads.general = 'next-thread';
    await closed;
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(a._channelThreads.general, 'next-thread');
  });
});
