'use strict';

/**
 * The models a Cursor account can use, as its own CLI lists them
 * (`cursor-agent --list-models`) — the same source the launcher's model
 * picker uses (packages/launcher/src/main/agents/model-catalog.ts).
 *
 * A Cursor API key is for Cursor's service, not a model API: the add-agent
 * form's "test and list models" sent it to api.openai.com/v1/models like any
 * other key, and every Cursor key came back "HTTP 401: Incorrect API key
 * provided … platform.openai.com". The CLI is what the agent runs on, so its
 * answer is the test: it needs the key to be accepted, and what it lists is
 * what `--model` takes.
 *
 * The key goes to the CLI in CURSOR_API_KEY, never on its command line, where
 * any process on the device could read it.
 */

const { stripAnsi } = require('./adapters/utils');

// A Cursor account lists ~350 (2026-12); keep them all, the picker is the only place to choose.
const MAX_MODELS = 1000;
// Under the ~30 s the workspace's form waits for an answer (20 polls × 1.5 s),
// so a slow CLI is reported as one and not as a generic failure.
const DEFAULT_TIMEOUT_MS = 20000;

// One `slug - Display Name` per line under an "Available models" heading:
// "auto - Auto", "composer-2.5 - Composer 2.5  (current)". Only lines after
// the heading count (when there is one), and a "Tip: …" line ends the list:
// a banner or an update notice worded "x - y" is not a model.
const MODEL_LINE_RE = /^([A-Za-z0-9][\w.:/[\]-]*)\s+-\s+(.+)$/;
const HEADING_RE = /^available models\b/i;
const END_RE = /^tip\b/i;
// Markers the CLI puts after the account's current or default model:
// "Auto (current, default)".
const MARKER_RE = /\s*\((?:current|default|selected)(?:\s*,\s*(?:current|default|selected))*\)\s*$/i;

const INVALID_KEY_RE = /api key is invalid|invalid api key|unauthorized|\b401\b/i;
const NO_AUTH_RE = /authentication required|not (?:logged|signed) in|agent login/i;

/** `[{id, label}]` from what `cursor-agent --list-models` prints; ids deduped. */
function parseCursorModels(stdout) {
  const seen = new Map();
  let lines = stripAnsi(String(stdout || '')).split(/\r?\n/).map((l) => l.trim());
  const heading = lines.findIndex((l) => HEADING_RE.test(l));
  if (heading >= 0) lines = lines.slice(heading + 1);
  for (const line of lines) {
    if (END_RE.test(line)) break;
    const m = MODEL_LINE_RE.exec(line);
    if (!m || m[1].endsWith(':') || seen.has(m[1])) continue;
    let label = m[2].trim();
    while (MARKER_RE.test(label)) label = label.replace(MARKER_RE, '');
    seen.set(m[1], { id: m[1], label: label || m[1] });
  }
  return [...seen.values()].slice(0, MAX_MODELS);
}

/** What the person should read when the CLI listed nothing. */
function cursorModelsFailure({ code, stdout, stderr, timedOut, spawnError }, { withKey }) {
  if (spawnError) return `Could not start the Cursor CLI on this device: ${spawnError}`;
  if (timedOut) return 'The Cursor CLI did not answer in time. Check this device can reach cursor.com, then try again.';
  const text = stripAnsi(`${stderr || ''}\n${stdout || ''}`);
  // With a key, any refusal is the key's: "add a key" would say nothing to
  // someone who just typed one.
  if (withKey && (INVALID_KEY_RE.test(text) || NO_AUTH_RE.test(text))) {
    return 'Cursor rejected this API key. Use a key from the Integrations tab of cursor.com/dashboard; '
      + 'keys from OpenAI or a relay do not work with Cursor.';
  }
  if (NO_AUTH_RE.test(text)) {
    return 'The Cursor CLI on this device is not signed in. Add a Cursor API key, or run `cursor-agent login` on the device.';
  }
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line
    ? `The Cursor CLI could not list models: ${line.slice(0, 200)}`
    : `The Cursor CLI listed no models (exit ${code ?? '?'}).`;
}

/**
 * @param {object} opts
 * @param {string} opts.binary       the cursor-agent CLI on this device
 * @param {string} [opts.apiKey]     a Cursor API key; without one the CLI's own sign-in
 * @param {object} opts.env          the environment to run it in
 * @param {Function} opts.run        probe.js runCommand (cmd, args, {env, timeoutMs, shell})
 * @param {boolean} [opts.shell]     run through the shell (a Windows .cmd shim)
 * @returns {Promise<{models: {id: string, label: string}[], error?: string}>}
 */
async function listCursorModels({ binary, apiKey = '', env = {}, run, shell = false, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!binary) {
    return { models: [], error: 'The Cursor CLI is not installed on this device. Install Cursor here first, then try again.' };
  }
  const runEnv = { ...env };
  if (apiKey) {
    // The key being tested, not a token the device happens to carry.
    delete runEnv.CURSOR_AUTH_TOKEN;
    runEnv.CURSOR_API_KEY = apiKey;
  }
  const cmd = shell && !/^".*"$/.test(binary) ? `"${binary}"` : binary;
  const res = await run(cmd, ['--list-models'], { env: runEnv, timeoutMs, shell });
  const models = res.code === 0 ? parseCursorModels(res.stdout) : [];
  if (models.length) return { models };
  return { models: [], error: cursorModelsFailure(res, { withKey: !!apiKey }) };
}

module.exports = { listCursorModels, parseCursorModels, cursorModelsFailure };
