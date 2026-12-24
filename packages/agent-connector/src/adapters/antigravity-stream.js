'use strict';

/**
 * Pure helpers for the Antigravity CLI (agy) adapter — argv construction,
 * stream-json event interpretation, and failure classification. No I/O and no
 * process state, so every branch is unit-testable (see
 * test/antigravity-stream.test.js).
 *
 * agy's headless protocol (`--output-format stream-json`) is NDJSON with an
 * `event` field per line: exactly one `init`, any number of `step_update`,
 * exactly one `result`. That differs from the old Gemini CLI stream (`type`
 * field, `message`/`tool_use` events), which is why this is a new module
 * rather than a tweak to the gemini adapter.
 */

const { redactSecrets, promptFitsArgv } = require('./utils');

/**
 * Longest prompt passed as `-p <prompt>`; past it the prompt goes over stdin
 * (agyStdinMessage). The limits are shared — see promptFitsArgv in utils.
 */
function agyPromptFitsArgv(prompt, platform = process.platform) {
  return promptFitsArgv(prompt, platform);
}

/**
 * The stdin line for a prompt sent with `--input-format stream-json` — the
 * only stdin input headless agy accepts (plain-text stdin is not read, and a
 * `-p` prompt is dropped in this mode). antigravity.google/docs/cli/headless
 */
function agyStdinMessage(prompt) {
  return `${JSON.stringify({ event: 'user', message: { content: String(prompt || '') } })}\n`;
}

/**
 * Build the argv tail (everything after the binary) for one headless run.
 * `viaStdin` leaves the prompt out: the caller writes agyStdinMessage(prompt).
 */
function buildAgyArgv({ prompt, model, conversationId, skipResume = false, viaStdin = false } = {}) {
  const args = [
    ...(viaStdin ? ['--input-format', 'stream-json'] : ['-p', prompt || '']),
    // Counterpart of gemini's `-y`: headless runs have no interactive
    // approval prompt, and a soft-denied tool call silently degrades the
    // answer. The daemon is the approval boundary here, same as every other
    // CLI adapter.
    '--dangerously-skip-permissions',
    '--output-format', 'stream-json',
  ];
  if (model) args.push('--model', model);
  if (conversationId && !skipResume) args.push('--conversation', conversationId);
  return args;
}

/** Parse one NDJSON line. Returns the event object, or null for non-events. */
function parseAgyEvent(line) {
  const trimmed = (line || '').trim();
  if (!trimmed) return null;
  let obj;
  try { obj = JSON.parse(trimmed); } catch { return null; }
  if (!obj || typeof obj !== 'object' || typeof obj.event !== 'string') return null;
  return obj;
}

/** One-line preview of a tool call's parameters for the status ticker. */
function toolPreview(parameters, mask = (text) => text) {
  if (!parameters || typeof parameters !== 'object') return '';
  // agy uses PascalCase parameter names (e.g. CommandLine); check both.
  const pick = (...names) => {
    for (const n of names) {
      const v = parameters[n];
      if (typeof v === 'string' && v) return v;
    }
    return null;
  };
  return (
    pick('CommandLine', 'command') ||
    pick('AbsolutePath', 'file_path', 'path') ||
    pick('Query', 'query', 'pattern') ||
    // Masked before the cut, which could leave part of a secret.
    mask(JSON.stringify(parameters)).slice(0, 150)
  );
}

// Tool step states that mean "still running". Any other state (DONE, ERROR,
// CANCELLED, or one this list does not know) counts as finished, so an unknown
// state falls back to the normal 5-minute idle limit rather than 30.
const TOOL_RUNNING_STATES = new Set(['ACTIVE', 'RUNNING', 'PENDING', 'IN_PROGRESS', 'QUEUED']);

