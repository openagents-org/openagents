'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  agyPromptFitsArgv,
  agyStdinMessage,
  buildAgyArgv,
  parseAgyEvent,
  toolPreview,
  AgyRunState,
  classifyAgyFailure,
  agyShouldRetryStaleConversation,
  agyBinaryCandidates,
} = require('../src/adapters/antigravity-stream');

// Helper: run a sequence of NDJSON lines through a fresh run state.
function consumeLines(lines) {
  const run = new AgyRunState();
  const actions = [];
  for (const line of lines) {
    const event = parseAgyEvent(line);
    if (event) actions.push(...run.consume(event));
  }
  return { run, actions };
}

describe('buildAgyArgv', () => {
  it('builds the base headless argv', () => {
    assert.deepEqual(buildAgyArgv({ prompt: 'hi' }), [
      '-p', 'hi',
      '--dangerously-skip-permissions',
      '--output-format', 'stream-json',
    ]);
  });

  it('appends model and conversation resume', () => {
    const args = buildAgyArgv({ prompt: 'hi', model: 'g3-pro', conversationId: 'c-1' });
    assert.ok(args.includes('--model') && args.includes('g3-pro'));
    assert.ok(args.includes('--conversation') && args.includes('c-1'));
  });

  it('drops the conversation when skipResume is set', () => {
    const args = buildAgyArgv({ prompt: 'hi', conversationId: 'c-1', skipResume: true });
    assert.ok(!args.includes('--conversation'));
  });
  it('leaves the prompt out of argv when it goes over stdin', () => {
    const args = buildAgyArgv({ prompt: 'x'.repeat(50000), conversationId: 'c-1', viaStdin: true });
    assert.deepEqual(args.slice(0, 2), ['--input-format', 'stream-json']);
    assert.ok(!args.includes('-p'));
    assert.ok(args.includes('--output-format') && args.includes('--conversation'));
    assert.ok(args.every((a) => a.length < 100));
  });
});

describe('long prompts', () => {
  // A one-word message failed with "spawn ENAMETOOLONG" on Windows: the
  // system prompt plus a large pinned glossary passed the 32,767-character
  // command-line limit.
  it('keeps a Windows command line under its limit', () => {
    assert.equal(agyPromptFitsArgv('x'.repeat(5000), 'win32'), true);
    assert.equal(agyPromptFitsArgv('x'.repeat(30000), 'win32'), false);
    assert.equal(agyPromptFitsArgv('x'.repeat(30000), 'darwin'), true);
    assert.equal(agyPromptFitsArgv('x'.repeat(200000), 'linux'), false);
  });

  it('writes the prompt as one stream-json user event line', () => {
    const line = agyStdinMessage('第一行\n"quoted"');
    assert.ok(line.endsWith('\n'));
    assert.equal(line.trim().split('\n').length, 1);
    assert.deepEqual(JSON.parse(line), { event: 'user', message: { content: '第一行\n"quoted"' } });
  });
});

describe('parseAgyEvent', () => {
  it('parses event lines and rejects everything else', () => {
    assert.equal(parseAgyEvent(''), null);
    assert.equal(parseAgyEvent('not json'), null);
    assert.equal(parseAgyEvent('{"no_event":1}'), null);
    assert.equal(parseAgyEvent('{"event":"init","conversation_id":"c"}').event, 'init');
  });
});

describe('toolPreview', () => {
  it('prefers command, then path, then query, then JSON', () => {
    assert.equal(toolPreview({ CommandLine: 'echo hi' }), 'echo hi');
    assert.equal(toolPreview({ AbsolutePath: '/tmp/x' }), '/tmp/x');
    assert.equal(toolPreview({ Query: 'find me' }), 'find me');
    assert.equal(toolPreview({ foo: 1 }), '{"foo":1}');
    assert.equal(toolPreview(null), '');
  });
});

