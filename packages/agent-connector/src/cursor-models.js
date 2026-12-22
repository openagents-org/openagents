'use strict';

/**
 * The models a Grok Build account (formerly Cursor) can use, as its own CLI
 * lists them (`grok --list-models`, or the legacy `cursor-agent
 * --list-models`) — the same source the launcher's model picker uses
 * (packages/launcher/src/main/agents/model-catalog.ts).
 *
 * A Grok Build API key is for Grok Build's service, not a model API: the
 * add-agent form's "test and list models" sent it to api.openai.com/v1/models
 * like any other key, and every such key came back "HTTP 401: Incorrect API key
 * provided … platform.openai.com". The CLI is what the agent runs on, so its
 * answer is the test: it needs the key to be accepted, and what it lists is
 * what `--model` takes.
 *
 * The key goes to the CLI in CURSOR_API_KEY (the variable grok still reads),
 * never on its command line, where any process on the device could read it.
 */

const { stripAnsi } = require('./adapters/utils');

// An account lists hundreds (2026-12); keep them all, the picker is the only place to choose.
const MAX_MODELS = 1000;
// Under the ~30 s the workspace's form waits for an answer (20 polls × 1.5 s),
// so a slow CLI is reported as one and not as a generic failure.
const DEFAULT_TIMEOUT_MS = 20000;

// cursor-agent: one `slug - Display Name` per line under an "Available models"
// heading: "auto - Auto", "composer-2.5 - Composer 2.5  (current)".
// grok: one bulleted id per line, the default starred: "- grok-4.6",
// "* grok-4.7 (default)".
// Only lines after the heading count (when there is one), and a "Tip: …" line
// ends the list: a banner or an update notice worded "x - y" is not a model.
const MODEL_LINE_RE = /^([A-Za-z0-9][\w.:/[\]-]*)\s+-\s+(.+)$/;
const GROK_LINE_RE = /^[-*]\s+([A-Za-z0-9][\w.:/[\]-]*)(?:\s+\([^)]*\))*\s*$/;
const HEADING_RE = /^available models\b/i;
const END_RE = /^tip\b/i;
// Markers the CLI puts after the account's current or default model:
// "Auto (current, default)".
const MARKER_RE = /\s*\((?:current|default|selected)(?:\s*,\s*(?:current|default|selected))*\)\s*$/i;

const INVALID_KEY_RE = /api key is invalid|invalid api key|unauthorized|\b401\b/i;
// grok prints "You are not authenticated." with a placeholder `default` model,
// and exits 0, both when signed out and for a key it refused.
const NO_AUTH_RE = /authentication required|not (?:logged|signed) in|not authenticated|agent login/i;

/** `[{id, label}]` from what `grok` / `cursor-agent --list-models` prints; ids deduped. */
function parseCursorModels(stdout) {
  const seen = new Map();
  let lines = stripAnsi(String(stdout || '')).split(/\r?\n/).map((l) => l.trim());
  const heading = lines.findIndex((l) => HEADING_RE.test(l));
  if (heading >= 0) lines = lines.slice(heading + 1);
  for (const line of lines) {
    if (END_RE.test(line)) break;
    const grok = GROK_LINE_RE.exec(line);
    if (grok) {
      if (!seen.has(grok[1])) seen.set(grok[1], { id: grok[1], label: grok[1] });
      continue;
    }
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
  if (spawnError) return `Could not start the Grok Build CLI on this device: ${spawnError}`;
  if (timedOut) return 'The Grok Build CLI did not answer in time. Check this device can reach cursor.com, then try again.';
  const text = stripAnsi(`${stderr || ''}\n${stdout || ''}`);
  // With a key, any refusal is the key's: "add a key" would say nothing to
  // someone who just typed one.
  if (withKey && (INVALID_KEY_RE.test(text) || NO_AUTH_RE.test(text))) {
    return 'Grok Build rejected this API key. Use a key from the Integrations tab of cursor.com/dashboard; '
      + 'keys from OpenAI or a relay do not work with Grok Build.';
  }
  if (NO_AUTH_RE.test(text)) {
    return 'The Grok Build CLI on this device is not signed in. Add a Grok Build API key, or run `grok login` on the device.';
  }
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line
    ? `The Grok Build CLI could not list models: ${line.slice(0, 200)}`
    : `The Grok Build CLI listed no models (exit ${code ?? '?'}).`;
}

/**
 * @param {object} opts
 * @param {string} opts.binary       the grok (or legacy cursor-agent) CLI on this device
 * @param {string} [opts.apiKey]     a Grok Build API key; without one the CLI's own sign-in
 * @param {object} opts.env          the environment to run it in
 * @param {Function} opts.run        probe.js runCommand (cmd, args, {env, timeoutMs, shell})
 * @param {boolean} [opts.shell]     run through the shell (a Windows .cmd shim)
 * @returns {Promise<{models: {id: string, label: string}[], error?: string}>}
 */
async function listCursorModels({ binary, apiKey = '', env = {}, run, shell = false, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!binary) {
    return { models: [], error: 'The Grok Build CLI is not installed on this device. Install Grok Build here first, then try again.' };
  }
  const runEnv = { ...env };
  if (apiKey) {
    // The key being tested, not a token the device happens to carry.
    delete runEnv.CURSOR_AUTH_TOKEN;
    runEnv.CURSOR_API_KEY = apiKey;
  }
  const cmd = shell && !/^".*"$/.test(binary) ? `"${binary}"` : binary;
  // Both CLIs take --list-models (grok also has `grok models`).
  const res = await run(cmd, ['--list-models'], { env: runEnv, timeoutMs, shell });
  // A signed-out grok, or one handed a key it refused, still exits 0 and lists
  // a placeholder `default` — that is not a list.
  const signedOut = NO_AUTH_RE.test(stripAnsi(`${res.stderr || ''}\n${res.stdout || ''}`));
  const models = res.code === 0 && !signedOut ? parseCursorModels(res.stdout) : [];
  if (models.length) return { models };
  return { models: [], error: cursorModelsFailure(res, { withKey: !!apiKey }) };
}

module.exports = { listCursorModels, parseCursorModels, cursorModelsFailure };