/**
 * Reducer over one run's event stream. `consume(event)` returns display
 * actions for the adapter to translate into workspace calls:
 *
 *   {type:'conversation', id}          — persist for --conversation resume
 *   {type:'thinking', text}            — a finished agent_response block
 *   {type:'tool', name, preview}       — a tool step began
 *   {type:'result', status, response, error}
 *
 * `finalResponse()` afterwards yields the text to post: the result envelope's
 * `response` when present (authoritative), else the last completed
 * agent_response block — mirroring the gemini adapter's "text after the last
 * tool use" semantics for streams that die before their result event.
 */
class AgyRunState {
  /** @param {(text: string) => string} [opts.mask] hides secrets in tool previews */
  constructor({ mask } = {}) {
    this._mask = mask;
    this.conversationId = null;
    this.status = null;
    this.error = null;
    this._resultResponse = '';
    this._blocks = [];       // completed agent_response texts since last tool
    this._pending = '';      // text_delta accumulator for the ACTIVE block
    this._toolSteps = new Set(); // step_index values already announced
    this._activeTools = new Set(); // tool steps started and not yet finished
  }

  consume(event) {
    if (!event || typeof event !== 'object') return [];
    const actions = [];

    if (event.event === 'init') {
      if (event.conversation_id) {
        this.conversationId = event.conversation_id;
        actions.push({ type: 'conversation', id: event.conversation_id });
      }
      return actions;
    }

    if (event.event === 'step_update') {
      const step = event.step_update || {};
      if (step.step_type === 'agent_response') {
        if (typeof step.text_delta === 'string') this._pending += step.text_delta;
        if (step.state === 'DONE') {
          const text = this._pending.trim();
          this._pending = '';
          if (text) {
            this._blocks.push(text);
            actions.push({ type: 'thinking', text });
          }
        }
      } else if (step.step_type === 'tool') {
        // Announce each tool step once, on first sight — agy repeats the step
        // across ACTIVE/DONE updates.
        const key = step.step_index != null ? step.step_index : `t${this._toolSteps.size}`;
        // A tool can run for minutes with nothing on stdout; the adapter's
        // idle watchdog reads this to leave it alone meanwhile (#1294). A step
        // without an index gets one stable key here: the announce key above
        // changes on every update, so ACTIVE and DONE would never pair up.
        const activeKey = step.step_index != null ? step.step_index : '(unindexed)';
        if (TOOL_RUNNING_STATES.has(String(step.state || '').toUpperCase())) this._activeTools.add(activeKey);
        else this._activeTools.delete(activeKey);
        if (!this._toolSteps.has(key)) {
          this._toolSteps.add(key);
          const info = step.tool_info || {};
          const name = info.name || step.tool_name || 'tool';
          actions.push({ type: 'tool', name, preview: toolPreview(info.parameters, this._mask) });
          // A tool ran: any text before it was narration, not the answer.
          this._blocks = [];
        }
      }
      return actions;
    }

    if (event.event === 'result') {
      const result = event.result || {};
      if (result.conversation_id && !this.conversationId) {
        this.conversationId = result.conversation_id;
        actions.push({ type: 'conversation', id: result.conversation_id });
      }
      this.status = result.status || null;
      this.error = result.error || null;
      this._activeTools.clear();
      if (typeof result.response === 'string') this._resultResponse = result.response;
      actions.push({
        type: 'result',
        status: this.status,
        response: this._resultResponse,
        error: this.error,
      });
      return actions;
    }

    return actions;
  }

  /** True while a tool step has started and not reported that it finished. */
  toolRunning() {
    return this._activeTools.size > 0;
  }

  /**
   * True once the run did anything a retry would repeat: ran a tool, or wrote
   * text. A resumed conversation the CLI no longer knows fails before either.
   */
  producedOutput() {
    return this._toolSteps.size > 0 || this.sawText() || !!this._pending.trim();
  }

  /** True once the stream produced any user-visible text. */
  sawText() {
    return this._blocks.length > 0 || !!this._resultResponse.trim();
  }

  finalResponse() {
    const fromResult = this._resultResponse.trim();
    if (fromResult) return fromResult;
    // Stream died before its result event — fall back to the accumulated
    // agent_response text (plus any half-flushed delta).
    return [...this._blocks, this._pending.trim()].filter(Boolean).join('\n\n').trim();
  }
}