describe('AgyRunState', () => {
  it('captures the conversation id from init', () => {
    const { run, actions } = consumeLines([
      '{"event":"init","conversation_id":"c-9","init":{"cwd":"/w","tools":[],"permission_mode":"always-proceed"}}',
    ]);
    assert.equal(run.conversationId, 'c-9');
    assert.deepEqual(actions[0], { type: 'conversation', id: 'c-9' });
  });

  it('accumulates text_delta fragments and flushes on DONE as one thinking action', () => {
    const { run, actions } = consumeLines([
      '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hel"}}',
      '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"lo!"}}',
      '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response"}}',
    ]);
    assert.deepEqual(actions, [{ type: 'thinking', text: 'Hello!' }]);
    assert.equal(run.finalResponse(), 'Hello!');
  });

  it('announces each tool step exactly once, with a parameter preview', () => {
    const toolLine = '{"event":"step_update","step_update":{"step_index":2,"state":"%S","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la"}}}}';
    const { actions } = consumeLines([
      toolLine.replace('%S', 'ACTIVE'),
      toolLine.replace('%S', 'DONE'),
    ]);
    assert.deepEqual(actions, [{ type: 'tool', name: 'run_command', preview: 'ls -la' }]);
  });

  it('prefers the result envelope response over accumulated deltas', () => {
    const { run } = consumeLines([
      '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"draft text"}}',
      '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"final answer"}}',
    ]);
    assert.equal(run.status, 'SUCCESS');
    assert.equal(run.finalResponse(), 'final answer');
  });

  it('resets narration blocks after a tool step, like the gemini adapter', () => {
    const { run } = consumeLines([
      '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Let me check."}}',
      '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_info":{"name":"run_command","parameters":{"CommandLine":"date"}}}}',
      '{"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"It is Tuesday."}}',
    ]);
    // Stream died before its result event → last block only.
    assert.equal(run.finalResponse(), 'It is Tuesday.');
  });

  it('falls back to a half-flushed delta when the stream dies mid-block', () => {
    const { run } = consumeLines([
      '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"partial ans"}}',
    ]);
    assert.equal(run.finalResponse(), 'partial ans');
    assert.equal(run.sawText(), false); // nothing was ever flushed/posted
  });

  it('records the error object from a failed result', () => {
    const { run } = consumeLines([
      '{"event":"result","result":{"status":"ERROR","response":"","error":{"type":"auth","message":"authentication required"}}}',
    ]);
    assert.equal(run.status, 'ERROR');
    assert.equal(run.error.message, 'authentication required');
  });
});

