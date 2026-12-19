'use strict';

/**
 * Ask an agent's own CLI which models the account it is signed in to can run.
 *
 * An agent on a subscription sign-in (`codex login`, `claude login`) has no
 * endpoint to list and no key to list one with, so the workspace's model
 * picker offered it the vendor line-up from the provider catalog: a list kept
 * by hand, which lagged what the account was actually offered. The CLI knows
 * the real list, and that list differs with the CLI's version too (an older
 * Codex is not offered the newest models), which is why it is asked on the
 * device, of the binary the agent runs.
 *
 * Neither CLI documents a stable way to ask, so nothing here throws: a CLI
 * that will not answer leaves the caller on the catalog list.
 */

const os = require('os');
const { stripVTControlCharacters } = require('node:util');
// spawn() here is the WSL bridge from ./wsl: same signature as
// child_process.spawn, and a straight pass-through unless the resolved CLI
// lives on the other side of the Windows/WSL boundary.
const { spawn } = require('./wsl');
const { getEnhancedEnv } = require('./paths');
const { shouldUseShellForBinary } = require('./adapters/health-status');
const { stripForCliLogin, typeEnvFor } = require('./env');

const MAX_MODELS = 100;
const MAX_LABEL_LENGTH = 80;
// What the CLI prints is not trusted to be short or tame: ids go into the
// heartbeat and later into `agn env --set LLM_MODEL=...`.
const MODEL_ID_RE = /^[\w.:@/[\]-]{1,128}$/;

/** A model id the workspace can safely carry and hand back, or null. */
function cleanId(value) {
  const id = String(value == null ? '' : value).trim();
  return MODEL_ID_RE.test(id) ? id : null;
}

/** The reasoning effort levels a CLI reported for one model, as picker fields. */
function effortFields(levels) {
  const efforts = [...new Set((Array.isArray(levels) ? levels : [])
    .filter((e) => typeof e === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(e)))];
  return efforts.length ? { efforts } : {};
}

/** A label cut to a length the picker can show; falls back to the id. */
function cleanLabel(label, id) {
  const text = typeof label === 'string' ? label.trim() : '';
  return (text.slice(0, MAX_LABEL_LENGTH).trim()) || id;
}

/**
 * `codex debug models`: the catalog the CLI was served for this account and
 * this CLI version, internal entries included. Only the ones its own picker
 * lists are kept, in the picker's order.
 */
function parseCodexModels(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return []; }
  const list = parsed && Array.isArray(parsed.models) ? parsed.models : [];
  const priority = (m) => (Number.isFinite(m.priority) ? m.priority : Number.MAX_SAFE_INTEGER);
  const seen = new Map();
  list
    .filter((m) => m && typeof m.slug === 'string' && m.slug.trim() && m.visibility === 'list')
    .map((m, index) => ({ m, index }))
    .sort((a, b) => (priority(a.m) - priority(b.m)) || (a.index - b.index))
    .forEach(({ m }) => {
      const id = cleanId(m.slug);
      if (!id || seen.has(id)) return;
      const levels = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((l) => l && l.effort) : [];
      seen.set(id, { id, label: cleanLabel(m.display_name, id), ...effortFields(levels) });
    });
  return [...seen.values()].slice(0, MAX_MODELS);
}

/**
 * "Sonnet 5" rather than "Sonnet": the picker's display name is the alias,
 * and its description leads with the model that alias stands for today
 * ("Sonnet 5 · Efficient for routine tasks").
 */
function claudeLabel(m) {
  const name = typeof m.displayName === 'string' ? m.displayName.trim() : '';
  const description = typeof m.description === 'string' ? m.description : '';
  const lead = description.includes(' · ') ? description.split(' · ')[0].trim() : '';
  return lead && lead.length <= 48 ? lead : name;
}

/**
 * The stream-json output of a Claude Code run that was sent one `initialize`
 * control request: the reply carries the CLI's /model picker, as the values
 * `--model` takes.
 */