// Auth phrasings agy and the Gemini API behind it actually produce. The
// underscored API status codes are spelled out rather than matched as plain
// English ("permission denied" alone is just as likely to be a file a tool
// couldn't read), and an expired/missing token counts as auth because the fix
// is the same sign-in either way.
const AUTH_RE =
  /authentication (required|failed)|not authenticated|unauthenticated|sign[ -]?in|log[ -]?in required|no valid credentials|credentials? (not found|missing|expired|invalid)|(access|auth|refresh|id) token (expired|invalid|missing)|permission_denied|GEMINI_API_KEY/i;
// agy 1.2.2, verbatim, on an account Antigravity will not serve:
//   Eligibility check failed: Your current account is not eligible for
//   Antigravity, because it is not currently available in your location.
// It is checked BEFORE the auth patterns because it is the one failure a
// sign-in cannot fix — the account is signed in, which is exactly why telling
// the user to sign in again is the wrong answer.
// "Eligibility check failed" is also how agy reports a check that never got an
// answer: `Eligibility check failed: Post "https://daily-cloudcode-pa.
// googleapis.com/v1internal:loadCodeAssist": EOF` is a dropped connection, not
// a refusal (#1294). So the bare phrase counts only without a transport error;
// the denial wording counts either way.
const ELIGIBILITY_RE = /eligibility check failed/i;
const ELIGIBILITY_DENIAL_RE =
  /not eligible for antigravity|not (currently )?available in your (location|country|region)/i;
const API_LOCATION_RE = /user location is not supported/i;
// A request agy itself could not complete, in the shape Go's net/http prints
// it: `Post "<url>": EOF`, `read tcp …: connection reset by peer`, `dial tcp:
// lookup …: no such host`, `net/http: TLS handshake timeout`. Anchored to that
// shape so a tool's own output ("SyntaxError: unexpected EOF", a local dev
// server's "connection refused") is not read as agy losing Google. Usually a
// proxy, VPN or flaky network, and gone on the next try.
const NETWORK_RE =
  /(Get|Post|Put) "https?:\/\/[^"]+": (unexpected )?EOF\b|\b(dial|read|write) tcp\b|connection reset by peer|no such host|TLS handshake timeout|network is unreachable/i;
// agy 1.5.21 exits 3 when its root agent goes idle with background tasks
// still running: "root agent idle; waiting for N background task(s) to
// finish". Tools have run by then; that is never a stale conversation.
const BACKGROUND_WAIT_RE = /waiting for \d+ background task/i;
// agy on a Google account that has used its allowance: "Individual quota
// reached. Please upgrade your subscription to increase your limits. Resets in
// 167h31m29s." It fell through to the unclassified message, which sent the
// user to check a sign-in that works (daily errors dashboard, 2026-11-25).
// Only agy's allowance wording: the Gemini API's 429 ("RESOURCE_EXHAUSTED: You
// exceeded your current quota, please retry in 30s") is a per-minute throttle.
const QUOTA_RE = /individual quota reached|\bquota reached\b/i;
const PROVIDER_RE = /modelProvider|model provider/i;
const MODEL_RE = /unknown model|invalid model/i;
// agy with no model it can run on: "failed to construct executor: plan model
// not specified; you must specify a valid model" (exit 3). It fell through to
// the unclassified message, which sent the user to check a sign-in that works
// (daily errors dashboard, 2026-12-01, Windows, agy on its default model).
const MODEL_UNSET_RE = /plan model not specified|must specify a valid model/i;
const TIMEOUT_RE = /print-timeout|timed? ?out/i;

/**
 * Turn a failed run (non-zero exit, or a result event with status ERROR) into
 * a { kind, message } the adapter can post verbatim. This is the fix for the
 * "No response generated. Please try again." dead end: the real reason was in
 * stderr all along, so surface it.
 */
