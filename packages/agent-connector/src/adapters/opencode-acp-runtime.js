'use strict';

/**
 * Pure helpers for running OpenCode 2.x over the Agent Client Protocol
 * (opencode-acp.js): everything that can be decided without a process, so
 * each rule is unit-tested on its own (test/opencode-acp.test.js).
 *
 * Read off OpenCode 2.4.4 (the desktop app's `opencode-cli acp`) with a
 * recording client, on Windows, with and without the background service
 * running — not taken from docs:
 *
 *   - `acp` serves the session itself: the spawn environment's provider keys
 *     (GROQ_API_KEY, …), OPENCODE_CONFIG_CONTENT and the project's
 *     .opencode/opencode.json all apply, and so do the keys the user saved in
 *     the app. It has no --standalone flag and needs no background service.
 *   - `initialize` answers protocolVersion 1, loadSession: true, mcpCapabilities
 *     { http: true, sse: false } and sessionCapabilities { resume, list, delete,
 *     close, fork, additionalDirectories }.
 *   - `session/new { cwd, mcpServers }` starts the stdio MCP servers it is
 *     handed, env included. OpenCode runs MCP tools in "Code Mode": the model
 *     calls one `execute` tool with JavaScript such as
 *     `await tools.<server>.<tool>({...})`.
 *   - `session/new` (and resume/load) answer `configOptions`: `model` (every
 *     model the user's providers offer, as provider/model), `effort` and `mode`
 *     (`build` | `plan`). A new session starts on OpenCode's default model,
 *     not the one the user last used in the app, so the model is always set.
 *     `session/set_config_option { sessionId, configId, value }` switches; an
 *     unknown model fails with "Invalid params: model not found: <id>".
 *   - `session/load` replays the whole transcript as ordinary session/update
 *     frames (with no replay marker) before it answers. `session/resume` does
 *     not replay, so it is what a channel's next turn uses.
 *   - An unknown session id fails resume/load with "Invalid params: session
 *     not found: <id>".
 *   - Tools run without asking unless the user's own OpenCode permissions say
 *     `ask`; mode `plan` is OpenCode's read-only agent, which declines edits
 *     and shell commands on its own.
 *   - `session/cancel` ends the prompt with stopReason "cancelled".
 *   - A tool call arrives as `tool_call` (name, kind, often no input yet),
 *     then `tool_call_update` in_progress with the input (and, for the shell,
 *     the command as its title), then completed/failed.
 *   - Provider failures: OpenCode reports the cause in session_info_update
 *     `_meta["opencode/retry"].error` (while it retries) or
 *     `_meta["opencode/compaction"].error`, e.g. { type: "provider.auth",
 *     status: 401, message: "Invalid API Key" }, and then fails session/prompt
 *     with a generic message ("Authentication required: provider
 *     authentication required"). An unreachable endpoint is retried about 11
 *     times over ~90s before session/prompt fails with errorName
 *     "provider.transport".
 */

const { redactSecrets } = require('./utils');
const { contentText, truncate } = require('./kiro-runtime');

/** The version everything above was read off. */
const OPENCODE_V2_VERIFIED_VERSION = '2.4.4';

/** ACP protocol version this client speaks. */
const ACP_PROTOCOL_VERSION = 1;

/** Name of the workspace MCP server; the model calls `tools.openagents.*`. */
const WORKSPACE_MCP_NAME = 'openagents';

/** ACP tool kinds that change nothing: allowed when plan mode is asked. */
const READ_ONLY_KINDS = new Set(['read', 'search', 'think', 'fetch']);

/** The config option with this id, or null. */
function configOption(configOptions, id) {
  return (Array.isArray(configOptions) ? configOptions : []).find((o) => o && o.id === id) || null;
}

/**
 * The model to select for `wanted` among the session's `model` option:
 *
 *   { value }                         — select it (may already be current)
 *   { value: null, missing: true, suggestions } — wanted is not offered
 *   { value: null }                   — nothing wanted: keep OpenCode's default
 *
 * `wanted` may be provider-qualified ("openai/gpt-6.1-terra") or bare
 * ("gpt-6.1-terra"); a bare id matches the one model of that name, or the
 * first in OpenCode's own order when several providers offer it.
 */