function parseClaudeModels(text) {
  let models = null;
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { continue; }
    const reply = msg && msg.type === 'control_response' && msg.response;
    if (reply && reply.subtype === 'success' && reply.response && Array.isArray(reply.response.models)) {
      models = reply.response.models;
      break;
    }
  }
  const seen = new Map();
  // "default" is the picker's "let the CLI decide", which the workspace
  // picker already offers as its own first entry. It is not listed, but the
  // model it resolves to is marked, so the picker knows that model's levels.
  const fallback = (models || []).find((m) => m && m.value === 'default');
  let defaultResolved = (fallback && fallback.resolvedModel) || null;
  for (const m of models || []) {
    const id = cleanId(m && m.value);
    if (!id || id === 'default' || seen.has(id)) continue;
    const isDefault = Boolean(defaultResolved) && m.resolvedModel === defaultResolved;
    if (isDefault) defaultResolved = null;
    seen.set(id, {
      id,
      label: cleanLabel(claudeLabel(m), id),
      ...effortFields(m.supportsEffort ? m.supportedEffortLevels : []),
      ...(isDefault ? { cliDefault: true } : {}),
    });
  }
  return [...seen.values()].slice(0, MAX_MODELS);
}

/**
 * `qodercli --list-models`: a "MODEL" header, then one model per line — the
 * display name for Qoder's own tiers (which `-m` accepts as is) and
 * "Name (key)" for a bring-your-own-key model, which `-m` takes by its key.
 */
function parseQoderModels(text) {
  const seen = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === 'MODEL') continue;
    const custom = line.match(/^(.*\S)\s+\(([^()]+)\)$/);
    const id = cleanId(custom ? custom[2] : line);
    if (!id || seen.has(id)) continue;
    seen.set(id, { id, label: cleanLabel(custom ? custom[1] : line, id) });
  }
  return [...seen.values()].slice(0, MAX_MODELS);
}

/**
 * Pi --list-models prints the configured providers' catalog as a table, not a
 * per-model subscription entitlement check. Qualify ids so identical model
 * names on different signed-in providers remain selectable without ambiguity.
 */
function parsePiModels(text, env = {}) {
  const selectedProvider = String(env.PI_PROVIDER || '').trim().toLowerCase();
  const seen = new Map();
  let inTable = false;
  for (const raw of stripVTControlCharacters(String(text || '')).split(/\r?\n/)) {
    const fields = raw.trim().split(/\s+/);
    if (fields.join(' ') === 'provider model context max-out thinking images') {
      inTable = true;
      continue;
    }
    if (!inTable || fields.length !== 6 ||
        !/^\d+(?:\.\d+)?[KM]?$/i.test(fields[2]) ||
        !/^\d+(?:\.\d+)?[KM]?$/i.test(fields[3]) ||
        !/^(yes|no)$/.test(fields[4]) || !/^(yes|no)$/.test(fields[5])) continue;
    const [provider, model] = fields;
    if (!/^[\w.-]+$/.test(provider) || !cleanId(model)) continue;
    if (selectedProvider && provider.toLowerCase() !== selectedProvider) continue;
    const id = cleanId(`${provider}/${model}`);
    if (!id || seen.has(id)) continue;
    seen.set(id, { id, label: cleanLabel(`${model} (${provider})`, id) });
    if (seen.size >= MAX_MODELS) break;
  }
  return [...seen.values()];
}

/** Parse `kiro-cli chat --list-models`, including its optional default marker. */
function parseKiroModels(text) {
  const seen = new Map();
  for (const raw of stripVTControlCharacters(String(text || '')).split(/\r?\n/)) {
    const match = raw.match(/^\s*\*?\s*([\w][\w.\-]*)\s+\d+(?:\.\d+)?x\s+credits\s+(.+)$/);
    if (!match) continue;
    const id = cleanId(match[1]);
    if (!id || seen.has(id)) continue;
    seen.set(id, { id, label: cleanLabel(match[2], id) });
    if (seen.size >= MAX_MODELS) break;
  }
  return [...seen.values()];
}