function classifyAgyFailure({ code, stderr, error, secrets = [], idleKilled = false, idleSeconds = null } = {}) {
  // The adapter's own idle watchdog stopped it. agy then exits with
  // "error: interrupted", which says nothing about why.
  if (idleKilled) {
    const waited = Number(idleSeconds) > 0 ? ` after ${Number(idleSeconds)}s with no output` : '';
    return {
      kind: 'timeout',
      message: `Antigravity CLI was stopped${waited}. The task was not replayed; send it again to retry.`,
    };
  }
  // The docs describe `result.error` as {type, message}; agy 1.1.17 actually
  // emits a plain string ("authentication failed or timed out"). Take both.
  const err = error && typeof error === 'object' ? error : {};
  const errText =
    typeof error === 'string' ? error : [err.type, err.message].filter(Boolean).join(' ');
  const text = [errText, stderr].filter(Boolean).join('\n');

  // The Gemini API's own refusal, by where the request comes from: "User
  // location is not supported for the API use" (400 FAILED_PRECONDITION). It
  // answers a GEMINI_API_KEY the same way, so a key is not the way out.
  if (API_LOCATION_RE.test(text)) {
    return {
      kind: 'eligibility',
      message:
        'Google does not serve its Gemini API in the location this device ' +
        'connects from, so Antigravity CLI cannot run here. Neither signing in ' +
        'again nor a GEMINI_API_KEY changes that. If this device uses a proxy or ' +
        'VPN, check that it is on for OpenAgents and exits in a supported region.',
    };
  }
  if (ELIGIBILITY_DENIAL_RE.test(text) || (ELIGIBILITY_RE.test(text) && !NETWORK_RE.test(text))) {
    return {
      kind: 'eligibility',
      message:
        'Antigravity CLI refused the run because this Google account is not ' +
        'eligible for Antigravity — agy reports it is not available in your ' +
        'location. Signing in again will not change that. The other path this ' +
        'agent supports is GEMINI_API_KEY, which runs it against the Gemini API ' +
        'instead.',
    };
  }
  if (QUOTA_RE.test(text)) {
    // Its own words carry when the quota resets, which is the useful part,
    // and that can be in stderr when the result event's error is the headline.
    const said = redactSecrets(ownWords(errText, stderr), secrets);
    return {
      kind: 'quota',
      message:
        'Antigravity CLI refused the run because this Google account has used ' +
        'up its quota. Wait for it to reset, or set GEMINI_API_KEY for this ' +
        'agent to run it against the Gemini API instead.' +
        (said ? `\n\n${said}` : ''),
    };
  }
  if (AUTH_RE.test(text)) {
    return {
      kind: 'auth',
      message:
        'Antigravity CLI needs authentication. Run `agy` once in a terminal to ' +
        'sign in with Google, or set GEMINI_API_KEY for this agent (the ' +
        'connector configures the provider automatically).',
    };
  }
  if (PROVIDER_RE.test(text)) {
    return {
      kind: 'config',
      message:
        'Antigravity CLI is configured for API-key auth but no key is set. ' +
        'Set GEMINI_API_KEY for this agent, or remove "modelProvider" from ' +
        '~/.gemini/antigravity-cli/settings.json to use Google sign-in.',
    };
  }
  if (MODEL_UNSET_RE.test(text)) {
    // The result event's error can be a bare headline ("Agent execution
    // terminated due to error.") with agy's words in stderr: quote both.
    const said = redactSecrets(ownWords(errText, stderr), secrets);
    return {
      kind: 'model',
      message:
        'Antigravity CLI could not pick a model for this run. Choose a model ' +
        'for this agent (ANTIGRAVITY_MODEL; `agy models` lists the ones this ' +
        'account can use), or run `agy` once in a terminal and select a ' +
        'default model there.' +
        (said ? `\n\n${said}` : ''),
    };
  }
  if (MODEL_RE.test(text)) {
    return {
      kind: 'model',
      message:
        'Antigravity CLI rejected the configured model. Check ANTIGRAVITY_MODEL ' +
        '(list valid slugs with `agy models`).',
    };
  }
  if (NETWORK_RE.test(text)) {
    const said = redactSecrets(ownWords(errText, stderr), secrets);
    return {
      kind: 'network',
      message:
        'Antigravity CLI lost its connection to Google\'s service before the run ' +
        'finished. This is usually a temporary network, proxy or VPN problem — ' +
        'send the message again. If it keeps happening, check the proxy settings ' +
        'on this device.' +
        (said ? `\n\n${said}` : ''),
    };
  }
  if (TIMEOUT_RE.test(text)) {
    return { kind: 'timeout', message: 'Antigravity CLI timed out before producing a response.' };
  }
  // Quoted into the channel, so stripped of secrets first: the agent's own
  // (`secrets`, by value) and anything shaped like one.
  const detail = redactSecrets(errText || stderrTail(stderr), secrets);
  if (!detail) {
    return {
      kind: 'unknown',
      message: `Antigravity CLI exited with code ${code ?? '?'} without a response.`,
    };
  }
  // Unclassified, so the CLI's own words lead — but they are often a bare
  // "Agent execution terminated due to error.", which tells the user nothing
  // they can act on. Name the first thing worth checking without claiming to
  // know it is the cause; agy says nothing more specific when it has no usable
  // credentials, and that is far and away the most common way a run reaches
  // here.
  return {
    kind: 'unknown',
    message:
      `Antigravity CLI failed (exit ${code ?? '?'}):\n${detail}\n\n` +
      'If that does not say why, check the sign-in first — run `agy` once in a ' +
      'terminal to sign in with Google, or set GEMINI_API_KEY for this agent.',
  };
}