function chooseModel(configOptions, wanted) {
  const want = String(wanted || '').trim();
  if (!want) return { value: null };
  const option = configOption(configOptions, 'model');
  const values = option && Array.isArray(option.options)
    ? option.options.map((o) => o && o.value).filter((v) => typeof v === 'string')
    : [];
  // A session that lists no models (an old or unusual build): send it as is
  // and let set_config_option say whether it exists.
  if (!values.length) return { value: want };
  const lower = want.toLowerCase();
  const exact = values.find((v) => v === want) || values.find((v) => v.toLowerCase() === lower);
  if (exact) return { value: exact };
  if (!want.includes('/')) {
    const byName = values.filter((v) => v.slice(v.indexOf('/') + 1).toLowerCase() === lower);
    if (byName.length) return { value: byName[0] };
  }
  // The same model under another provider is a different bill and key, so
  // it is suggested, never picked.
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  const suggestions = values.filter((v) => v.toLowerCase().includes(name)).slice(0, 5);
  return { value: null, missing: true, suggestions };
}

/** Distinct `tools.<server>.<tool>` calls in Code Mode JavaScript. */
function codeModeCalls(code) {
  const calls = [];
  const re = /\btools\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)\s*\(/g;
  for (let m = re.exec(String(code || '')); m; m = re.exec(String(code || ''))) {
    const label = `${m[1]} › ${m[2]}`;
    if (!calls.includes(label)) calls.push(label);
  }
  return calls;
}

/**
 * A short label for a tool call, and whether it says more than the tool's
 * name. `tool_call` often carries only the name ("shell", "execute"); the
 * in_progress update brings the command, path or code. `shell` marks a call
 * whose detail is a command line, for tool-activity privacy (issue #1349).
 */
function toolLabel(update, knownName = null) {
  // The in_progress update leaves the name out, and the shell's title is
  // then the command itself; the name comes from the tool_call before it.
  const name = String(update.name || knownName || '').trim();
  const title = String(update.title || '').trim();
  const input = (update.rawInput && typeof update.rawInput === 'object') ? update.rawInput : {};
  const base = name || (update.kind === 'execute' ? 'shell' : title) || 'tool';
  const shell = name === 'execute' || title === 'execute' || update.kind === 'execute'
    || (typeof input.command === 'string' && !!input.command.trim());

  if (name === 'execute' || title === 'execute') {
    const calls = codeModeCalls(input.code);
    if (calls.length) return { label: calls.slice(0, 3).join(', '), detailed: true, shell: true };
    return { label: 'execute', detailed: typeof input.code === 'string' && input.code.length > 0, shell: true };
  }
  if (typeof input.command === 'string' && input.command.trim()) {
    return { label: `${base} › ${input.command.trim().split(/\r?\n/)[0]}`, detailed: true, shell: true };
  }
  const file = input.filePath || input.path || input.file
    || (Array.isArray(update.locations) && update.locations[0] && update.locations[0].path);
  if (typeof file === 'string' && file && update.kind !== 'execute') {
    return { label: `${base} › ${file}`, detailed: true, shell };
  }
  if (typeof input.pattern === 'string' && input.pattern) return { label: `${base} › ${input.pattern}`, detailed: true, shell };
  if (typeof input.url === 'string' && input.url) return { label: `${base} › ${input.url}`, detailed: true, shell };
  if (title && name && title !== name) return { label: `${name} › ${title}`, detailed: true, shell };
  return { label: base, detailed: false, shell };
}

/** The tool name a tool_call gives, for the updates after it that leave it out. */
function toolCallName(update) {
  return String((update && (update.name || update.title)) || '').trim() || null;
}

/** One line from an OpenCode provider error: "provider.auth 401: Invalid API Key". */
function providerErrorText(error) {
  if (!error || typeof error !== 'object') return '';
  const head = [error.type, error.status].filter((v) => v !== undefined && v !== null && v !== '').join(' ');
  const msg = String(error.message || '').trim();
  return [head, msg].filter(Boolean).join(': ');
}

/**
 * One `session/update` notification → a small event the runner acts on.
 *
 *   { kind: 'message', text }      — reply/narration chunk
 *   { kind: 'thought', text }      — reasoning chunk
 *   { kind: 'tool_start', id, label, detailed, toolKind }
 *   { kind: 'tool_progress', id, label, detailed }
 *   { kind: 'tool_end', id, failed }
 *   { kind: 'plan', todos }
 *   { kind: 'retry', attempt, error }   — OpenCode is retrying the provider
 *   { kind: 'provider_error', error }   — a provider failure OpenCode reported
 *   { kind: 'compacting' }              — summarizing a long conversation
 *   { kind: 'ignore' }
 *
 * `names`: toolCallId → the name its tool_call gave (see toolCallName).
 */