/**
 * How each CLI is asked. Claude Code has no command for it; its SDK control
 * protocol does, and a run that is sent the request and then end-of-input
 * answers and exits without a prompt ever reaching a model.
 */
const LISTERS = {
  kiro: {
    args: ['chat', '--list-models'],
    parse: parseKiroModels,
    timeoutMs: 30_000,
    env: { NO_COLOR: '1' },
  },
  pi: {
    args: ['--no-approve', '--no-extensions', '--no-skills', '--list-models'],
    parse: parsePiModels,
    timeoutMs: 30_000,
    env: { PI_SKIP_VERSION_CHECK: '1', NO_COLOR: '1' },
  },
  codex: {
    args: ['debug', 'models'],
    parse: parseCodexModels,
    timeoutMs: 30_000,
  },
  claude: {
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    input: `${JSON.stringify({ type: 'control_request', request_id: 'list-models', request: { subtype: 'initialize' } })}\n`,
    parse: parseClaudeModels,
    timeoutMs: 45_000,
  },
  // Qoder's personal access token signs in to the same account a browser
  // sign-in would, so a token in the env is no reason not to ask (`withKey`).
  // NO_RC keeps a first-ever start from editing the user's shell rc files.
  qoder: {
    args: ['--list-models'],
    parse: parseQoderModels,
    timeoutMs: 45_000,
    withKey: true,
    env: { QODER_NO_RC: '1' },
  },
  'qoder-cn': {
    args: ['--list-models'],
    parse: parseQoderModels,
    timeoutMs: 45_000,
    withKey: true,
    env: { QODERCN_NO_RC: '1' },
  },
};

/** Whether this agent type's CLI can be asked for its account's models. */
function supportsCliModels(agentType) {
  return Object.prototype.hasOwnProperty.call(LISTERS, agentType);
}

/**
 * Whether the CLI's list still applies with a key configured: true where the
 * key is a token for the same account, not another endpoint's credential.
 */
function cliModelsWithKey(agentType) {
  return supportsCliModels(agentType) && LISTERS[agentType].withKey === true;
}

/**
 * Stop a CLI that ran too long. On Windows the npm shim runs under cmd.exe
 * (shell: true), and killing that leaves the node process it started alive,
 * so the whole tree is taken down.
 */
function killTree(child, spawnImpl) {
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawnImpl('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
      if (killer && typeof killer.on === 'function') killer.on('error', () => {});
    } catch {}
  }
  try { child.kill('SIGKILL'); } catch {}
}