// Stderr lines that say something failed, and ones that look it but are not
// why a finished run wrote nothing (Node's warnings, retries it recovered from).
const QUIET_FAILURE_RE = /\berror\b|\bfail(?:ed|ure)?\b|denied|unable to|cannot|refused|invalid|not supported|unauthori[sz]ed|quota reached/i;
const QUIET_NOISE_RE = /^\(node:\d+\)|\b\w*Warning\b|\bretrying\b|\battempt \d+ failed\b/i;

/**
 * What to post for a run agy called a success that wrote no reply, or null
 * when stderr gives no reason. One user's agent answered five messages in a
 * row with a bare "No response generated" (daily errors dashboard,
 * 2026-12-20), and what agy said was not even in the daemon log.
 */
function quietAgyMessage({ stderr, secrets = [] } = {}) {
  const said = String(stderr || '').split('\n')
    .filter((l) => QUIET_FAILURE_RE.test(l) && !QUIET_NOISE_RE.test(l)).join('\n');
  if (!said) return null;
  const { kind, message } = classifyAgyFailure({ code: 0, stderr: said, secrets });
  // The run itself succeeded, so a line about the network, a sign-in or a
  // model can be a tool's, or a request agy recovered from: quoted, not acted
  // on. Only a refusal by the account or the location explains the silence.
  if (kind === 'quota' || kind === 'eligibility') return message;
  const detail = redactSecrets(stderrTail(said), secrets);
  return detail ? `Antigravity CLI finished without a reply.\n\nDetails: ${detail}` : null;
}

/**
 * Whether a failed first attempt should drop the stored conversation and run
 * once more without it. That retry exists for a conversation id the CLI no
 * longer knows, which fails before anything happens; it used to fire on ANY
 * failure, so a dropped connection, an exit 3 or the idle watchdog threw the
 * thread's history away and replayed a prompt whose tools had already run
 * (#1294).
 */