describe('classifyAgyFailure', () => {
  it('classifies authentication failures with actionable guidance', () => {
    const { kind, message } = classifyAgyFailure({ code: 1, stderr: 'Error: authentication required — run agy to sign in' });
    assert.equal(kind, 'auth');
    assert.match(message, /GEMINI_API_KEY/);
    assert.match(message, /`agy`/);
  });

  it('classifies the provider-set-but-no-key startup refusal', () => {
    const { kind, message } = classifyAgyFailure({ code: 1, stderr: 'cannot start: modelProvider is set to gemini but GEMINI_API_KEY is unset' });
    // The auth pattern also matches GEMINI_API_KEY, so auth wins — either way
    // the user is pointed at the key. Accept both kinds but require guidance.
    assert.ok(kind === 'auth' || kind === 'config');
    assert.match(message, /GEMINI_API_KEY/);
  });

  it('reads a used-up quota as quota, with when it resets', () => {
    // agy, verbatim (daily errors dashboard, 2026-11-25).
    const { kind, message } = classifyAgyFailure({
      code: 3,
      stderr: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 167h31m29s.',
    });
    assert.equal(kind, 'quota');
    assert.match(message, /used up its quota/);
    assert.match(message, /Resets in 167h31m29s/);
    assert.doesNotMatch(message, /check the sign-in/);
  });

  it('quotes the reset time from stderr when the result error is only the headline', () => {
    const { kind, message } = classifyAgyFailure({
      code: 3, error: 'Individual quota reached.', stderr: 'Resets in 12h3m.',
    });
    assert.equal(kind, 'quota');
    assert.match(message, /Individual quota reached\.\nResets in 12h3m\./);
  });

  it('leaves the Gemini API per-minute throttle out of the quota message', () => {
    const { kind } = classifyAgyFailure({
      code: 1, stderr: 'RESOURCE_EXHAUSTED: You exceeded your current quota, please retry in 30s',
    });
    assert.notEqual(kind, 'quota');
  });

  it('classifies unknown-model failures', () => {
    const { kind } = classifyAgyFailure({ code: 1, stderr: 'ERROR: unknown model "g9-ultra"' });
    assert.equal(kind, 'model');
  });

  it('says to choose a model when agy has none to run on', () => {
    const { kind, message } = classifyAgyFailure({
      code: 3,
      stderr: 'failed to construct executor: plan model not specified; you must specify a valid model',
    });
    assert.equal(kind, 'model');
    assert.match(message, /ANTIGRAVITY_MODEL/);
    assert.match(message, /plan model not specified/);
    assert.doesNotMatch(message, /check the sign-in/);
  });

  it('quotes agy\'s stderr when the result error is only a headline', () => {
    const { kind, message } = classifyAgyFailure({
      code: 3,
      error: 'Agent execution terminated due to error.',
      stderr: 'failed to construct executor: plan model not specified; you must specify a valid model',
    });
    assert.equal(kind, 'model');
    assert.match(message, /terminated due to error/);
    assert.match(message, /plan model not specified/);
  });

  it('does not take another "model not specified" log line for this failure', () => {
    const { kind } = classifyAgyFailure({
      code: 1, stderr: 'subagent model not specified, using default\nprint-timeout exceeded',
    });
    assert.equal(kind, 'timeout');
  });

  it('classifies the real agy 1.1.17 string-error payload with empty stderr', () => {
    // Captured verbatim from agy 1.1.17: result.error is a STRING, not the
    // {type, message} object the docs describe.
    const { kind, message } = classifyAgyFailure({
      code: 1,
      stderr: '',
      error: 'authentication failed or timed out',
    });
    assert.equal(kind, 'auth');
    assert.match(message, /GEMINI_API_KEY/);
  });

  it('uses the result error object when stderr is empty', () => {
    const { kind } = classifyAgyFailure({ code: 1, error: { type: 'timeout', message: 'print-timeout exceeded' } });
    assert.equal(kind, 'timeout');
  });

  it('falls back to exit code with the last stderr line', () => {
    const { kind, message } = classifyAgyFailure({ code: 7, stderr: 'boom\nsomething odd happened' });
    assert.equal(kind, 'unknown');
    assert.match(message, /exit 7/);
    assert.match(message, /something odd happened/);
  });

  it('names the eligibility refusal instead of asking for another sign-in', () => {
    // agy 1.2.2, verbatim from a Windows run. The account IS signed in — the
    // service just will not serve it — so the auth guidance would be a
    // wild-goose chase.
    const { kind, message } = classifyAgyFailure({
      code: 1,
      stderr:
        'Eligibility check failed: Your current account is not eligible for ' +
        'Antigravity, because it is not currently available in your location.',
    });
    assert.equal(kind, 'eligibility');
    assert.match(message, /not available in your location/);
    assert.match(message, /GEMINI_API_KEY/);
    assert.ok(!/Run `agy` once in a terminal/.test(message));
  });

  it('does not blame the location for an unrelated "not eligible"', () => {
    const { kind } = classifyAgyFailure({
      code: 1,
      stderr: 'tool call skipped: file is not eligible for indexing',
    });
    assert.notEqual(kind, 'eligibility');
  });

  it('reads the auth phrasings the Gemini API puts in front of agy', () => {
    for (const text of [
      'request failed: UNAUTHENTICATED',
      'rpc error: code = PERMISSION_DENIED desc = quota project not set',
      'access token expired, please re-run',
      'credentials not found',
    ]) {
      assert.equal(classifyAgyFailure({ code: 1, stderr: text }).kind, 'auth', text);
    }
  });

  it('does not read a file permission error as a sign-in problem', () => {
    const { kind } = classifyAgyFailure({
      code: 1,
      stderr: "open /etc/shadow: permission denied",
    });
    assert.equal(kind, 'unknown');
  });

  it('keeps the informative line of a multi-line failure, not just the closing one', () => {
    // The shape reported from Windows: the line that says something sits ABOVE
    // agy's generic last line, and quoting only the last one told the user
    // nothing at all.
    const { kind, message } = classifyAgyFailure({
      code: 1,
      stderr:
        'reading settings from C:\\Users\\a\\.gemini\\antigravity-cli\\settings.json\n' +
        'model gemini-3-pro is not available on this account\n' +
        'Agent execution terminated due to error.',
    });
    assert.equal(kind, 'unknown');
    assert.match(message, /not available on this account/);
    assert.match(message, /Agent execution terminated due to error/);
  });

  it('points an unexplained failure at the sign-in without claiming it is the cause', () => {
    const { kind, message } = classifyAgyFailure({
      code: 1,
      stderr: 'Agent execution terminated due to error.',
    });
    assert.equal(kind, 'unknown');
    // The CLI's own words still lead.
    assert.match(message, /Agent execution terminated due to error/);
    // …followed by the first thing worth checking.
    assert.match(message, /`agy`/);
    assert.match(message, /GEMINI_API_KEY/);
  });

  it('strips secrets out of the stderr it quotes', () => {
    const { kind, message } = classifyAgyFailure({
      code: 1,
      stderr:
        'request to https://bob:hunter2pass@proxy.example failed\n'
        + 'sent Authorization: Bearer abcDEF1234567890xyz with kz-91Ab_x7.Qm4\n'
        + 'Agent execution terminated due to error.',
      secrets: ['kz-91Ab_x7.Qm4'],
    });
    assert.equal(kind, 'unknown');
    for (const secret of ['hunter2pass', 'abcDEF1234567890xyz', 'kz-91Ab_x7.Qm4']) {
      assert.ok(!message.includes(secret), message);
    }
    assert.match(message, /Agent execution terminated due to error/);
  });

  it('strips colour codes agy writes into the pipe', () => {
    const { message } = classifyAgyFailure({
      code: 1,
      stderr: '\u001B[31mfatal\u001B[0m: something odd happened\n',
    });
    assert.match(message, /fatal: something odd happened/);
    assert.ok(!message.includes('\u001B'));
  });
});