/** Run a CLI to completion, optionally feeding it `input`. Never rejects. */
function runCli(binary, args, { env, timeoutMs, input, spawnImpl = spawn }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(binary, args, {
        env,
        cwd: os.homedir(),
        // Node refuses to spawn .cmd/.bat without a shell, the npm shims
        // these CLIs install as on Windows.
        shell: shouldUseShellForBinary(binary),
        windowsHide: true,
        stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ stdout: '', stderr: '', error: e.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    // Settles here and not on 'close' alone: a grandchild that survives the
    // kill can hold stdout open, and 'close' then never comes.
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, spawnImpl);
      finish();
      // Let go of the pipes too, or a survivor holding them keeps this
      // process (the daemon's `agn models` child) from ever exiting.
      for (const stream of [child.stdout, child.stderr, child.stdin]) {
        try { if (stream && typeof stream.destroy === 'function') stream.destroy(); } catch {}
      }
      try { if (typeof child.unref === 'function') child.unref(); } catch {}
    }, timeoutMs);
    // Idempotent: 'close', 'error' and the timeout may all call it.
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, error: error || (timedOut ? 'the CLI did not answer in time' : null) });
    }
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => finish(e.message));
    child.on('close', () => finish());
    if (input != null && child.stdin) {
      // A CLI that exits before reading must not take the caller down with EPIPE.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/**
 * List the models an agent's CLI offers the account it runs on.
 *
 * @param {object} connector AgentConnector (registry/installer/env access)
 * @param {string} type      agent type name (registry entry name)
 * @param {object} [opts]    { agentEnv, timeoutMs, spawnImpl }
 * @returns {Promise<{type: string, ok: boolean, models: {id: string, label: string}[], error?: string}>}
 */
async function listCliModels(connector, type, opts = {}) {
  const fail = (error) => ({ type, ok: false, models: [], error });
  const lister = LISTERS[type];
  if (!lister) return fail(`The ${type} CLI cannot be asked for its models.`);

  let binary = null;
  try { binary = connector.installer.which(type); } catch {}
  if (!binary) return fail('Not installed');

  // The env the daemon runs this agent's CLI on (see probeAgentType): its
  // own env over the type's, and for a signed-in agent no key from either,
  // so the CLI answers for the sign-in and not for a key it is never given.
  let agentEnv = {};
  try {
    const typeEnv = typeEnvFor(type, connector.getAgentEnv(type) || {}, connector.registry, opts.agentEnv);
    const saved = { ...typeEnv, ...(opts.agentEnv || {}) };
    const resolved = connector.resolveAgentEnv(type, saved) || {};
    agentEnv = { ...saved, ...resolved };
  } catch {}
  const env = stripForCliLogin(type, { ...getEnhancedEnv(), ...agentEnv, ...(lister.env || {}) }, connector.registry, opts.agentEnv);

  const res = await runCli(binary, lister.args, {
    env,
    timeoutMs: opts.timeoutMs || lister.timeoutMs,
    input: lister.input,
    spawnImpl: opts.spawnImpl,
  });
  // A run killed for taking too long may still have answered: Claude Code
  // replies before it finishes starting up.
  const models = lister.parse(res.stdout, agentEnv);
  if (models.length) return { type, ok: true, models };
  return fail(res.error || 'The CLI listed no models.');
}

/**
 * A ChatGPT sign-in refusing the model Codex ran on:
 * "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT
 * account." Returns that model, or null.
 *
 * With no model chosen, Codex runs its own default (or the user's
 * ~/.codex/config.toml one), and that is often a model the account's plan
 * does not include. The account's own list does not offer it.
 */
function codexPlanRefusedModel(text) {
  const m = String(text || '').match(/The '([^']{1,128})' model is not supported when using Codex with a ChatGPT account/i);
  return m ? m[1] : null;
}

/**
 * The models Codex lists for the account it is signed in to, in its picker's
 * order (`codex debug models`, see parseCodexModels). [] when it will not say.
 * `binary` is the Codex CLI the agent runs; `env` the env it runs it on.
 */
async function codexAccountModels(binary, env, { timeoutMs, spawnImpl } = {}) {
  if (!binary) return [];
  const lister = LISTERS.codex;
  const res = await runCli(binary, lister.args, { env, timeoutMs: timeoutMs || lister.timeoutMs, spawnImpl });
  return lister.parse(res.stdout);
}

/**
 * The model to run instead of one a ChatGPT plan refused: the first the
 * account itself lists that is not the refused one. null when there is none.
 */
async function codexPlanFallback(binary, env, refused, opts = {}) {
  const models = await codexAccountModels(binary, env, opts);
  const pick = models.find((m) => m.id !== refused);
  return pick ? pick.id : null;
}

module.exports = { codexPlanRefusedModel, codexAccountModels, codexPlanFallback, listCliModels, supportsCliModels, cliModelsWithKey, parseCodexModels, parseClaudeModels, parseQoderModels, parsePiModels, parseKiroModels };