function interpretUpdate(params, secrets = [], names = {}) {
  const update = (params && params.update) || {};
  const label = (u) => {
    const l = toolLabel(u, u.toolCallId ? names[u.toolCallId] : null);
    return { label: redactSecrets(truncate(l.label, 160), secrets), detailed: l.detailed };
  };
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return { kind: 'message', text: contentText(update.content) };
    case 'agent_thought_chunk':
      return { kind: 'thought', text: contentText(update.content) };
    case 'tool_call':
      return { kind: 'tool_start', id: update.toolCallId || null, name: toolCallName(update), toolKind: update.kind || 'other', ...label(update) };
    case 'tool_call_update': {
      if (update.status === 'completed' || update.status === 'failed') {
        return { kind: 'tool_end', id: update.toolCallId || null, failed: update.status === 'failed' };
      }
      return { kind: 'tool_progress', id: update.toolCallId || null, ...label(update) };
    }
    case 'plan': {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const todos = entries
        .map((e) => ({
          content: redactSecrets(String((e && e.content) || '').trim(), secrets),
          status: ['pending', 'in_progress', 'completed'].includes(e && e.status) ? e.status : 'pending',
        }))
        .filter((t) => t.content);
      return { kind: 'plan', todos };
    }
    case 'session_info_update': {
      const meta = update._meta || {};
      const retry = meta['opencode/retry'];
      if (retry && typeof retry === 'object') {
        return { kind: 'retry', attempt: Number(retry.attempt) || 0, error: retry.error || null };
      }
      const compaction = meta['opencode/compaction'];
      if (compaction && typeof compaction === 'object') {
        if (compaction.error) return { kind: 'provider_error', error: compaction.error };
        if (compaction.status === 'started') return { kind: 'compacting' };
      }
      return { kind: 'ignore' };
    }
    default:
      return { kind: 'ignore' };
  }
}

/**
 * Answer a `session/request_permission`. OpenCode asks only where the user's
 * own OpenCode permissions say `ask`; the agent runs unattended, so execute
 * mode allows the call once (never "always", which would write the rule into
 * the user's OpenCode settings). Plan mode runs OpenCode's read-only `plan`
 * agent and allows only tools that change nothing.
 */
function permissionOutcome(params, { mode = 'execute', toolKind = null } = {}) {
  const options = (params && Array.isArray(params.options)) ? params.options : [];
  const pick = (...kinds) => {
    for (const k of kinds) {
      const o = options.find((opt) => opt && opt.kind === k);
      if (o) return o.optionId;
    }
    return null;
  };
  let allow = true;
  if (mode === 'plan') {
    const kind = (params && params.toolCall && params.toolCall.kind) || toolKind || 'other';
    allow = READ_ONLY_KINDS.has(kind);
  }
  const optionId = allow ? pick('allow_once', 'allow_always') : pick('reject_once', 'reject_always');
  if (!optionId) return { outcome: { outcome: 'cancelled' } };
  return { outcome: { outcome: 'selected', optionId } };
}

/** True when a JSON-RPC error says the session id is unknown. */
function isStaleSessionError(error) {
  if (!error) return false;
  const text = `${error.message || ''} ${typeof error.data === 'string' ? error.data : JSON.stringify(error.data || '')}`;
  return /session not found/i.test(text);
}

/** True when a JSON-RPC error says the model id is unknown. */
function isModelNotFoundError(error) {
  if (!error) return false;
  return /model not found/i.test(`${error.message || ''}`);
}

/** Flatten a JSON-RPC error into one line of text for classification. */
function rpcErrorText(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  const data = typeof error.data === 'string' ? error.data : (error.data ? JSON.stringify(error.data) : '');
  return [error.message, data && data !== '{}' ? data : ''].filter(Boolean).join(': ');
}

/**
 * The ACP stdio form of an MCP server: env is a list of {name, value}. It
 * travels to OpenCode over stdin, never in argv or on disk.
 */
function toAcpMcpServer(name, { command, args = [], env = {} }) {
  return {
    name,
    command,
    args: [...args],
    env: Object.entries(env)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => ({ name: k, value: String(v) })),
  };
}

module.exports = {
  OPENCODE_V2_VERIFIED_VERSION,
  ACP_PROTOCOL_VERSION,
  WORKSPACE_MCP_NAME,
  READ_ONLY_KINDS,
  configOption,
  chooseModel,
  codeModeCalls,
  toolLabel,
  toolCallName,
  providerErrorText,
  interpretUpdate,
  permissionOutcome,
  isStaleSessionError,
  isModelNotFoundError,
  rpcErrorText,
  toAcpMcpServer,
};