describe('#1294 — tool steps, network drops and the stale-conversation retry', () => {
  const tool = (index, state) => ({
    event: 'step_update',
    step_update: { step_type: 'tool', step_index: index, state, tool_info: { name: 'run_command', parameters: {} } },
  });

  it('tracks a tool step from ACTIVE until it finishes', () => {
    const run = new AgyRunState();
    assert.equal(run.toolRunning(), false);
    run.consume(tool(1, 'ACTIVE'));
    assert.equal(run.toolRunning(), true);
    run.consume(tool(1, 'ACTIVE'));
    assert.equal(run.toolRunning(), true);
    run.consume(tool(1, 'DONE'));
    assert.equal(run.toolRunning(), false);
    run.consume(tool(2, 'ACTIVE'));
    run.consume({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } });
    assert.equal(run.toolRunning(), false);
  });

  it('counts a tool or any text as output a retry would repeat', () => {
    const empty = new AgyRunState();
    empty.consume({ event: 'init', conversation_id: 'c1' });
    assert.equal(empty.producedOutput(), false);
    const withTool = new AgyRunState();
    withTool.consume(tool(1, 'ACTIVE'));
    assert.equal(withTool.producedOutput(), true);
    const withText = new AgyRunState();
    withText.consume({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'hal' } });
    assert.equal(withText.producedOutput(), true);
  });

  it('reads a dropped loadCodeAssist connection as network, not a location refusal', () => {
    const { kind, message } = classifyAgyFailure({
      code: 1,
      stderr: 'error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    });
    assert.equal(kind, 'network');
    assert.ok(!/not available in your location/.test(message));
    assert.match(message, /loadCodeAssist/);
  });

  it('reads other transport failures as network', () => {
    for (const text of [
      'read tcp 10.0.0.2:51234->142.250.1.1:443: read: connection reset by peer',
      'dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host',
      'net/http: TLS handshake timeout',
    ]) {
      assert.equal(classifyAgyFailure({ code: 1, stderr: text }).kind, 'network', text);
    }
  });

  it('names an idle-watchdog stop instead of quoting "error: interrupted"', () => {
    const { kind, message } = classifyAgyFailure({ code: 1, stderr: 'error: interrupted', idleKilled: true, idleSeconds: 300 });
    assert.equal(kind, 'timeout');
    assert.match(message, /300s with no output/);
    assert.ok(!/sign in/i.test(message));
  });

  it('pairs ACTIVE and DONE for a tool step that has no index', () => {
    const run = new AgyRunState();
    const step = (state) => ({ event: 'step_update', step_update: { step_type: 'tool', state, tool_info: { name: 'x' } } });
    run.consume(step('ACTIVE'));
    assert.equal(run.toolRunning(), true);
    run.consume(step('DONE'));
    assert.equal(run.toolRunning(), false);
  });

  it('counts a state it does not know as finished', () => {
    const run = new AgyRunState();
    run.consume(tool(1, 'ACTIVE'));
    run.consume(tool(1, 'COMPLETED'));
    assert.equal(run.toolRunning(), false);
  });

  it('keeps a bare eligibility refusal as eligibility', () => {
    const { kind } = classifyAgyFailure({ code: 1, stderr: 'Eligibility check failed: Your account tier is not supported.' });
    assert.equal(kind, 'eligibility');
  });

  it('does not read a tool\'s own EOF or refused connection as agy losing Google', () => {
    for (const text of [
      'SyntaxError: unexpected EOF while parsing',
      'curl: (7) Failed to connect to localhost port 3000: Connection refused',
    ]) {
      assert.notEqual(classifyAgyFailure({ code: 1, stderr: text }).kind, 'network', text);
    }
  });

  const base = { failed: true, attempt: 0, resumed: true, producedOutput: false, idleKilled: false, code: 1 };

  it('retries a resumed run that failed before anything happened', () => {
    assert.equal(agyShouldRetryStaleConversation({ ...base, stderr: 'Requested entity was not found.' }), true);
    assert.equal(agyShouldRetryStaleConversation({ ...base, stderr: 'boom' }), true);
  });

  it('never retries after tools or text, an idle kill, or exit 3 waiting on background tasks', () => {
    assert.equal(agyShouldRetryStaleConversation({ ...base, producedOutput: true }), false);
    assert.equal(agyShouldRetryStaleConversation({ ...base, idleKilled: true }), false);
    assert.equal(agyShouldRetryStaleConversation({
      ...base, code: 3, stderr: 'root agent idle; waiting for 2 background task(s) to finish',
    }), false);
  });

  it('does not throw the conversation away over a failure it can name', () => {
    assert.equal(agyShouldRetryStaleConversation({ ...base, stderr: 'Post "https://x/v1internal:streamGenerateContent": EOF' }), false);
    assert.equal(agyShouldRetryStaleConversation({ ...base, stderr: 'Individual quota reached. Resets in 3h.' }), false);
    assert.equal(agyShouldRetryStaleConversation({ ...base, stderr: 'request failed: UNAUTHENTICATED' }), false);
  });

  it('only a resumed first attempt is retried', () => {
    assert.equal(agyShouldRetryStaleConversation({ ...base, resumed: false }), false);
    assert.equal(agyShouldRetryStaleConversation({ ...base, attempt: 1 }), false);
    assert.equal(agyShouldRetryStaleConversation({ ...base, failed: false }), false);
  });
});