function agyShouldRetryStaleConversation({
  failed, attempt, resumed, producedOutput, idleKilled, code, stderr, error,
} = {}) {
  if (!failed || attempt !== 0 || !resumed || producedOutput || idleKilled) return false;
  const err = error && typeof error === 'object' ? error : {};
  const errText = typeof error === 'string' ? error : [err.type, err.message].filter(Boolean).join(' ');
  const text = [errText, stderr].filter(Boolean).join('\n');
  if (BACKGROUND_WAIT_RE.test(text)) return false;
  // A failure we can name (network, quota, sign-in, model) is not about the
  // conversation, and a fresh one would fail the same way.
  return classifyAgyFailure({ code, stderr, error }).kind === 'unknown';
}

// Failures that are the account's or the setup's, whatever conversation is
// resumed: a fresh one fails the same way, so they say nothing about this one.
const NOT_THE_CONVERSATION = new Set(['auth', 'config', 'quota', 'eligibility', 'model']);
/** This many such failures in a row and the stored conversation is dropped. */
const AGY_DEAD_RESUME_LIMIT = 2;

/**
 * Whether a failed run counts towards giving up on the stored conversation.
 * The retry above is the only other place that drops one, and it leaves alone
 * every failure it can name: a dead conversation whose error reads as a
 * timeout ("conversation … not found: request timed out") or a dropped
 * connection ("failed to load conversation: unexpected EOF"), or whose resume
 * just hangs until the idle watchdog, was resumed again on every later
 * message. Counted: a resumed run that failed before any tool step or text.
 * Not counted: a run the user stopped, the exit-3 wait on background tasks, a
 * failure after output began, and failures of the account or the setup.
 */
function agyCountsAsDeadResume({
  failed, resumed, producedOutput, stopped, idleKilled, code, stderr, error,
} = {}) {
  if (!failed || !resumed || producedOutput || stopped) return false;
  if (idleKilled) return true;
  const err = error && typeof error === 'object' ? error : {};
  const errText = typeof error === 'string' ? error : [err.type, err.message].filter(Boolean).join(' ');
  if (BACKGROUND_WAIT_RE.test([errText, stderr].filter(Boolean).join('\n'))) return false;
  return !NOT_THE_CONVERSATION.has(classifyAgyFailure({ code, stderr, error }).kind);
}

/**
 * The tail of a CLI's stderr, as a short quotable block.
 *
 * The last line alone used to be it, which threw away the informative half of
 * every multi-line failure: agy prints its detail above a generic closing line,
 * so what survived was exactly the part that says nothing. Colour codes are
 * stripped — agy writes them even into a pipe, and they arrive as mojibake in a
 * chat message.
 */
/** The result error and the end of stderr, each once. */
function ownWords(errText, stderr) {
  const tailText = stderrTail(stderr);
  if (!errText || tailText.includes(errText)) return tailText;
  if (!tailText || errText.includes(tailText)) return errText;
  return `${errText}\n${tailText}`;
}

function stderrTail(stderr, { lines = 3, limit = 600 } = {}) {
  // eslint-disable-next-line no-control-regex
  const plain = String(stderr || '').replace(/\u001B\[[0-9;?]*[ -\/]*[@-~]/g, '');
  const kept = plain
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(-lines)
    .join('\n')
    .trim();
  return kept.length > limit ? kept.slice(-limit) : kept;
}

/**
 * Filesystem candidates for the agy binary, beyond a PATH lookup. The install
 * script targets ~/.local/bin on macOS/Linux and %LOCALAPPDATA%\agy\bin on
 * Windows. Pure: the adapter applies fs.existsSync.
 */
function agyBinaryCandidates({ home, isWindows, localAppData } = {}) {
  if (isWindows) {
    const base = localAppData || '';
    return base ? [`${base}\\agy\\bin\\agy.exe`] : [];
  }
  return [
    `${home}/.local/bin/agy`,
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
}

module.exports = {
  agyPromptFitsArgv,
  agyStdinMessage,
  buildAgyArgv,
  parseAgyEvent,
  toolPreview,
  AgyRunState,
  classifyAgyFailure,
  quietAgyMessage,
  agyShouldRetryStaleConversation,
  agyCountsAsDeadResume,
  AGY_DEAD_RESUME_LIMIT,
  agyBinaryCandidates,
};