describe('agyBinaryCandidates', () => {
  it('lists unix install locations', () => {
    const c = agyBinaryCandidates({ home: '/home/u', isWindows: false });
    assert.ok(c.includes('/home/u/.local/bin/agy'));
    assert.ok(c.includes('/opt/homebrew/bin/agy'));
  });

  it('lists the windows install dir only when LOCALAPPDATA is known', () => {
    assert.deepEqual(
      agyBinaryCandidates({ isWindows: true, localAppData: 'C:\\Users\\u\\AppData\\Local' }),
      ['C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe'],
    );
    assert.deepEqual(agyBinaryCandidates({ isWindows: true }), []);
  });
});

describe('Antigravity: location refusals and quiet runs (2026-12-20/21)', () => {
  const { quietAgyMessage } = require('../src/adapters/antigravity-stream');

  it('does not offer an API key for a location the Gemini API itself refuses', () => {
    const { kind, message } = classifyAgyFailure({
      code: 3, error: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
    });
    assert.equal(kind, 'eligibility');
    assert.match(message, /proxy or VPN/);
    assert.doesNotMatch(message, /account is not/);
  });

  it('a run that ended without a reply says why when stderr does', () => {
    assert.match(quietAgyMessage({ stderr: 'error: tool registry failed to load\n' }), /without a reply.*tool registry failed/s);
    assert.match(quietAgyMessage({ stderr: 'error: Individual quota reached. Resets in 3h.' }), /used up its quota/);
    assert.equal(quietAgyMessage({ stderr: 'starting up\n(node:1) Warning: something failed\nattempt 1 failed, retrying' }), null);
    assert.equal(quietAgyMessage({ stderr: '' }), null);
    // A finished run: quoted, never "send it again" or "sign in".
    for (const line of ['error: Post "https://x.googleapis.com/v1": EOF', 'tool failed: PERMISSION_DENIED']) {
      assert.match(quietAgyMessage({ stderr: line }), /^Antigravity CLI finished without a reply\.\n\nDetails: /);
    }
  });
});
