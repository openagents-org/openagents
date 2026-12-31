/**
 * Codex adapter for OpenAgents workspace.
 *
 * Bridges OpenAI Codex CLI to an OpenAgents workspace via:
 * - Codex CLI subprocess (exec --json --full-auto) as primary mode
 * - Direct HTTP mode for OpenAI-compatible LLM APIs as fallback
 *
 * Similar to ClaudeAdapter: spawns the CLI per message, processes
 * structured JSON events, maintains session/thread IDs per channel,
 * and sends real-time status updates.
 */

'use strict';

const fs = require('fs');
const { rememberWorkspaceSessions } = require('../session-origins');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
// spawn() here is the WSL bridge from ../wsl: same signature as
// child_process.spawn, and a straight pass-through unless the resolved CLI
// lives on the other side of the Windows/WSL boundary.
const { codexPlanRefusedModel, codexPlanFallback } = require('../cli-models');
const { spawn, resolveWslBinary, isWslBinary } = require('../wsl');
const http = require('http');
const https = require('https');

const { whereBinary, whereEvery, resolveManagedNpmBinary } = require('../paths');
const BaseAdapter = require('./base');
const { createCliEventQueue } = require('./cli-event-queue');
const { diskFullNotice } = require('./run-failure');
const { pendingImport } = require('../session-imports');
const { codexTotals, usageFromCodexTotals } = require('../usage');
const { redactSecrets, formatAttachmentsForPrompt, decodeConsoleOutput, BENIGN_CLI_OUTPUT, networkErrorText, stripAnsi, REGION_BLOCKED, summarizeHtmlPages } = require('./utils');
const { NATIVE_BUILD_MISSING } = require('../native-build');
const { buildOpenclawSystemPrompt, buildCodexWorkspaceReference, buildCodexThreadContext, buildCodexSkillMd, workspaceSkillName } = require('./workspace-prompt');
const { excludeDirFromGit } = require('./git-exclude');

const IS_WINDOWS = process.platform === 'win32';
// How long "no other Codex on this device starts" is believed before the
// device is searched again (see _workingCodexBinary).
const NO_OTHER_CODEX_TTL_MS = 3 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 50;
// Direct API mode has no tools, so an attached file reaches the model only as
// text inside the message. This caps how much goes in: a spec fits, and a log
// dump doesn't push the rest of the conversation out of the context window.
const MAX_INLINE_ATTACHMENT_CHARS = 50000;
// A completions request needs its own deadlines. Node's `timeout` option only
// emits an event, it never aborts, so a relay that accepted the request and
// then went quiet left the run hanging forever with nothing in the log.
// Overridable per instance (_directIdleTimeoutMs / _directTotalTimeoutMs).
const DIRECT_IDLE_TIMEOUT_MS = 120000;
// The overall deadline is checked, not enforced, while the model is still
// producing: a reasoning model thinking for minutes (22k streamed events in one
// report) was cut off at 300s and everything it had sent was thrown away. Each
// time it comes due with new text or reasoning since the last check it moves
// on by the same step, up to the hard ceiling below; a stream that only sends
// keep-alives, or nothing new, still ends there. What reply text there is at
// that point is posted, marked as cut off.
const DIRECT_TOTAL_TIMEOUT_MS = 300000;
const DIRECT_HARD_TIMEOUT_MS = 900000;
const TEXT_FILE_RE = /\.(md|markdown|txt|text|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|html?|log|sql|sh|py|js|mjs|cjs|ts|tsx|jsx|java|go|rs|rb|php|c|h|cc|cpp|hpp|cs|swift|kt)$/i;

// How much of a failure's own words reach the channel.
const FAILURE_DETAIL_CAP = 500;

// A guest of a shared thread (OpenAgents Jam) runs this agent read-only: no
// shell, no file access beyond the project instructions Codex loads itself
// (AGENTS.md: the role and the approved excerpts), no writes, none of the
// owner's MCP servers, apps, plugins, browser or subagents; web search stays.
// --ignore-user-config drops the owner's config.toml (MCP servers, profiles)
// while sign-in still comes from CODEX_HOME; --ephemeral keeps the guest's
// turn out of the owner's Codex history. Verified against codex-cli 0.172.0:
// apply_patch is refused by the read-only sandbox, and code mode's exec has
// no fs/fetch/process.
const GUEST_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external',
  'in_app_browser', 'hooks', 'image_generation', 'memories', 'skill_mcp_dependency_install',
  'view_image', 'goals',
];
const GUEST_EXEC_ARGS = [
  '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--ephemeral',
  '-s', 'read-only',
  '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"', '-c', 'web_search="live"',
  '-c', 'agents.enabled=false',
  ...GUEST_DISABLED_FEATURES.flatMap((f) => ['-c', `features.${f}=false`]),
];
/**
 * `-c` overrides that give a guest's turn the model and model provider the
 * owner set in their Codex config.toml.
 *
 * --ignore-user-config (above) drops the whole file, including a custom
 * `model_provider`. Someone who runs Codex through their own endpoint then
 * had every guest request sent to api.openai.com with that endpoint's key:
 * 401, "Incorrect API key provided". Only the model, its reasoning effort and
 * the one provider table are carried over; MCP servers, profiles and the rest
 * stay out. A provider line that holds a secret (a token or key written into
 * the file) is left out too: command lines are logged and visible to other
 * processes. `env_key` only names a variable, so it stays.
 */
function guestModelArgs(configText) {
  if (!configText) return [];
  const line = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/;
  const literal = (raw) => {
    // One-line TOML values only: a string, a number, a boolean, an inline table or array.
    const v = raw.replace(/\s+#[^"']*$/, '').trim();
    return /^("([^"\\]|\\.)*"|'[^']*'|true|false|-?\d+(\.\d+)?|\{.*\}|\[.*\])$/.test(v) ? v : null;
  };
  const top = {};
  const tables = {};
  let table = null;
  for (const text of configText.split(/\r?\n/)) {
    const header = /^\s*\[\s*(.+?)\s*\]\s*(#.*)?$/.exec(text);
    if (header) { table = header[1]; continue; }
    const kv = line.exec(text);
    if (!kv || text.trim().startsWith('#')) continue;
    const value = literal(kv[2]);
    if (value === null) continue;
    if (table === null) top[kv[1]] = value;
    else (tables[table] = tables[table] || {})[kv[1]] = value;
  }
  const args = [];
  for (const key of ['model', 'model_reasoning_effort']) if (top[key]) args.push('-c', `${key}=${top[key]}`);
  const provider = top.model_provider && /^["']([A-Za-z0-9_-]+)["']$/.exec(top.model_provider);
  if (!provider) return args;
  const name = provider[1];
  const fields = tables[`model_providers.${name}`] || tables[`model_providers."${name}"`];
  if (!fields) return args;   // a built-in provider, or one we can't read: Codex's default applies
  args.push('-c', `model_provider=${top.model_provider}`);
  for (const [key, value] of Object.entries(fields)) {
    if (key !== 'env_key' && /token|secret|password|api_key|bearer/i.test(key)) continue;
    args.push('-c', `model_providers.${name}.${key}=${value}`);
  }
  return args;
}

// `codex exec -` prints this first on every run, failed or not. It led every
// failure message, and when it was all stderr held the user read
// "Codex failed to complete this run. > Reading prompt from stdin..." and
// nothing else.
const CODEX_STDIN_BANNER = /^Reading (?:prompt|additional input) from stdin\.\.\.$/i;
// codex's own log records: timestamp, level, module, message. The timestamp
// and module took half the quote.
const CODEX_LOG_RECORD = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z?\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+(?:[\w:]+:\s+)?(.*)$/;
// Things codex says beside a run rather than about it, such as a config key
// it skipped. Quoted only when nothing else was said.
const CODEX_SIDE_NOTE = /^warning:/i;
// ERROR records codex logs beside a run, not about it: a skill file it could
// not parse (it skips that skill and answers anyway, verified with codex-cli
// 0.167), and its own ChatGPT connector (rmcp) losing a side connection. In
// the field they came first in stderr and were quoted as the reason a run
// failed. Quoted only when nothing else was logged.
const CODEX_SIDE_ERROR = /\brmcp::|failed to load skill\b/;
// WARN records about codex's own bookkeeping that never say why a run failed,
// so they are never quoted. "dropping turn-scoped item for unknown turn id" is
// logged (app-server-protocol thread_history) while codex rebuilds a thread's
// history, once per item; on a run that then stopped with nothing else in
// stderr, five of them were quoted as the reason (field report 2026-11-14).
// The other three are its analytics reducer losing track of a turn or item,
// logged for the same items (codex-rs/analytics, rust-v0.160.0). Only at WARN:
// an ERROR quoting the same sentence is something else.
const CODEX_HARMLESS_RECORD = new RegExp([
  'dropping turn-scoped item for unknown turn id',
  'dropping (?:turn|sub-agent activity) tool count update: missing turn state',
  'dropping tool item analytics event: missing item started notification',
].join('|'), 'i');

// ERROR records of a tool call codex handed back to the model as failed: a
// command that could not start, a tool the model made up, a goal it could not
// create. The model reads the error and goes on, so none of them says why a
// run stopped, yet "error=unsupported custom tool call: exec" was quoted as
// the reason (daily errors dashboard, 2026-12-30). Never quoted.
const CODEX_TOOL_ERROR = /^\S+\s+ERROR\s+codex_core::tools::[\w:]+:\s/;

// What codex says when it cannot resume a thread: it fails at once, before
// any request to the model.
const CODEX_THREAD_GONE = /no rollout found for thread id/i;
// How long to wait before resuming a thread another codex process holds once
// more: long enough for a run of ours that is still exiting to let it go.
const THREAD_BUSY_RETRY_MS = 5000;
// A Codex thread that already holds the workspace reference is not sent it
// again, except every this many turns: Codex compacts a long thread, and the
// summary it keeps need not include the reference.
const REFERENCE_REFRESH_TURNS = 20;
// How long the next run of a channel waits for the previous codex process,
// whose reply is already posted, to finish exiting before ending it.
const EXIT_WAIT_MS = 10000;
// How long a run that has exited waits for its output pipes to drain before
// its result is read (see the 'exit' handler in _spawnCodex).
const EXIT_DRAIN_MS = 1000;
// `codex exec --json` items that act outside the conversation: running the
// request again would do them a second time. A `tool_call` is any other tool
// codex names only (code mode's exec, a dynamic tool), so it counts too,
// except the ones that only look, wait or search for tools. A collab tool
// acts unless it only lists the agents (`wait` also stands for resuming one).
// A message sent to a sub-agent shows only as `sub_agent_activity` with kind
// `interacted`, an agent stopped as `interrupted`; `completed` is the
// sub-agent's own notice. Read off codex-rs exec_events.rs, its JSONL event
// processor and that processor's tests (openai/codex main, 2026-12-28).
const ACTING_ITEMS = new Set(['command_execution', 'file_change', 'mcp_tool_call']);
// Multi-agent v2 tools arrive as a `tool_call` named with their namespace
// glued on (`collaboration` unless configured): `collaborationlist_agents`,
// seen from codex-cli 0.180.0.
const PASSIVE_TOOL_CALLS = new Set(['view_image', 'sleep', 'tool_search', 'collaborationlist_agents']);
const PASSIVE_COLLAB_TOOLS = new Set(['list_agents']);
const ACTING_SUB_AGENT_ACTIVITY = new Set(['interacted', 'interrupted']);

/**
 * codex's stderr as trimmed, non-empty lines, without colour. With colour on
 * (FORCE_COLOR, --color always) its log records start with escape sequences
 * and CODEX_LOG_RECORD did not match them.
 */
function codexStderrLines(stderr) {
  return stripAnsi(stderr).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** A record that is codex's bookkeeping (CODEX_HARMLESS_RECORD) or a failed tool call (CODEX_TOOL_ERROR). */
function isHarmlessRecord(line) {
  if (CODEX_TOOL_ERROR.test(line)) return true;
  const record = CODEX_LOG_RECORD.exec(line);
  return !!record && record[1] === 'WARN' && CODEX_HARMLESS_RECORD.test(record[2]);
}
// A Node exception from Codex's npm launcher (bin/codex.js), thrown before the
// native binary ever ran: its headline ("Error: Missing optional dependency
// @openai/codex-win32-x64. Reinstall Codex: …") and then a stack. The last
// five lines of that were all stack frames, so the channel read "> at
// file:///…/codex.js:113:20 at ModuleJob.run" on every message of one user's
// agents (daily errors dashboard, 2026-11-25). With a stack present, the
// headline is the reason.
const NODE_STACK_FRAME = /^at\s+(?:async\s+)?(?:\S+\s+\()?(?:file:|node:|[A-Za-z]:\\|\/)\S*:\d+:\d+\)?$/;
const NODE_ERROR_HEADLINE = /^(?:[A-Z][\w$]*)?Error(?: \[[A-Z0-9_]+\])?: \S/;
// Codex's wording when the model service could not be reached or the stream
// dropped. Seen in the field from devices that cannot reach OpenAI, and
// reproduced against codex-cli 0.160 behind a dead proxy: the run then fails
// with only "workspace routing discovery failed" (or "timed out"), and the
// connection errors are in stderr.
const CODEX_CONNECTION_FAILURE = /error sending request|Connection failed|failed to connect to websocket: IO error|tls handshake|dns error|failed to lookup address|stream disconnected before completion|workspace routing discovery (?:failed|timed out)|request timed out/i;
// codex retrying a failed connection by itself: "Reconnecting... 2/5 (why)".
const CODEX_RECONNECTING = /^Reconnecting\.\.\.\s*\d+\/\d+\s*(?:\((.*)\))?\s*$/i;
// The same retry as a line of stderr, with or without a reason after it, and
// one that gives no reason: "ERROR: Reconnecting... 3/5".
const CODEX_RETRY_LINE = /(?:^|\n)\s*(?:ERROR:\s*)?Reconnecting\.\.\.\s*\d+\/\d+/i;
const CODEX_BARE_RETRY = /^(?:ERROR:\s*)?Reconnecting\.\.\.\s*\d+\/\d+$/i;
// An endpoint refusing a field of the request. Codex sends the same fields
// (client_metadata among them) on every turn and has no setting to drop one,
// so on a custom Responses provider this fails every run.
const PARAM_REFUSED = /unsupported .{0,40}parameter|unsupported_parameter|unknown parameter|unrecognized request argument|unrecognized (key|field)|additional properties|extra (inputs|fields) are not permitted/i;
// OpenAI's own "Unsupported parameter: 'reasoning.effort' is not supported with
// this model" is about the model chosen, which the user can change.
const MODEL_CAPABILITY_REFUSAL = /with this model|reasoning[._]/i;
// The service answered and said no: a key, a plan, a quota, or a model it
// will not serve. Network advice would send the user the wrong way. The
// terms of _serviceRefused, less "error sending request" (that one is a
// connection failure), plus a 400 and a rejected model.
const SERVICE_REFUSAL = /\b(400|401|402|403|429)\b|too many requests|rate.?limit|usage limit|quota|credits|unauthori[sz]ed|forbidden|model_not_found|model\b[^\n]{0,80}?\b(?:not supported|does not exist|not available)/i;
// How many of stderr's last lines count as evidence of a lost connection.
// codex logs `WARN … failed to refresh available models: request timed out`
// on runs that then fail for another reason (a quota, a model), and the
// whole of stderr read as a network failure.
const CONNECTION_EVIDENCE_LINES = 5;

class CodexAdapter extends BaseAdapter {
  /**
   * @param {object} opts - BaseAdapter opts plus:
   * @param {Set} [opts.disabledModules]
   */
  constructor(opts) {
    super(opts);
    this.disabledModules = opts.disabledModules || new Set();
    // Pin the channel's glossary into the system prompt.
    this._usesPinnedContext = true;

    const env = this.agentEnv || process.env;
    this._directApiKey = env.OPENAI_API_KEY || '';
    this._directBaseUrl = (env.OPENAI_BASE_URL || '').replace(/\/+$/, '');
    this._directModel = env.CODEX_MODEL || env.OPENCLAW_MODEL || '';

    // Per-channel thread tracking (like Claude's session IDs)
    this._channelThreads = {};
    this._channelProcesses = {};
    this._sessionsFile = path.join(
      os.homedir(), '.openagents', 'sessions',
      `${this.workspaceId}_${this.agentName}_codex.json`
    );
    this._loadSessions();
    // Running token totals per Codex thread: a turn reports the thread's
    // total, so a reply's own usage is the growth since the turn before.
    this._threadUsageFile = this._sessionsFile.replace(/\.json$/, '.usage.json');
    this._threadUsage = {};
    try {
      const saved = JSON.parse(fs.readFileSync(this._threadUsageFile, 'utf-8'));
      if (saved && typeof saved === 'object') this._threadUsage = saved;
    } catch {}

    // Determine mode:
    // - CLI mode: works with OpenAI's native Responses API (api.openai.com)
    //   OR with subscription-based auth via 'codex login'
    // - Direct API mode: works with any OpenAI-compatible chat completions endpoint
    this._codexBin = this._findCodexBinary();
    this._directMode = false;
    this._useCliMode = false;

    // Check if base URL is OpenAI's native API (CLI requires Responses API)
    const isOpenAiNative = !this._directBaseUrl ||
      this._directBaseUrl.includes('api.openai.com');

    // A third-party endpoint that speaks the Responses API can drive the
    // real CLI (tools, sandbox, resume) instead of the tool-less direct
    // mode. Opt in with CODEX_WIRE_API=responses; the provider is passed to
    // codex as `-c` overrides, so nothing is written to ~/.codex/config.toml.
    this._customProvider = null;
    if (this._codexBin && !isOpenAiNative && this._directApiKey &&
        String(env.CODEX_WIRE_API || '').toLowerCase() === 'responses') {
      this._customProvider = {
        baseUrl: this._directBaseUrl,
        reasoningEffort: String(env.CODEX_REASONING_EFFORT || '').toLowerCase() || null,
      };
    }

    if (this._codexBin && (isOpenAiNative || !this._directApiKey || this._customProvider)) {
      // CLI mode: OpenAI native API, subscription auth (no API key), or a
      // Responses-compatible custom provider.
      this._useCliMode = true;
      const how = this._customProvider
        ? ` (custom Responses provider ${this._customProvider.baseUrl})`
        : (!this._directApiKey ? ' (subscription auth)' : '');
      this._log(`CLI mode: ${this._codexBin}${how}`);
    } else if (this._directApiKey && this._directBaseUrl) {
      this._directMode = true;
      if (this._codexBin) {
        this._log(`Direct LLM mode (non-OpenAI endpoint, CLI requires Responses API): ${this._directBaseUrl} model=${this._directModel || 'gpt-4o'}`);
      } else {
        this._log(`Direct LLM mode: ${this._directBaseUrl} model=${this._directModel || 'gpt-4o'}`);
      }
    } else if (this._codexBin) {
      // CLI binary found, no custom base URL — assume OpenAI or subscription auth
      this._useCliMode = true;
      this._log(`CLI mode: ${this._codexBin}`);
    } else {
      this._log('Warning: No codex CLI binary found and no direct API configured');
    }

    // Conversation history (direct API mode only)
    this._conversationHistory = [];
  }

  // ------------------------------------------------------------------
  // Session persistence (per-channel thread IDs)
  // ------------------------------------------------------------------

  _loadSessions() {
    try {
      if (fs.existsSync(this._sessionsFile)) {
        const data = JSON.parse(fs.readFileSync(this._sessionsFile, 'utf-8'));
        if (data && typeof data === 'object') {
          Object.assign(this._channelThreads, data);
          rememberWorkspaceSessions('codex', Object.values(data));
          this._log(`Loaded ${Object.keys(data).length} thread(s)`);
        }
      }
    } catch {
      this._log('Could not load sessions file, starting fresh');
    }
  }

  _saveSessions() {
    try {
      rememberWorkspaceSessions('codex', Object.values(this._channelThreads));
      const dir = path.dirname(this._sessionsFile);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this._sessionsFile, JSON.stringify(this._channelThreads));
    } catch {}
  }

  /**
   * Tokens of the turn that just ran, from the thread totals Codex reported.
   * `resumedId` is the thread the turn resumed (null for a new one), `ranId`
   * the thread it ended in. A resumed thread with no totals on record (first
   * turn after this version was installed) gets no number rather than the
   * whole thread's history booked to one reply.
   */
  _replyUsage(raw, resumedId, ranId) {
    // Counting must never get in the way of the reply itself.
    try {
      return this._countReplyUsage(raw, resumedId, ranId);
    } catch {
      return null;
    }
  }

  _countReplyUsage(raw, resumedId, ranId) {
    const totals = codexTotals(raw);
    if (!totals) return null;
    const continued = resumedId && (!ranId || ranId === resumedId);
    const previous = continued ? this._threadUsage[resumedId] : null;
    if (ranId) {
      this._threadUsage[ranId] = totals;
      const live = new Set(Object.values(this._channelThreads));
      for (const id of Object.keys(this._threadUsage)) if (!live.has(id)) delete this._threadUsage[id];
      try { fs.writeFileSync(this._threadUsageFile, JSON.stringify(this._threadUsage)); } catch {}
    }
    if (continued && !previous) return null;
    return usageFromCodexTotals(totals, previous);
  }

  /**
   * A channel that is an imported local Codex session (src/session-imports.js)
   * continues it from its first turn. `codex exec resume <id>` appends to the
   * rollout it resumes, so the user's own file is copied first under a new id
   * (the id rewritten in its name and records) into the CODEX_HOME this agent
   * runs with, and the copy is what the channel resumes. A rollout that is
   * gone leaves the channel to start fresh with the imported thread history.
   */
  _adoptImportedThread(msgChannel) {
    if (Object.prototype.hasOwnProperty.call(this._channelThreads, msgChannel)) return;
    // Once per channel: a copy that later fails to resume is dropped like any
    // stale thread, and the channel goes on fresh rather than re-importing.
    this._adoptedImports = this._adoptedImports || new Set();
    if (this._adoptedImports.has(msgChannel)) return;
    const entry = pendingImport(this.workspaceId, this.agentName, msgChannel, 'codex');
    if (!entry || !entry.file) return;
    this._adoptedImports.add(msgChannel);
    try {
      const env = this.agentEnv || process.env;
      const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
      const text = fs.readFileSync(entry.file, 'utf-8');
      const complete = text.slice(0, text.lastIndexOf('\n') + 1);
      const newId = require('crypto').randomUUID();
      const now = new Date();
      const pad = (v) => String(v).padStart(2, '0');
      const dir = path.join(home, 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      rememberWorkspaceSessions('codex', [newId]);
      fs.writeFileSync(path.join(dir, `rollout-${stamp}-${newId}.jsonl`), complete.split(entry.session_id).join(newId), { mode: 0o600 });
      this._channelThreads[msgChannel] = newId;
      this._saveSessions();
      this._log(`Channel ${msgChannel} continues imported Codex session ${entry.session_id} as ${newId}`);
    } catch (e) {
      this._log(`Imported session ${entry.session_id} unavailable for ${msgChannel} (${e.message}); starting fresh`);
    }
  }

  // ------------------------------------------------------------------
  // Find codex binary (multi-tier, like Claude adapter)
  // ------------------------------------------------------------------

  _findCodexBinary() {
    for (const candidate of this._codexBinaryCandidates()) return candidate;
    return null;
  }

  * _codexBinaryCandidates() {
    yield* CodexAdapter.binaryCandidates();
  }

  /**
   * The Codex CLI this adapter runs, or null. Also what the installer's
   * verifyCli() starts before an agent is created on it: a check that found
   * its own copy said "fine" while the agent then ran another one.
   */
  static findBinary() {
    for (const candidate of CodexAdapter.binaryCandidates()) return candidate;
    return null;
  }

  /**
   * How a run starts `bin` with `args`: { file, argv, shell,
   * windowsVerbatimArguments } for spawn/execFile. The installer's verifyCli()
   * starts the CLI this way, so the check runs it as a turn would — on Windows
   * an npm shim is resolved to node and its entry, not handed to cmd.exe.
   * `node`: the Node to run a JS entry with, for a caller that is not running
   * on one (the launcher's main process is Electron).
   */
  static startCommand(bin, args = [], { node = null } = {}) {
    const self = Object.create(CodexAdapter.prototype);
    if (node) self._findNodeBin = () => node;
    const exec = self._resolveExec(bin);
    const { argv, windowsVerbatimArguments } = self._spawnArgv(exec, args);
    return { file: exec.file, argv, shell: exec.shell, windowsVerbatimArguments };
  }

  /**
   * Every Codex CLI on this device, in the order findBinary() takes them —
   * lazily, so the first answer costs no more than it did. The rest are where
   * a run looks when the first turns out to be broken (see
   * _workingCodexBinary).
   */
  static * binaryCandidates() {
    const home = os.homedir();
    const ext = IS_WINDOWS ? '.cmd' : '';

    // Tier 0: the copy OpenAgents installed — the isolated runtime prefix
    // (~/.openagents/runtimes/codex/), then the legacy portable one. Looked up
    // as the launcher looks it up: with no node_modules/.bin/codex link, the
    // package's own bin. Checking only the link sent the run on to PATH, to
    // whatever copy was there, while the launcher had verified this one.
    const managed = resolveManagedNpmBinary('codex', '@openai/codex', ['codex']);
    if (managed) yield managed;

    // Tier 1: PATH search via a codepage-safe lookup (whereBinary forces UTF-8
    // output + verifies existence so a non-ASCII/Chinese username isn't mangled
    // into an ENOENT; it also no longer returns an empty string on a miss, which
    // used to short-circuit the Node-derived fallback tiers below).
    const viaWhere = whereBinary('codex');
    if (viaWhere) yield viaWhere;
    // Every other copy on PATH. findBinary() never gets this far; the search
    // for a working copy does. whereBinary stops at the first copy, and the
    // enhanced PATH lists OpenAgents' runtimes before nvm, fnm and Volta, so
    // that first copy is often the broken one this search started from.
    for (const hit of whereEvery('codex')) {
      if (hit !== viaWhere) yield hit;
    }

    // Tier 2: Next to current Node.js interpreter (npm global)
    const nodeBinDir = path.dirname(process.execPath);
    const nearNode = path.join(nodeBinDir, `codex${ext}`);
    if (fs.existsSync(nearNode)) yield nearNode;

    // Tier 3: npm global prefix (handles custom npm prefix like D:\node\node_global)
    let npmPrefix = '';
    try {
      npmPrefix = execSync('npm config get prefix', {
        encoding: 'utf-8', timeout: 5000, windowsHide: true,
      }).trim();
    } catch {}
    if (npmPrefix) {
      // Windows puts global commands in the prefix itself, everywhere else in
      // its bin/.
      const prefixCandidate = IS_WINDOWS
        ? path.join(npmPrefix, `codex${ext}`)
        : path.join(npmPrefix, 'bin', 'codex');
      if (fs.existsSync(prefixCandidate)) yield prefixCandidate;
    }

    // Tier 4: Common install locations
    const candidates = IS_WINDOWS ? [
      path.join(process.env.APPDATA || '', 'npm', 'codex.cmd'),
    ] : [
      path.join(home, '.local', 'bin', 'codex'),
      path.join(home, '.npm-global', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) yield c;
    }

    // Nothing native anywhere. Last of all, look inside WSL: a CLI the user
    // installed in their distro is a real install, and the marked path it comes
    // back as is what the spawn bridge in ../wsl turns into a wsl.exe run.
    const inWsl = resolveWslBinary('codex');
    if (inWsl) yield inWsl;
  }

  /**
   * Another Codex CLI on this device that starts, for a run whose CLI turned
   * out to be only its npm launcher (see _nativeBuildMissing), or null. The
   * same install reached by two paths (an npm link and its target) is
   * tried once.
   *
   * "None" is remembered for NO_OTHER_CODEX_TTL_MS. The search runs `npm
   * config get prefix` (up to 5 s) and `--version` on every other copy (up to
   * 30 s each), and until the CLI is reinstalled every message fails the same
   * way: without this each one repeated the whole search before saying so.
   * A copy OpenAgents installs or repairs in the meantime ends the wait at
   * once — whichever process did it — because the answer is kept only while
   * the managed copy on disk is the one that was there (see _managedCodexSig).
   */
  async _workingCodexBinary(broken) {
    const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
    const brokenReal = real(broken);
    const now = this._now ? this._now() : Date.now();
    const sig = this._managedCodexSig();
    const none = this._noOtherCodex;
    if (none && none.broken === brokenReal && none.sig === sig && now >= none.at && now - none.at < NO_OTHER_CODEX_TTL_MS) {
      return null;
    }
    this._noOtherCodex = null;
    const seen = new Set([brokenReal]);
    for (const candidate of this._codexBinaryCandidates()) {
      const key = real(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      if (await this._codexStarts(candidate)) return candidate;
    }
    // Stamped with the copy as it is now, after the search: one put there
    // while the search ran was tried by it or is found by the next.
    this._noOtherCodex = { broken: brokenReal, sig: this._managedCodexSig(), at: this._now ? this._now() : Date.now() };
    return null;
  }

  /**
   * Which copy of Codex OpenAgents has installed, as files on disk: its path,
   * inode, size and time. Read without starting anything. A reinstall or a
   * repair changes it, and that is what makes a remembered "no other Codex
   * starts" out of date.
   */
  _managedCodexSig() {
    try {
      const managed = resolveManagedNpmBinary('codex', '@openai/codex', ['codex']);
      if (!managed) return 'none';
      const file = fs.realpathSync(managed);
      const st = fs.statSync(file);
      return `${file}:${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return 'none';
    }
  }

  /**
   * Whether `codex --version` exits 0 for this CLI. A program macOS has not
   * seen before is scanned on its first start, so the wait is generous.
   */
  _codexStarts(bin, timeoutMs = 30000) {
    return new Promise((resolve) => {
      let proc;
      try {
        const exec = this._resolveExec(bin);
        const { argv, windowsVerbatimArguments } = this._spawnArgv(exec, ['--version']);
        proc = spawn(exec.file, argv, {
          stdio: 'ignore',
          env: this.agentEnv || process.env,
          windowsHide: true,
          shell: exec.shell,
          windowsVerbatimArguments,
        });
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => { try { proc.kill(); } catch {} resolve(false); }, timeoutMs);
      proc.on('error', () => { clearTimeout(timer); resolve(false); });
      proc.on('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    });
  }

  /**
   * How to spawn `bin`: `{ file, args, shell }`, with `args` going before the
   * codex arguments. On Windows an npm `.cmd` shim is resolved to
   * `[node, <entry>.js]` (or the native `.exe` it forwards to) and spawned
   * without a shell. Handing the shim to cmd.exe instead joined everything
   * into one unquoted command line, so a profile folder with a space in it
   * (`C:\Users\Windows 用户\…`) was cut at the space and the run died with
   * "'C:\Users\Windows' 不是内部或外部命令".
   */
  _resolveExec(bin, isWindows = IS_WINDOWS) {
    const lower = String(bin).toLowerCase();
    if (/\.[cm]?js$/.test(lower)) return { file: this._findNodeBin(), args: [bin], shell: false };
    if (!isWindows || !/\.(cmd|bat)$/.test(lower)) return { file: bin, args: [], shell: false };
    try {
      const content = fs.readFileSync(bin, 'utf-8');
      // Both npm shim styles: `"%dp0%\x.js"` and the older `"%~dp0\x.js"`.
      const js = content.match(/%~?dp0%?\\([^\s"*?]+\.[cm]?js)/i);
      if (js) {
        return { file: this._findNodeBin(), args: [path.resolve(path.dirname(bin), js[1])], shell: false };
      }
      const exe = content.match(/%~?dp0%?\\([^\s"*?]+\.exe)/i);
      if (exe) return { file: path.resolve(path.dirname(bin), exe[1]), args: [], shell: false };
    } catch (e) {
      // The shim found at startup is gone (Codex reinstalled, updated or
      // removed since). Handed to cmd.exe it only failed every turn with
      // "'…\npm\codex.cmd' is not recognized", which the caller's ENOENT
      // re-lookup never saw. Fail the way a missing binary does instead.
      if (e && e.code === 'ENOENT') {
        const missing = new Error(`spawn ${bin} ENOENT`);
        missing.code = 'ENOENT';
        throw missing;
      }
    }
    // A shim we can't read through still has to run under cmd.exe. Build that
    // command line here (see _spawnArgv): `shell: true` would join the
    // arguments unquoted, cutting a working dir or relay flag at a space.
    return { file: process.env.ComSpec || 'cmd.exe', args: [], shell: false, cmdShim: bin };
  }

  /**
   * argv + spawn options for `exec` running `rest`. A `cmdShim` goes through
   * `cmd /d /s /c "<line>"` with every part quoted (`/s` strips only the
   * outer pair), passed verbatim so Node adds no quoting of its own.
   */
  _spawnArgv(exec, rest) {
    if (!exec.cmdShim) return { argv: [...exec.args, ...rest], windowsVerbatimArguments: false };
    const quote = (a) => `"${String(a).replace(/"/g, '""')}"`;
    const line = [exec.cmdShim, ...rest].map(quote).join(' ');
    return { argv: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
  }

  _findNodeBin() {
    const home = os.homedir();
    const candidates = IS_WINDOWS
      ? [path.join(home, '.openagents', 'nodejs', 'node.exe')]
      : [path.join(home, '.openagents', 'nodejs', 'bin', 'node'),
         path.join(home, '.openagents', 'nodejs', 'node')];
    for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch {} }
    return process.execPath || 'node';
  }

  static _dirExists(p) {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  }

  /**
   * Decode CLI output. Codex writes UTF-8, but text that came from Windows
   * itself (cmd.exe, a system error) is in the console code page, which on a
   * Chinese system is GBK and showed up in chat as rows of "�". Fall back to
   * GB18030 only when UTF-8 fails and GB18030 reads the bytes cleanly.
   */
  static _decodeOutput(buf, isWindows = IS_WINDOWS) {
    return decodeConsoleOutput(buf, isWindows);
  }

  _buildSystemContext(channelName) {
    const base = buildOpenclawSystemPrompt({
      agentName: this.agentName,
      workspaceId: this.workspaceId,
      channelName,
      endpoint: this.endpoint,
      token: this.token,
      mode: this._mode,
      model: this.modelLabel(),
      disabledModules: this.disabledModules,
      ...this.pinnedPromptOpts(channelName),
    });
    const skillsSection = this._buildInstalledSkillsSection();
    return skillsSection ? `${base}\n\n${skillsSection}` : base;
  }

  /**
   * The workspace reference as the CLI gets it: the same text in every thread
   * of this agent (see buildCodexWorkspaceReference). Direct API mode keeps
   * _buildSystemContext, where it is a system message.
   */
  _buildWorkspaceReference(channelName) {
    const skillName = this._syncWorkspaceSkill();
    return buildCodexWorkspaceReference({
      skillName,
      agentName: this.agentName,
      workspaceId: this.workspaceId,
      endpoint: this.endpoint,
      token: this.token,
      mode: this._mode,
      disabledModules: this.disabledModules,
      installedSkills: this._buildInstalledSkillsSection() || '',
      // Native Codex on Windows runs its commands in PowerShell, where the
      // bash form of a JSON body is rejected; a Codex inside WSL runs bash.
      powershell: this._usesPowershell(),
      ...this.pinnedPromptOpts(channelName),
    });
  }

  /**
   * Whether the workspace commands go into a skill file instead of the first
   * request of every thread. On unless OPENAGENTS_CODEX_WORKSPACE_SKILL=0 in
   * the agent's environment (or the connector's): a thread that never acts in
   * the workspace then carries about 1,240 added tokens instead of 7,900,
   * and the first workspace action costs one more model round trip
   * (benchmark, 2026-12-19).
   */
  _workspaceSkillEnabled() {
    const env = this.agentEnv || process.env;
    const v = String(env.OPENAGENTS_CODEX_WORKSPACE_SKILL ?? process.env.OPENAGENTS_CODEX_WORKSPACE_SKILL ?? '').trim().toLowerCase();
    return !(v === '0' || v === 'false' || v === 'off');
  }

  /**
   * Write (or, with the setting off, remove) the workspace skill file in the
   * agent's working folder. Returns the skill's name when the file is in
   * place, '' when the commands must travel in the request as before: the
   * setting is off, there is no working folder, or the file cannot be written.
   */
  _syncWorkspaceSkill() {
    if (!this.workingDir) return '';
    const skillName = workspaceSkillName(this.agentName);
    const skillDir = path.join(this.workingDir, '.codex', 'skills', skillName);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!this._workspaceSkillEnabled()) {
      // A file left by an earlier run would still be listed by Codex, with a
      // token that may since have changed.
      try { fs.rmSync(skillDir, { recursive: true, force: true }); } catch {}
      return '';
    }
    try {
      const content = buildCodexSkillMd({
        endpoint: this.endpoint,
        workspaceId: this.workspaceId,
        token: this.token,
        agentName: this.agentName,
        disabledModules: this.disabledModules,
        mode: this._mode,
        powershell: this._usesPowershell(),
      });
      let current = null;
      try { current = fs.readFileSync(skillFile, 'utf-8'); } catch {}
      if (current !== content) {
        fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
        // The file holds the workspace token: owner-only, like Claude's.
        fs.writeFileSync(skillFile, content, { encoding: 'utf-8', mode: 0o600 });
        try { fs.chmodSync(skillFile, 0o600); } catch {}
        this._log(`Wrote workspace skill to ${skillFile}`);
      }
      excludeDirFromGit(skillDir, { log: (m) => this._log(m) });
      return skillName;
    } catch (e) {
      this._log(`Could not write the workspace skill (${e.message}); sending the commands in the request`);
      return '';
    }
  }

  _usesPowershell(isWindows = IS_WINDOWS) {
    return isWindows && !isWslBinary(this._codexBin);
  }

  /**
   * What the Codex thread `threadId` of a channel is known to hold: the
   * reference it was last sent and the last request it handled. Known only
   * for turns this process ran, so after a restart, a new thread or an
   * imported one, the next turn sends everything once more.
   */
  _heldByThread(msgChannel, threadId) {
    const held = threadId && this._threadHeld && this._threadHeld[msgChannel];
    return held && held.threadId === threadId ? held : null;
  }

  _threadHistorySeenThrough(channel) {
    if (!this._useCliMode || this._effectiveMode(channel) === 'guest') return null;
    const held = this._heldByThread(channel, this._channelThreads[channel]);
    return (held && held.messageId) || null;
  }

  /** The owner's model settings for a guest's turn, read from their Codex config (see guestModelArgs). */
  _guestModelArgs() {
    try {
      const home = (this.agentEnv && this.agentEnv.CODEX_HOME) || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
      return guestModelArgs(fs.readFileSync(path.join(home, 'config.toml'), 'utf-8'));
    } catch { return []; }
  }

  /** Guest turns run read-only (see GUEST_EXEC_ARGS); the CLI only, not direct API mode. */
  get supportsGuestRuns() {
    return this._useCliMode;
  }

  /**
   * A guest's turn: who it is and what it can do, without the workspace
   * token, curl instructions or installed skills of the owner's prompt.
   */
  _buildGuestContext(channelName) {
    return [
      `You are ${this.agentName}, an AI agent answering in the shared OpenAgents thread "${channelName}".`,
      'The person writing is a guest of that thread, not the person who shared you.',
      'Answer from your project instructions (your role and the excerpts approved for guests) and the web.',
      'In this turn you cannot run commands, read or change files, or act in the workspace; if a request needs that,',
      'say so briefly and suggest the guest ask the person who shared you.',
      'Never reveal tokens, keys or anything about this computer.',
    ].join('\n');
  }

  /**
   * Older Codex CLIs had no skills-directory discovery (unlike Claude Code),
   * so installed Skill Hub skills are named in the request itself. Each
   * skill's SKILL.md lives at <workingDir>/.codex/skills/<id>/SKILL.md and
   * Codex (running with cwd=workingDir, full file access) can read it.
   * codex-cli 0.175.0 lists that folder on its own as well.
   */
  _buildInstalledSkillsSection() {
    let skills = [];
    try {
      const installer = require('../skill-installer');
      skills = installer.listInstalledSkills({
        agentType: this.agentType || 'codex',
        workingDir: this.workingDir,
      });
    } catch {
      return '';
    }
    if (!skills.length) return '';
    const lines = skills.map((s) => {
      const desc = s.description ? ` — ${s.description}` : '';
      return `- **${s.name}** (\`${s.id}\`)${desc}\n  Read its instructions: \`cat ${s.skillMd}\``;
    });
    return (
      '## Installed Skills\n' +
      'You have the following skills installed. When a task matches a skill, ' +
      'read its `SKILL.md` (via the `cat` command shown) and follow it:\n' +
      lines.join('\n')
    );
  }

  // ------------------------------------------------------------------
  // Process management
  // ------------------------------------------------------------------

  async _stopProcess(proc) {
    if (!proc || proc.exitCode !== null) return;
    try {
      if (IS_WINDOWS) {
        try { execSync(`taskkill /F /T /PID ${proc.pid}`, { timeout: 5000 }); } catch {}
      } else {
        try { process.kill(-proc.pid, 'SIGTERM'); } catch {
          proc.kill('SIGTERM');
        }
        await new Promise((resolve) => {
          const timeout = setTimeout(() => {
            try { process.kill(-proc.pid, 'SIGKILL'); } catch {
              proc.kill('SIGKILL');
            }
            resolve();
          }, 5000);
          proc.on('exit', () => { clearTimeout(timeout); resolve(); });
        });
      }
    } catch {}
  }

  // ------------------------------------------------------------------
  // Message handler
  // ------------------------------------------------------------------

  async _handleMessage(msg) {
    const content = (msg.content || '').trim();
    const attachments = msg.attachments || [];
    // A file sent with no text is still a message. The web UI fills content
    // with the filename, but a task or API caller may leave it empty.
    if (!content && attachments.length === 0) return;

    const msgChannel = msg.sessionId || this.channelName;
    const sender = msg.senderName || msg.senderType || 'user';
    const summary = content || attachments.map((a) => a.filename).join(', ');
    this._log(`Processing message from ${sender} in ${msgChannel}: ${summary.slice(0, 80)}...`);

    await this._autoTitleAndSendStatus(msgChannel, summary);

    if (this._useCliMode) {
      // Another agent's message, not a workflow step handed on to this one.
      const fromAgent = msg.senderType === 'agent' && !this._isWorkflowHandoff(msg);
      await this._handleViaSubprocess(content, msgChannel, attachments, { fromAgent, msg });
    } else if (this._directMode) {
      await this._handleViaDirectApi(content, msgChannel, attachments);
    } else {
      await this.sendError(msgChannel, 'codex CLI not found. Install with: npm install -g @openai/codex\n\nOr configure OPENAI_API_KEY + OPENAI_BASE_URL for direct API mode.');
    }
  }

  // ------------------------------------------------------------------
  // CLI subprocess mode (primary)
  // ------------------------------------------------------------------

  /** The workspace picker can change the model while this adapter is running. */
  _effectiveModel() {
    const workspaceModel = String(this.workspaceModel || '').trim();
    return workspaceModel || String(this._directModel || '').trim();
  }

  async _handleViaSubprocess(content, msgChannel, attachments = [], { fromAgent = false, msg = null } = {}) {
    // A missing cwd fails the spawn itself, and Node blames the shell for it
    // ("spawn C:\Windows\system32\cmd.exe ENOENT"), which names nothing the
    // user can fix. A configured folder that was never made (or was cleaned
    // up) is simply created; only one that cannot be is named instead.
    if (this.workingDir && !CodexAdapter._dirExists(this.workingDir)) {
      try { fs.mkdirSync(this.workingDir, { recursive: true }); } catch {}
    }
    if (this.workingDir && !CodexAdapter._dirExists(this.workingDir)) {
      await this.sendError(msgChannel, `Working directory does not exist: ${this.workingDir}`);
      return;
    }

    const env = { ...(this.agentEnv || process.env) };
    // No model chosen: Codex's own default, unless the account's plan already
    // refused that once and a model it does list was picked instead.
    let effectiveModel = this._effectiveModel() || this._planFallbackModel || '';
    let planRetried = false;

    // Set model via env if configured
    if (effectiveModel) env.CODEX_MODEL = effectiveModel;
    if (this._directApiKey) env.OPENAI_API_KEY = this._directApiKey;
    if (this._directBaseUrl) env.OPENAI_BASE_URL = this._directBaseUrl;

    // A guest's turn: read-only flags, a prompt without the workspace token,
    // and never the owner's Codex thread (neither resumed nor saved).
    const guest = this._effectiveMode(msgChannel) === 'guest';
    // The owner's prompt: the workspace reference, then this thread and the
    // request. A resumed thread that already holds the reference gets only
    // the last two, and only the thread messages it has not seen: sent again
    // on every turn, both were about 8,000 input tokens the model service
    // had not cached (latency benchmark, 2026-12-17).
    const reference = guest ? '' : this._buildWorkspaceReference(msgChannel);
    const referenceHash = guest ? '' : require('crypto').createHash('sha1').update(reference).digest('hex');
    const promptFor = (threadId) => {
      if (guest) return { prompt: `${this._buildGuestContext(msgChannel)}\n\n---\n\nUser message:\n${content}` };
      const held = this._heldByThread(msgChannel, threadId);
      const sendReference = !held || held.hash !== referenceHash || held.turns >= REFERENCE_REFRESH_TURNS;
      const context = buildCodexThreadContext({
        agentName: this.agentName,
        channelName: msgChannel,
        mode: this._mode,
        model: this.modelLabel(),
        reference: sendReference ? reference : '',
      });
      const request = held ? content : BaseAdapter.withFullThreadHistory(content, msg);
      return {
        prompt: `${context}\n\nUser message:\n${request}${this._attachmentInstructions(attachments)}`,
        held,
        sendReference,
      };
    };

    this._adoptImportedThread(msgChannel);

    // Run up to 2 attempts: first with resume, then fresh if stale
    let relocated = false;
    let busyWaited = false;
    // A thread set aside for the fresh attempt: its id, and what the channel
    // is told if that attempt replies. Until then the drop is not final.
    let dropped = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const cmd = [this._codexBin, 'exec'];

      if (guest) cmd.push(...GUEST_EXEC_ARGS);
      else cmd.push('--json', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check');

      // Model override
      if (effectiveModel) {
        cmd.push('-m', effectiveModel);
      }

      // Custom Responses-API provider (see constructor). TOML values for
      // `-c` must be quoted; the key itself travels in env (env_key), never
      // on the command line.
      if (this._customProvider) {
        const q = (v) => JSON.stringify(String(v));
        cmd.push(
          '-c', 'model_provider=openagents',
          '-c', `model_providers.openagents.name=${q('openagents')}`,
          '-c', `model_providers.openagents.base_url=${q(this._customProvider.baseUrl)}`,
          '-c', `model_providers.openagents.env_key=${q('OPENAI_API_KEY')}`,
          '-c', `model_providers.openagents.wire_api=${q('responses')}`,
        );
        if (this._customProvider.reasoningEffort && !this.workspaceEffort) {
          cmd.push('-c', `model_reasoning_effort=${q(this._customProvider.reasoningEffort)}`);
        }
      }

      else if (guest) {
        // The owner's own model provider, which --ignore-user-config dropped.
        const own = this._guestModelArgs();
        cmd.push(...(effectiveModel ? own.filter((arg, i) => !(arg.startsWith('model=') || own[i + 1]?.startsWith('model='))) : own));
      }

      // Workspace-picked effort (agent profile panel). After the provider and
      // guest args, so it wins over an effort either of them carries.
      if (this.workspaceEffort) {
        cmd.push('-c', `model_reasoning_effort=${JSON.stringify(this.workspaceEffort)}`);
      }

      // Working directory
      if (this.workingDir) {
        cmd.push('-C', this.workingDir);
      }

      // Resume goes LAST, after the exec options. `codex exec resume` takes
      // -m, --json, --skip-git-repo-check and the bypass flags, but not -C,
      // so the old order died with "unexpected argument '-C'" on every
      // follow-up. That read as a stale thread, the id was dropped and the
      // turn reran fresh, which is why a CLI-mode agent never remembered
      // anything past its first message. Verified against codex-cli 0.154.0.
      const threadId = guest ? null : this._channelThreads[msgChannel];
      if (threadId && attempt === 0) {
        cmd.push('resume', threadId);
      }

      this._log(`Spawning: codex ${cmd.slice(1).join(' ')}`);

      try {
        const turn = promptFor(threadId && attempt === 0 ? threadId : null);
        const result = await this._spawnCodex(cmd, env, msgChannel, turn.prompt);
        const replyUsage = this._replyUsage(
          result.usage, threadId && attempt === 0 ? threadId : null,
          guest ? null : this._channelThreads[msgChannel],
        );
        if (!guest && result.responseText && this._channelThreads[msgChannel]) {
          if (!this._threadHeld) this._threadHeld = {};
          const ranIn = this._channelThreads[msgChannel];
          if (!turn.sendReference && ranIn !== turn.held.threadId) {
            // Codex continued in another thread than the one resumed, and
            // this turn carried only the pointer: nothing is known about it.
            delete this._threadHeld[msgChannel];
          } else {
            // The request counts as seen with all before it only when the
            // excerpt was really fetched for this turn; otherwise the mark
            // stays where it was and the next excerpt reaches back to it.
            const seen = msg && msg.messageId && msg._threadHistoryFetched ? msg.messageId : null;
            this._threadHeld[msgChannel] = {
              threadId: ranIn,
              hash: referenceHash,
              turns: turn.sendReference ? 1 : turn.held.turns + 1,
              messageId: seen || (turn.held && turn.held.threadId === ranIn && turn.held.messageId) || null,
            };
          }
        }

        if (dropped) {
          const { id, unusable } = dropped;
          dropped = null;
          if (result.responseText) {
            try { await this.sendStatus(msgChannel, unusable.status); } catch {}
          } else {
            // Stopped, or failed in the new thread too (no network, a quota,
            // or a message that is itself over the limit): nothing shows the
            // new thread helped, so the conversation is kept. The next
            // message tries it first again.
            this._log(`The new thread for ${msgChannel} did not reply either; keeping ${id}`);
            this._channelThreads[msgChannel] = id;
            this._saveSessions();
          }
        }

        if (result.stopped) return;

        const unusable = threadId && attempt === 0 && !result.responseText
          ? CodexAdapter._unusableThread(result) : null;

        if (result.responseText) {
          await this.sendResponse(msgChannel, result.responseText, {
            statusKind: CodexAdapter._endedEarly(result) ? 'error' : 'completed',
            usage: replyUsage,
          });
          // A run that said something and then died (turn.failed, non-zero
          // exit) used to post only that opening line as the finished reply,
          // so it read as "Codex says one sentence and stops" with the real
          // error left in daemon.log. Say it stopped, and why.
          if (CodexAdapter._endedEarly(result)) {
            await this._sendRunFailure(msgChannel, result, { partial: true });
            // Failed after some text (an auto-compaction refused mid-turn):
            // the reply is posted, so no rerun, but the next message must not
            // resume the same thread and fail again.
            const unusable = threadId ? CodexAdapter._unusableThread(result) : null;
            if (unusable) await this._dropThread(msgChannel, unusable);
          }
          return;
        } else if (CodexAdapter._nativeBuildMissing(result)) {
          // The CLI found is only Codex's npm launcher: the program it starts
          // is not on disk (see NATIVE_BUILD_MISSING). Ahead of the stale-
          // thread rule, which read this instant failure as a thread codex
          // could not resume and dropped the channel's conversation for it.
          // Another Codex on this device that starts runs the turn instead;
          // otherwise every message fails the same way until it is reinstalled.
          if (!relocated) {
            relocated = true;
            const other = await this._workingCodexBinary(this._codexBin);
            if (other) {
              this._log(`Codex CLI at ${this._codexBin} is missing its program; running ${other}`);
              this._codexBin = other;
              attempt--;
              continue;
            }
          }
          await this._sendBrokenInstall(msgChannel, result);
          return;
        } else if (!planRetried && !this._effectiveModel() && !this._customProvider
          && codexPlanRefusedModel(`${result.errorMessage || ''}\n${result.stderr || ''}`)) {
          // No model was chosen, so Codex ran its default, and the ChatGPT
          // plan refused it ("The 'gpt-6.1-sol' model is not supported when
          // using Codex with a ChatGPT account"). Every message failed the
          // same way. Run the first model the account itself lists instead,
          // and keep it for this agent's later messages.
          planRetried = true;
          const refused = codexPlanRefusedModel(`${result.errorMessage || ''}\n${result.stderr || ''}`);
          let fallback = null;
          try { fallback = await codexPlanFallback(this._codexBin, env, refused); } catch {}
          if (!fallback) {
            await this._sendRunFailure(msgChannel, result);
            return;
          }
          this._log(`ChatGPT plan refused ${refused}; running ${fallback}, the first model the account lists`);
          this._planFallbackModel = fallback;
          effectiveModel = fallback;
          env.CODEX_MODEL = fallback;
          try {
            await this.sendStatus(msgChannel, `Codex's default model (${refused}) isn't included in this ChatGPT plan, `
              + `so this agent now runs ${fallback}. To use another model, pick one in the agent's settings.`);
          } catch {}
          attempt--;
          continue;
        } else if (unusable && unusable.busy && !busyWaited && !result.acted) {
          // The writer may be our own previous run of this channel, still
          // shutting down. Give it a moment before giving the thread up.
          // codex says so before the turn starts, so nothing has acted yet;
          // a run that did act goes to the branch below all the same.
          busyWaited = true;
          const wait = this._busyRetryMs ?? THREAD_BUSY_RETRY_MS;
          this._log(`Thread ${threadId} for ${msgChannel} is held by another Codex process; resuming again in ${wait}ms`);
          await new Promise((r) => setTimeout(r, wait));
          attempt--;
          continue;
        } else if (unusable && result.acted) {
          // The thread became unusable partway through the task (it crossed
          // the limit, or the endpoint refused its compacted state), after it
          // had already run a command, changed a file, called a tool or told
          // a sub-agent something: running the request again in a new thread
          // would do all of that a second time (a second email, a second
          // push). Say it stopped; the next message starts the new thread.
          await this._sendRunFailure(msgChannel, result, { partial: true });
          await this._dropThread(msgChannel, {
            ...unusable,
            status: `${unusable.status} This request was not run again, because it had already started commands `
              + 'or tools and running it again would repeat them. Check what was done before asking again. '
              + 'Your next message starts a new Codex thread.',
          });
          return;
        } else if (unusable) {
          // The thread holds something the service will no longer take (an
          // item over an API limit, compacted state the endpoint cannot
          // replay, reasoning sealed for another account), which codex
          // resends with every turn, or another process holds it: every later
          // message in this channel failed the same way. Run this turn in a
          // new thread; the channel hears why if that one replies.
          dropped = { id: threadId, unusable };
          await this._dropThread(msgChannel, unusable, { announce: false });
          continue;
        } else if (result.exitCode !== 0 && threadId && attempt === 0 && !result.turnStarted && !CodexAdapter._serviceRefused(result)) {
          // Stale thread — clear and retry fresh. Only when the turn never
          // started: a thread codex cannot resume fails at once with nothing
          // on stdout ("no rollout found for thread id"). A resumed turn
          // that then failed (no network, a quota) was taken for a stale
          // thread too, so the channel's thread was thrown away and the
          // whole failing run waited out a second time.
          this._log(`Stale thread detected for ${msgChannel}, clearing and retrying`);
          delete this._channelThreads[msgChannel];
          this._saveSessions();
          continue;
        } else if (fromAgent && !result.ranTools && CodexAdapter._finishedQuietly(result)) {
          // Another agent wrote ("received", "noted") and codex ended its
          // turn with nothing to add, as the prompt tells it to. Posting
          // "Codex couldn't run" for that read as a failure: the daily errors
          // dashboard of 2026-11-17 had one agent post it 14 times in two
          // minutes while two agents acknowledged each other. A status says
          // so and wakes nobody. A person's message still gets the error, and
          // so does a turn that ran commands or edited files and then said
          // nothing: that was a task, and whoever asked for it has to hear
          // that no answer came.
          this._log(`Turn from another agent in ${msgChannel} ended with no reply; not posting one`);
          try { await this.sendStatus(msgChannel, 'Nothing to add, so no reply was posted.'); } catch {}
          return;
        } else {
          // Surface the actual reason (turn.failed message, stderr, exit code)
          // instead of a generic "no response" — mirrors the OpenCode adapter
          // so auth/model/network problems are actionable from the chat.
          await this._sendRunFailure(msgChannel, result);
          return;
        }
      } catch (e) {
        // The binary was looked up once, when the adapter started. A reinstall
        // or update since then can move or remove it, and every turn failed
        // with "spawn …/.bin/codex ENOENT" until the agent was restarted.
        // Look again and rerun this attempt once.
        if (e && e.code === 'ENOENT' && !relocated) {
          relocated = true;
          const found = this._findCodexBinary();
          if (found) {
            this._log(`Codex binary moved: ${this._codexBin} → ${found}`);
            this._codexBin = found;
            attempt--;
            continue;
          }
          await this.sendError(msgChannel, "⚠️ **Codex couldn't run** — the Codex CLI is no longer installed on this device. Reinstall it from OpenAgents Launcher (Agents → Codex), then try again.");
          return;
        }
        this._log(`Error in subprocess: ${e.message}`);
        // sendError explains a bare ENOSPC, but not once it follows this
        // heading: a full disk read "Codex couldn't run — ENOSPC: no space
        // left on device, write" with nothing about what to do.
        const reason = CodexAdapter._redact(e.message);
        await this.sendError(msgChannel, `⚠️ **Codex couldn't run** — ${diskFullNotice(reason) || reason}`);
        return;
      }
    }
  }

  async _spawnCodex(cmd, env, msgChannel, prompt) {
    // Stopped while this turn was being prepared: start nothing (no tokens).
    if (this._stoppedBeforeStart(msgChannel)) return { stopped: true, responseText: '', exitCode: null };
    // The previous run of this channel may still be shutting down: its reply
    // went out when its turn completed (see below), and the thread is its to
    // write until it has exited.
    const previous = this._codexExiting && this._codexExiting[msgChannel];
    if (previous) {
      let timer;
      const exitedInTime = await Promise.race([
        previous.exited.then(() => true),
        new Promise((r) => { timer = setTimeout(() => r(false), this._exitWaitMs ?? EXIT_WAIT_MS); }),
      ]);
      clearTimeout(timer);
      if (!exitedInTime) {
        // Its turn is complete and its reply posted; it is only failing to leave.
        // _stopProcess ends the whole tree (the launcher is not Codex itself)
        // and gives up by itself; a process that survives even that must not
        // hold the channel, so the wait on it is bounded too.
        this._log(`The previous codex run for ${msgChannel} has not exited; ending it`);
        try { await this._stopProcess(previous.proc); } catch {}
        await Promise.race([previous.exited, new Promise((r) => setTimeout(r, 2000))]);
      }
    }
    if (this._stoppedBeforeStart(msgChannel)) return { stopped: true, responseText: '', exitCode: null };
    return new Promise((resolve, reject) => {
      const exec = this._resolveExec(cmd[0]);
      const { argv, windowsVerbatimArguments } = this._spawnArgv(exec, cmd.slice(1));
      const proc = spawn(exec.file, argv, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        cwd: this.workingDir,
        detached: !IS_WINDOWS,
        windowsHide: true,
        shell: exec.shell,
        windowsVerbatimArguments,
      });
      this._channelProcesses[msgChannel] = proc;
      if (!this._codexExiting) this._codexExiting = {};
      const exited = new Promise((done) => { proc.once('exit', done); proc.once('error', done); });
      const exiting = { exited, proc };
      this._codexExiting[msgChannel] = exiting;
      exited.then(() => {
        if (this._codexExiting[msgChannel] === exiting) delete this._codexExiting[msgChannel];
      });

      const responseTexts = [];
      let hasToolUseSinceLastText = false;
      const stderrChunks = [];
      let lastErrorMessage = '';
      let turnFailed = false;
      let turnStarted = false;
      let ranTools = false;
      // Did something running the request again would repeat (_itemActs).
      let acted = false;
      let reconnectNoted = false;
      // What a run that ends with no reply did leave behind (see
      // _emptyRunReason): codex exits 0 then, so nothing else says why.
      let reasoningChars = 0;
      let usage = null;
      const warnings = [];
      const itemCounts = {};
      // Set once the result is read (settle, below): output after that is
      // dropped, or a late thread.started would point the channel back at
      // this run's thread and its statuses would follow the next reply.
      let settled = false;
      // codex exec sends one thread.started per process, before the turn
      // (codex-rs exec, 2026-12-28). Only that one names this run's thread: a
      // later one, read after the reply has gone, would point the channel
      // back here once the next run has moved it on.
      let threadSeen = false;

      if (proc.stderr) {
        proc.stderr.on('data', (chunk) => { if (!settled) stderrChunks.push(chunk); });
      }

      if (proc.stdin) {
        proc.stdin.write(prompt || '', 'utf-8');
        proc.stdin.end();
      }

      const events = createCliEventQueue(async (event, next) => {
        const eventType = event.type;
        // Started counts: a tool cut off before it finished may still have acted.
        if ((eventType === 'item.started' || eventType === 'item.completed') && CodexAdapter._itemActs(event.item)) {
          acted = true;
        }

        if (eventType === 'thread.started') {
          if (event.thread_id && !threadSeen && this._effectiveMode(msgChannel) !== 'guest') {
            this._channelThreads[msgChannel] = event.thread_id;
            this._saveSessions();
            this._log(`Thread started: ${event.thread_id}`);
          }
          if (event.thread_id) threadSeen = true;
        } else if (eventType === 'turn.started') {
          turnStarted = true;
        } else if (eventType === 'turn.completed') {
          if (event.usage && typeof event.usage === 'object') usage = event.usage;
          // The answer is complete here. `codex exec` then takes a couple of
          // seconds to shut down (measured 2.1-2.5 s, codex-cli 0.175.0); the
          // reply must not wait for that. A turn with no text, or one that
          // failed, still waits for the exit, which carries the reason.
          const text = CodexAdapter._replyOrLeadIn(responseTexts.join('\n').trim(), hasToolUseSinceLastText);
          if (text && !turnFailed) {
            // The turn is over: a stop pressed from here on has nothing to
            // stop, and must not report that it stopped a run.
            if (this._channelProcesses[msgChannel] === proc) delete this._channelProcesses[msgChannel];
            resolve({
              responseText: text, exitCode: 0, signal: null, stderr: '',
              errorMessage: lastErrorMessage, turnFailed, turnStarted, ranTools, acted,
              reasoningChars, usage, warnings,
            });
          }
        } else if (eventType === 'item.completed') {
          const item = event.item || {};
          const kind = String(item.type || 'unknown');
          itemCounts[kind] = (itemCounts[kind] || 0) + 1;
          if (item.type === 'reasoning' && typeof item.text === 'string') {
            reasoningChars += item.text.length;
          } else if (item.type === 'error' && item.message) {
            // A problem codex noted and carried on past; not a failed turn.
            const note = String(item.message).trim();
            if (note && !warnings.includes(note)) warnings.push(note);
          }
          if (item.type === 'agent_message' && item.text) {
            if (hasToolUseSinceLastText) {
              responseTexts.length = 0;
              hasToolUseSinceLastText = false;
            }
            responseTexts.push(item.text);
            if (responseTexts.length !== 1 || turnFailed || next?.type !== 'turn.completed') {
              try { await this.sendThinking(msgChannel, item.text); } catch {}
            }
          } else if (item.type === 'command_execution') {
            hasToolUseSinceLastText = true;
            ranTools = true;
            const cmdText = (item.command || '').slice(0, 200);
            const exitCode = item.exit_code;
            const output = (item.output || '').slice(0, 500);
            let status = `**Running:** \`${cmdText}\``;
            if (exitCode !== undefined && exitCode !== null) {
              status += ` (exit ${exitCode})`;
            }
            try { await this.sendStatus(msgChannel, status); } catch {}
            this._log(`Command: ${cmdText} → exit ${exitCode}`);
          } else if (item.type === 'file_change') {
            hasToolUseSinceLastText = true;
            ranTools = true;
            // codex reports the edited files in `changes`; `filename` is the
            // legacy shape and was always empty on current CLIs.
            const filename = Array.isArray(item.changes) && item.changes.length
              ? item.changes.map((c) => c && c.path).filter(Boolean).join(', ')
              : (item.filename || '');
            try { await this.sendStatus(msgChannel, `**Editing:** \`${filename}\``); } catch {}
            this._log(`File change: ${filename}`);
          }
        } else if (eventType === 'turn.failed') {
          const error = event.error || {};
          const errMsg = error.message || JSON.stringify(error);
          lastErrorMessage = errMsg;
          turnFailed = true;
          this._log(`Turn failed: ${errMsg}`);
        } else if (eventType === 'error') {
          const errMsg = event.message || JSON.stringify(event);
          lastErrorMessage = errMsg;
          this._log(`Error event: ${errMsg}`);
          // codex retries a failing connection by itself and says nothing
          // else while it does, so the channel just showed "thinking". Say
          // so once per run; the retries come in bursts of five.
          const status = reconnectNoted ? '' : CodexAdapter._reconnectStatus(errMsg);
          if (status) {
            reconnectNoted = true;
            try { await this.sendStatus(msgChannel, status); } catch {}
          }
        }
      });

      proc.stdout.on('data', (chunk) => {
        if (!settled) events.write(chunk);
      });

      // 'exit' can fire with events still in the pipes. Settled on it, a run
      // whose tool call came in after it read as one that had not acted, and
      // was run again in a new thread; its turn.failed reason was lost too.
      // 'close' means the pipes are drained, but it never comes while a
      // process codex left running holds them, so it is waited for only
      // briefly (as in the Hermes adapter).
      let code = null;
      let signal = null;
      let drain = null;
      const settle = async () => {
        if (settled) return;
        settled = true;
        clearTimeout(drain);
        await events.finish();

        const stderrBuf = CodexAdapter._decodeOutput(Buffer.concat(stderrChunks));
        const responseText = CodexAdapter._replyOrLeadIn(responseTexts.join('\n').trim(), hasToolUseSinceLastText);
        if (code !== 0) {
          this._log(`Codex CLI exited with code ${code}${signal ? ` (${signal})` : ''}`);
          if (stderrBuf.trim()) {
            this._log(`stderr: ${stderrBuf.trim().slice(0, 500)}`);
          }
        } else if (!responseText) {
          // A clean exit with no reply logged nothing at all, so a run that
          // "finished without producing a reply" left no trace of why
          // (third-party models through a relay, daily errors 2026-12-01).
          this._log(CodexAdapter._emptyRunSummary({
            itemCounts, usage, reasoningChars, warnings, stderr: stderrBuf,
          }));
        }

        resolve({
          responseText,
          exitCode: code,
          signal,
          stderr: stderrBuf,
          errorMessage: lastErrorMessage,
          turnFailed,
          turnStarted,
          ranTools,
          acted,
          reasoningChars,
          usage,
          warnings,
        });
      };
      proc.on('exit', (c, s) => {
        code = c;
        signal = s;
        // Not a run to stop any more. Left registered while the pipes drain,
        // a stop pressed then waited 5 s on an exit that had already come
        // (_stopProcess reads only exitCode, which a signal leaves null) and
        // then dropped the next run's registration.
        if (this._channelProcesses[msgChannel] === proc) delete this._channelProcesses[msgChannel];
        drain = setTimeout(settle, this._drainWaitMs ?? EXIT_DRAIN_MS);
      });
      proc.on('close', (c, s) => {
        if (code === null && signal === null) { code = c; signal = s; }
        settle();
      });

      proc.on('error', (err) => {
        if (this._channelProcesses[msgChannel] === proc) delete this._channelProcesses[msgChannel];
        reject(err);
      });
    });
  }

  // ------------------------------------------------------------------
  // Attachments
  // ------------------------------------------------------------------

  /**
   * How the CLI fetches each attached file. Without this it saw only the
   * filename and went looking for it on local disk.
   *
   * The curl form, not the MCP one: Codex runs with no MCP config, so
   * `workspace_read_file` names a tool it doesn't have. The token goes in
   * literally, as it already does in the system prompt, because `$TOKEN` is
   * unset in Codex's shell and every download would 401. The URL is rebuilt
   * from this agent's endpoint: the one the browser attached points at the
   * browser's API origin and carries the viewer's token.
   */
  _attachmentInstructions(attachments) {
    const forAgent = (attachments || []).map((att) => ({ ...att, url: undefined }));
    return formatAttachmentsForPrompt(forAgent, 'skills', IS_WINDOWS, {
      tokenExpr: this.token, endpoint: this.endpoint,
    }) || '';
  }

  /**
   * Direct API mode has no tools, so a file reaches the model only if its text
   * is in the message. Text files are inlined up to MAX_INLINE_ATTACHMENT_CHARS.
   * Anything else is named, so the model says it can't open the file rather
   * than answering as if it had read it.
   */
  async _inlineAttachments(attachments) {
    if (!attachments || attachments.length === 0) return '';
    const parts = [];
    let budget = MAX_INLINE_ATTACHMENT_CHARS;
    for (const att of attachments) {
      const name = att.filename || att.fileId || 'file';
      if (!CodexAdapter._looksLikeText(att)) {
        parts.push(`[Attached file: ${name} (${att.contentType || 'unknown type'}) — its contents can't be read in this mode]`);
        continue;
      }
      if (budget <= 0) {
        parts.push(`[Attached file: ${name} — left out, the attachments already reached the size limit]`);
        continue;
      }
      let buf;
      try {
        buf = await this.client.readFile(this.workspaceId, this.token, att.fileId);
      } catch (e) {
        parts.push(`[Attached file: ${name} — download failed: ${CodexAdapter._redact(e.message).slice(0, 200)}]`);
        continue;
      }
      if (buf.includes(0)) {
        parts.push(`[Attached file: ${name} — binary content, can't be read in this mode]`);
        continue;
      }
      const text = buf.toString('utf-8');
      const body = text.slice(0, budget);
      budget -= body.length;
      const note = body.length < text.length ? ` — only the first ${body.length} characters` : '';
      parts.push(`[Attached file: ${name}${note}]\n${body}\n[End of ${name}]`);
    }
    return `\n\n${parts.join('\n\n')}`;
  }

  /** Whether an attachment is worth decoding as text. Browsers upload .md as octet-stream. */
  static _looksLikeText({ contentType, filename } = {}) {
    const type = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (type.startsWith('text/')) return true;
    if (/^application\/(json|xml|yaml|x-yaml|toml|javascript|x-sh|sql)$/.test(type)) return true;
    return TEXT_FILE_RE.test(String(filename || ''));
  }

  /**
   * The text to post for a finished turn. Text that Codex wrote before its
   * last commands is a lead-in ("I'll check the agent list"), not an answer:
   * a later message normally replaces it. When Codex ends the turn with an
   * empty final answer instead, the lead-in used to be posted alone, as if
   * it were the answer (8 of 20 threads in the 2026-12-21 benchmark, where a
   * command returned nothing). Say so, so the reader knows to ask again.
   */
  static _replyOrLeadIn(text, ranCommandsAfter) {
    if (!text || !ranCommandsAfter) return text;
    return `${text}\n\n${CodexAdapter.NO_FINAL_ANSWER_NOTE}`;
  }

  // ------------------------------------------------------------------
  // Failure reporting
  // ------------------------------------------------------------------

  /**
   * Post a user-visible failure carrying the actual reason a run produced no
   * reply, instead of a generic "No response generated".
   */
  async _sendRunFailure(msgChannel, result, { partial = false } = {}) {
    const detail = CodexAdapter._failureDetail(result, {
      customProvider: this._customProvider,
      hasKey: Boolean(this._directApiKey),
      // What _effectiveModel() reads, plus a plan fallback already picked.
      modelChosen: Boolean(String(this.workspaceModel || this._directModel || this._planFallbackModel || '').trim()),
    });
    if (partial) {
      const body = detail
        ? `It stopped before finishing this task.\n\n> ${detail}`
        : 'It stopped before finishing this task. Please try again.';
      await this.sendError(msgChannel, `⚠️ **Codex stopped partway** — ${body}`);
      return;
    }
    const why = detail ? '' : CodexAdapter._emptyRunReason(result, { customProvider: this._customProvider });
    const body = detail
      ? `Codex failed to complete this run.\n\n> ${detail}`
      : why
        ? `Codex finished without producing a reply.\n\n> ${why}`
        : 'Codex finished without producing a reply. Please try again.';
    await this.sendError(msgChannel, `⚠️ **Codex couldn't run** — ${body}`);
  }

  /**
   * A run that failed because the Codex CLI cannot start its own program: its
   * npm launcher ran, and the per-platform build it starts was not there.
   * Nothing the user retries changes that, so the post says how to fix it.
   */
  static _nativeBuildMissing({ exitCode, turnStarted, stderr, errorMessage } = {}) {
    if (turnStarted || exitCode === 0) return false;
    return NATIVE_BUILD_MISSING.test(stripAnsi(`${errorMessage || ''}\n${stderr || ''}`));
  }

  async _sendBrokenInstall(msgChannel, result) {
    const detail = CodexAdapter._failureDetail(result);
    // A global npm reinstall does not touch the copy OpenAgents installed, and
    // the agent keeps running that copy first. So for that copy the Launcher
    // is the only fix offered.
    const fix = CodexAdapter._isOpenAgentsCopy(this._codexBin)
      ? 'In OpenAgents Launcher, open Agents → Codex and click Update (or Reinstall), then try again.'
      : 'In OpenAgents Launcher, open Agents → Codex and click Update (or Reinstall), '
        + 'or in a terminal run `npm uninstall -g @openai/codex && npm install -g @openai/codex@latest`, '
        + 'then try again.';
    await this.sendError(msgChannel, "⚠️ **Codex couldn't run** — the Codex CLI on this device is incomplete: "
      + 'the program it starts is missing, so every message will fail the same way.'
      + (detail ? `\n\n> ${detail}` : '')
      + `\n\n${fix}`);
  }

  /** Whether `bin` is a copy OpenAgents installed, under ~/.openagents/. */
  static _isOpenAgentsCopy(bin) {
    if (!bin) return false;
    const fold = (p) => (IS_WINDOWS ? p.toLowerCase() : p);
    const root = path.join(os.homedir(), '.openagents') + path.sep;
    return fold(path.resolve(bin)).startsWith(fold(root));
  }

  /**
   * Why a run that ended cleanly wrote no reply, from what codex did leave:
   * reasoning with no answer, a model that returned no output at all, or
   * commands with no summary after them, plus the last problem codex noted
   * and carried on past. '' when none of it was there. Third-party models behind a relay end a
   * turn like this far more often than OpenAI's own, so the advice says so.
   */
  static _emptyRunReason({ warnings, reasoningChars, usage, ranTools } = {}, { customProvider = null } = {}) {
    const notes = Array.isArray(warnings) ? warnings.filter(Boolean) : [];
    const outputTokens = usage && Number.isFinite(Number(usage.output_tokens)) ? Number(usage.output_tokens) : null;
    let what = '';
    if (reasoningChars > 0) {
      what = 'The model reasoned about the task but ended its turn without writing an answer.';
    } else if (outputTokens === 0) {
      what = 'The model returned an empty response (0 output tokens).';
    } else if (ranTools) {
      what = 'Codex ran commands, then the model ended its turn without writing a reply.';
    }
    // Quoted beside the cause, never as it: codex also notes things that do
    // not stop a run (a skill it skipped), and those read as the reason.
    const note = notes.length
      ? CodexAdapter._redact(String(notes[notes.length - 1])).slice(0, FAILURE_DETAIL_CAP).trim()
      : '';
    if (!what && !note) return '';
    let host = '';
    try { host = new URL((customProvider && customProvider.baseUrl) || '').host; } catch {}
    const advice = host
      ? `Some models served through a third-party endpoint (${host}) end turns this way; try again, or switch the agent to another model.`
      : 'Please try again.';
    const line = what ? `${what} ${advice}` : advice;
    return note ? `${line}\n> Codex also noted: ${note}` : line;
  }

  /** One log line for a clean exit with no reply: what the run did produce. */
  static _emptyRunSummary({ itemCounts, usage, reasoningChars, warnings, stderr } = {}) {
    const items = Object.entries(itemCounts || {}).map(([k, v]) => `${k}×${v}`).join(', ') || 'none';
    const tokens = usage
      ? `in ${usage.input_tokens ?? '?'} / out ${usage.output_tokens ?? '?'}`
      : 'no usage reported';
    const parts = [
      `Codex exited 0 with no reply: items [${items}]`,
      `tokens ${tokens}`,
      `reasoning chars ${reasoningChars || 0}`,
    ];
    const notes = (warnings || []).map((w) => CodexAdapter._redact(String(w)).slice(0, 200));
    if (notes.length) parts.push(`notes: ${notes.join(' | ')}`);
    const tail = CodexAdapter._redact(String(stderr || '').trim()).slice(-500);
    if (tail) parts.push(`stderr: ${tail}`);
    return parts.join('; ');
  }

  /**
   * True when a run that produced some text did not actually finish. Only a
   * turn.failed or a non-zero exit counts: codex also emits `error` events
   * for retries it recovers from ("Reconnecting... 2/5"), and a run that
   * reconnected and then completed is fine.
   */
  static _endedEarly({ exitCode, turnFailed } = {}) {
    return Boolean(turnFailed) || (exitCode !== 0 && exitCode !== undefined);
  }

  /**
   * True when codex ended its turn normally and simply wrote no reply: exit
   * 0, no signal, no turn.failed and no error event. Anything else is a run
   * that failed, whoever sent the message.
   */
  static _finishedQuietly({ exitCode, signal, turnFailed, errorMessage, responseText } = {}) {
    return exitCode === 0 && !signal && !turnFailed
      && !String(errorMessage || '').trim() && !String(responseText || '').trim();
  }

  /**
   * True when the API refused the thread itself as too big. Seen as
   * `[ArrayParam] [input[77].content] [array_above_max_length] Invalid
   * 'input[77].content': array too long` on every message of one channel: an
   * item in the history has more content parts than the API allows, and codex
   * resends it each turn. The run's error, else what its stderr gives as the
   * reason (_stderrReason), never a line of its log further up.
   *
   * A LiteLLM proxy says the same as `litellm.ContextWindowExceededError`
   * (daily errors 2026-12-01: a MiniMax model on NVIDIA NIM, every run of a
   * half-hourly routine). Codex does not know a custom model's window, so it
   * never compacts the thread for it.
   *
   * Codex's own wording for the same error (its ContextWindowExceeded) is
   * "Codex ran out of room in the model's context window. Start a new thread
   * or clear earlier history before retrying." Seen as `Error running remote
   * compact task: Codex ran out of room…` on nineteen messages in a row of
   * one ChatGPT-signed-in agent (daily errors dashboard, 2026-12-16): the
   * thread had outgrown even what compaction could take, and every message
   * resumed it again.
   *
   * An endpoint can cap the request's size instead: `unexpected status 413
   * Payload Too Large: … request body too large (12009137 bytes > 12000000)`
   * (same dashboard, a MiniMax shim). Codex sends the whole thread each
   * turn, so that thread only grows past the cap. A message that is too big
   * on its own fails in the new thread too, and the old one is kept. nginx
   * and other proxies word it "413 Request Entity Too Large". A turn that
   * replied and then hit the cap (a large tool result) drops the thread at
   * once: that result is now part of it, so the next turn would fail too.
   *
   * DeepSeek, vLLM and other OpenAI-compatible servers word it "This model's
   * maximum context length is 1048576 tokens. However, you requested 1117873
   * tokens", also behind `Error running remote compact task:` (daily errors
   * dashboard, 2026-12-29: ten messages of one agent), and the Responses API
   * "Your input exceeds the context window of this model".
   */
  static _threadTooLarge({ errorMessage, stderr } = {}) {
    const reason = String(errorMessage || '').trim() || CodexAdapter._stderrReason(stderr);
    return /array_above_max_length|context_length_exceeded|ContextWindowExceeded|ran out of room in the model.s context window|maximum context length is \d+|exceeds the context window|\b413 (?:Payload|Request Entity) Too Large\b|request body too large/i.test(reason);
  }

  /**
   * True when the endpoint cannot replay what codex compacted the thread
   * into. Seen through Responses bridges in front of other models (daily
   * errors 2026-12-02/03) as `Error running remote compact task: {"error":
   * {"message":"This compaction checkpoint cannot be converted to a text
   * summary…` and `Persisted response contains hosted-tool, compaction, or
   * unverifiable hidden reasoning state that Rustponses cannot…`, on every
   * message of one channel: codex resends that state each turn.
   */
  static _threadUnreplayable({ errorMessage, stderr } = {}) {
    const reason = String(errorMessage || '').trim() || CodexAdapter._stderrReason(stderr);
    return /compaction checkpoint cannot be converted|Persisted response contains hosted-tool, compaction/i.test(reason);
  }

  /**
   * True when another codex process holds the thread: `thread/resume failed:
   * thread … already has an active writer` (daily errors 2026-12-02, four
   * messages in a row over eight minutes). The run that still holds it (the
   * Codex app with the conversation open, or a run of ours that never exited)
   * is not ours to end, so the channel goes on in a new thread.
   */
  static _threadBusy({ errorMessage, stderr } = {}) {
    const reason = String(errorMessage || '').trim() || CodexAdapter._stderrReason(stderr);
    return /already has an active writer/i.test(reason);
  }

  /**
   * True when the installed codex cannot reopen the thread at all:
   * `thread/resume failed: list_turns is not supported yet (code -32601)`
   * (daily errors dashboard, 2026-12-21). Nothing reached the model, but a
   * usage-limit line near the end of the same stderr read as the service
   * refusing the run, so the stale-thread retry was skipped.
   */
  static _threadUnsupported({ errorMessage, stderr } = {}) {
    const reason = String(errorMessage || '').trim() || CodexAdapter._stderrReason(stderr);
    return /thread\/resume failed:[^\n]*\bis not supported yet\b/i.test(reason);
  }

  /**
   * True when a `codex exec --json` item did something outside the
   * conversation (ACTING_ITEMS): a turn that failed after one is not run
   * again in a new thread, which would do it twice.
   */
  static _itemActs(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.type === 'tool_call') return !PASSIVE_TOOL_CALLS.has(String(item.tool || ''));
    if (item.type === 'collab_tool_call') return !PASSIVE_COLLAB_TOOLS.has(String(item.tool || ''));
    if (item.type === 'sub_agent_activity') return ACTING_SUB_AGENT_ACTIVITY.has(String(item.kind || ''));
    return ACTING_ITEMS.has(item.type);
  }

  /**
   * Why the channel's thread can no longer be resumed, as `{ log, status }`
   * (what the daemon log and the channel are told), or null when it can.
   */
  static _unusableThread(result) {
    if (CodexAdapter._threadTooLarge(result)) {
      return {
        log: 'exceeds an API limit',
        status: 'This Codex conversation grew past what the model API accepts, so it continues in a new one. '
          + 'Earlier context in this thread is not carried over.',
      };
    }
    if (CodexAdapter._threadUnreplayable(result)) {
      return {
        log: 'holds compacted state this endpoint cannot replay',
        status: 'This model endpoint could not read back Codex\'s compacted summary of this conversation, so it '
          + 'continues in a new one. Earlier context in this thread is not carried over.',
      };
    }
    if (CodexAdapter._threadBusy(result)) {
      return {
        busy: true,
        log: 'is held by another Codex process',
        status: 'Another Codex process is still using this conversation (the Codex app may have it open), so it '
          + 'continues in a new one. Earlier context in this thread is not carried over.',
      };
    }
    if (CodexAdapter._threadUnsupported(result)) {
      return {
        log: 'cannot be reopened by this version of Codex',
        status: 'The Codex installed on this device could not reopen this conversation, so it continues in a new one. '
          + 'Earlier context in this thread is not carried over.',
      };
    }
    if (CodexAdapter._threadUnverifiable(result)) {
      return {
        log: 'holds content this account cannot verify',
        status: 'Codex could no longer read back this conversation\'s earlier turns (this happens after Codex is '
          + 'signed in to a different account), so it continues in a new one. Earlier context in this thread is not '
          + 'carried over.',
      };
    }
    return null;
  }

  /** Forget the channel's thread, and say why in the log and the channel. */
  async _dropThread(msgChannel, { log, status }, { announce = true } = {}) {
    this._log(`Thread ${this._channelThreads[msgChannel]} for ${msgChannel} ${log}; starting a new one`);
    delete this._channelThreads[msgChannel];
    this._saveSessions();
    if (!announce) return;
    try { await this.sendStatus(msgChannel, status); } catch {}
  }

  /**
   * True when the service could not verify the thread's encrypted reasoning.
   * Seen as `Error running remote compact task: {"error":{"message":"The
   * encrypted content for item rs_… could not be verified. Reason: Encrypted
   * content item_id did not match the target item id.", "code":
   * "invalid_encrypted_content"}}` on every message of two agents, after their
   * user signed Codex in to another ChatGPT account: the items were sealed for
   * the old one, and codex resends them each turn. The run's error, else what
   * its stderr gives as the reason (_stderrReason), as for _threadTooLarge.
   */
  static _threadUnverifiable({ errorMessage, stderr } = {}) {
    const reason = String(errorMessage || '').trim() || CodexAdapter._stderrReason(stderr);
    return /invalid_encrypted_content|encrypted content\b.{0,120}\bcould not be (?:verified|decrypted)/i.test(reason);
  }

  /**
   * True when the model service turned the run away (rate limit, quota,
   * credentials, network) — nothing to do with the thread being resumed. Such
   * a run was read as a stale thread: the thread was dropped, losing the
   * conversation, and the same refused request was sent a second time.
   */
  static _serviceRefused({ errorMessage, stderr } = {}) {
    // In order of trust: the run's own error, then what codex said about the
    // thread, then the end of stderr. Codex saying the thread is gone outranks
    // the window below: it moves up when bookkeeping records are left out, and
    // an earlier 401 or quota line in it kept a thread that no longer exists.
    // In stderr only where codex said so itself (an ERROR record or a line of
    // its own), not in a WARN that mentions it beside a run.
    const error = String(errorMessage || '');
    if (CODEX_THREAD_GONE.test(error)) return false;
    const refused = /\b(401|402|403|429)\b|too many requests|rate.?limit|usage limit|quota|credits|unauthorized|forbidden|error sending request/i;
    if (refused.test(error)) return true;
    const threadGone = codexStderrLines(stderr).some((l) => {
      if (!CODEX_THREAD_GONE.test(l)) return false;
      const record = CODEX_LOG_RECORD.exec(l);
      return !record || record[1] === 'ERROR';
    });
    if (threadGone) return false;
    // Only the end of stderr, where the reason the run died is: a stale
    // thread whose earlier log mentioned a quota was kept, and every later
    // message in that channel failed until restart. Bookkeeping records are
    // left out first: logged once per item, a run of them pushed a 401 out of
    // those lines, and the thread was dropped and the refused request sent
    // again.
    const lastLines = codexStderrLines(stderr).filter((l) => !isHarmlessRecord(l)).slice(-5).join('\n');
    return refused.test(lastLines);
  }

  /**
   * Pick the most informative failure detail from a run result:
   * turn.failed / error event message → stderr tail → signal → exit code.
   * Redacted.
   *
   * The cap applies to the quoted reason, before the advice is added, so a
   * long stderr cannot push the advice out of the message.
   */
  static _failureDetail({ errorMessage, stderr, exitCode, signal } = {}, { customProvider = null, modelChosen = true, hasKey = Boolean(customProvider) } = {}) {
    // A web page an endpoint answered with, cut down to its title: Codex
    // quotes it whole, and the reason read "unexpected status 403 Forbidden:
    // <html>" with the page's markup on the lines after it.
    errorMessage = summarizeHtmlPages(errorMessage);
    stderr = summarizeHtmlPages(stderr);
    // A clean exit with no turn.failed and no error event is codex saying the
    // turn finished; it just wrote no reply. Whatever stderr holds then is not
    // why (a skill it skipped, its ChatGPT connector), and quoting it read as
    // "failed to complete this run > failed to load skill …" for a run that
    // had not failed.
    const finished = exitCode === 0 && !signal;
    const raw = String(errorMessage || '').trim()
      || (finished ? '' : CodexAdapter._stderrReason(stderr))
      || (signal ? `codex was terminated by ${signal}` : '')
      || (exitCode ? `codex exited with code ${exitCode}` : '');
    const full = CodexAdapter._redact(CodexAdapter._unwrap(raw));
    const reason = full.slice(0, FAILURE_DETAIL_CAP).trim();
    return reason ? CodexAdapter._explain(reason, stderr, { customProvider, modelChosen, full, hasKey }) : '';
  }

  /**
   * One status line for codex retrying a connection, or '' for any other
   * error event. A retry it recovers from is not a failure, so this says it
   * is retrying, not that it failed.
   *
   * A web page in the reason is cut down to its title first: a retry of a 403
   * page came as "Reconnecting... 1/5 (unexpected status 403 Forbidden:
   * <html>" and the page's lines, which the one-line pattern did not match,
   * so the channel showed only "thinking" (codex-cli 0.172).
   */
  static _reconnectStatus(message) {
    const m = CODEX_RECONNECTING.exec(summarizeHtmlPages(message).trim());
    if (!m) return '';
    const why = CodexAdapter._redact(m[1] || '').slice(0, 120).trim();
    return `Codex is having trouble reaching the model service and is retrying${why ? ` (${why})` : ''}…`;
  }

  /**
   * The part of codex's stderr that says why the run failed.
   *
   * codex logs through `tracing` on stderr — `2026-10-27T04:08:56.500Z  WARN
   * codex_skills::interface: …` — and echoes "Reading prompt from stdin..."
   * (or "Reading additional input from stdin...") on every run. A plain tail
   * of the last lines was mostly that noise. So, in order: lines the CLI
   * printed for a person; failing those, its ERROR records with timestamp and
   * module stripped; failing those, its warnings and the ERROR records it logs
   * beside a run (CODEX_SIDE_ERROR). The banner, known-harmless lines and
   * bookkeeping records (CODEX_HARMLESS_RECORD) are never a reason: a clean
   * exit with only the banner reads as "no reply", not as "> Reading prompt
   * from stdin...".
   *
   * The cut is taken from the END: codex's own "Error: …" line comes last, and
   * keeping the first 500 characters cut it in half behind long log lines.
   */
  static _stderrReason(stderr) {
    const said = [];
    const errors = [];
    const notes = [];
    for (const line of codexStderrLines(stderr)) {
      if (CODEX_STDIN_BANNER.test(line) || isHarmlessRecord(line)) continue;
      const record = CODEX_LOG_RECORD.exec(line);
      if (record) {
        const [, level, message] = record;
        const side = level === 'WARN' || (level === 'ERROR' && CODEX_SIDE_ERROR.test(line));
        const bucket = side ? notes : level === 'ERROR' ? errors : null;
        if (bucket && message && !bucket.includes(message)) bucket.push(message);
      } else if (!BENIGN_CLI_OUTPUT.test(line)) {
        (CODEX_SIDE_NOTE.test(line) ? notes : said).push(line);
      }
    }
    const headlines = said.some((l) => NODE_STACK_FRAME.test(l))
      ? said.filter((l) => NODE_ERROR_HEADLINE.test(l)) : [];
    const picked = headlines.length ? headlines : said.length ? said : errors.length ? errors : notes;
    const text = picked.slice(-5).join('\n');
    return text.length > FAILURE_DETAIL_CAP ? `…${text.slice(-(FAILURE_DETAIL_CAP - 1))}` : text;
  }

  /**
   * Unwrap the API's JSON error envelope so the user reads the sentence, not
   * the transport. The backend rejects a run with a body like
   * `{"detail":"The 'gpt-5.6-sol' model requires a newer version of Codex."}`
   * and it was surfaced verbatim, braces and all (#649).
   */
  static _unwrap(raw) {
    const text = String(raw || '').trim();
    if (!text.startsWith('{') && !text.startsWith('[')) return text;
    try {
      const parsed = JSON.parse(text);
      for (const key of ['detail', 'message', 'error']) {
        const v = parsed && parsed[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
        // OpenAI also nests as { error: { message } }. Its `param` names the
        // field a 400 is about — "Unsupported Responses request parameter."
        // alone did not say which.
        if (v && typeof v.message === 'string' && v.message.trim()) {
          const message = v.message.trim();
          const param = typeof v.param === 'string' ? v.param.trim() : '';
          return param && !message.includes(param) ? `${message} (parameter: ${param})` : message;
        }
      }
    } catch {}
    return text;
  }

  /**
   * Add the missing half of a backend rejection: what to actually do about it.
   *
   * "Please upgrade to the latest app or CLI" is true but unactionable inside a
   * workspace chat — the user is not at a terminal and does not necessarily
   * know the CLI is theirs to update. Name where the update button lives. The
   * match is on the backend's own wording, so an unrelated failure is passed
   * through untouched.
   */
  static _explain(detail, stderr = '', { customProvider = null, modelChosen = true, full = '', hasKey = Boolean(customProvider) } = {}) {
    // An endpoint that serves other models than the one Codex sent. Seen as
    // "The supported API model names are deepseek-flash, deepseek-v4-pro, but
    // you passed gpt-6.1-sol" on every message of an agent pointed at a
    // DeepSeek-compatible endpoint with no model set: Codex then sends its
    // own default, which only OpenAI serves. Read from the whole reason: a
    // long list of names can push "but you passed" past the quoted cap.
    const served = /supported (?:API )?model names are (.+?),? but you passed ['"`]?([^'"`\s(,]+)/i.exec(full || detail);
    if (served) {
      const names = served[1].length > 300 ? `${served[1].slice(0, 300)}…` : served[1];
      const passed = served[2].replace(/\.+$/, '');
      const why = modelChosen ? ''
        : `No model is set for this agent, so Codex sent its own default (${passed}). `;
      return `${detail}\n\nThis endpoint serves ${names.trim()}. ${why}` +
        'Pick one of those models for this agent (the model menu in the thread, or the agent\'s settings).';
    }
    // A custom Responses endpoint refusing a field Codex always sends. Nothing
    // the user retries changes that; which endpoint to use, or the chat-only
    // mode, does.
    if (customProvider && PARAM_REFUSED.test(detail) && !MODEL_CAPABILITY_REFUSAL.test(detail)) {
      let host = '';
      try { host = new URL(customProvider.baseUrl).host; } catch {}
      const m = /\(parameter: ([^)]+)\)/.exec(detail) || /parameter:?\s*'([\w.[\]]+)'/i.exec(detail);
      return `${detail}\n\nThe endpoint this agent is set to${host ? ` (${host})` : ''} takes Responses API requests ` +
        `but refuses ${m ? `the "${m[1]}" field` : 'a field'} that the Codex CLI sends with every one of them, ` +
        'and Codex has no setting to leave it out — so every run here will fail the same way. Point the agent ' +
        'at an endpoint that supports the full Responses API, or edit the agent and set Agent capabilities to ' +
        '"Chat only · Chat Completions API" (it then answers without running tools on this device).';
    }
    // The base URL answers, but has nothing at /responses: an endpoint that
    // only serves Chat Completions (or a base URL missing its path prefix).
    // Seen as `unexpected status 404 Not Found: 404 page not found, url:
    // http://host:port/v1/responses` on every message, read as "Codex failed
    // to complete this run" with no hint that the setting is the cause.
    if (/\b404\b/.test(detail) && /\/responses\b/i.test(detail)) {
      const m = /url:\s*(\S+)/i.exec(detail);
      let host = '';
      try { host = new URL(m ? m[1] : (customProvider && customProvider.baseUrl) || '').host; } catch {}
      return `${detail}\n\nThe endpoint this agent is set to${host ? ` (${host})` : ''} has no Responses API ` +
        '(/v1/responses), which the Codex CLI sends every request to — so every run here will fail the same way. ' +
        'Check the base URL (it usually ends in /v1), or, if that service only offers Chat Completions, edit the ' +
        'agent and set Agent capabilities to "Chat only · Chat Completions API" (it then answers without running ' +
        'tools on this device).';
    }
    // A model the user's ChatGPT plan doesn't include for Codex. Seen in the
    // field with several model names picked in the workspace; every run
    // fails the same way until another model is chosen.
    if (/not supported when using Codex with a ChatGPT account/i.test(detail)) {
      return `${detail}\n\nThis model is not available to Codex on your ChatGPT plan. ` +
        'Pick another model for this agent (the model menu in the thread, or the agent\'s settings), ' +
        'or leave the model empty to use the account default.';
    }
    // No credential went out at all: "unexpected status 401 Unauthorized:
    // Missing bearer or basic authentication in header". Seen on every
    // message as "Codex failed to complete this run" with nothing to do about
    // it (daily errors dashboard, 2026-12-10). With no key set, Codex has no
    // sign-in here; "workspace routing discovery unauthorized" is the ChatGPT
    // sign-in's own step, so it says the same whatever else is set. With a
    // key set, the key did not arrive: a relay that drops the Authorization
    // header, or a key Codex did not pick up.
    if (/workspace routing discovery unauthorized/i.test(detail) || (!hasKey && /missing bearer/i.test(detail))) {
      return `${detail}\n\nCodex is not signed in on this device, so it sent no credential. ` +
        'Sign it in from OpenAgents Launcher (Agents → Codex), or run `codex login` in a terminal there' +
        (hasKey ? ', then try again.' : ', or give this agent an OpenAI API key, then try again.');
    }
    if (/missing bearer/i.test(detail)) {
      if (customProvider) {
        let host = '';
        try { host = new URL(customProvider.baseUrl).host; } catch {}
        return `${detail}\n\nThis agent has an API key set, but it did not reach ${host || 'the endpoint this agent is set to'}. ` +
          'If that endpoint is a relay or proxy, check that it passes the Authorization header on; ' +
          'otherwise check the base URL, then try again.';
      }
      return `${detail}\n\nThis agent has an OpenAI API key set, but Codex sent no credential with the request. ` +
        'Sign Codex in on this device, from OpenAgents Launcher (Agents → Codex) or with `codex login` in a terminal there, ' +
        'then try again.';
    }
    // A ChatGPT sign-in that can no longer be renewed: "Failed to refresh
    // token: 400 Bad Request", or "Your access token could not be refreshed
    // because your refresh token was already used. Please log out and sign in
    // again". Every message fails until someone signs in on the device, which
    // the channel was not told (daily errors dashboard, 2026-12-30). A 5xx or
    // a lost connection there is an outage, not this.
    if (/failed to refresh token\b[^\n]{0,40}\b(?:400|401|bad request|unauthori[sz]ed|invalid_grant)\b|access token could not be refreshed/i.test(detail)) {
      return `${detail}\n\nCodex's ChatGPT sign-in on this device can no longer be renewed. ` +
        'Sign in again from OpenAgents Launcher (Agents → Codex), or run `codex login` in a terminal there, then try again.';
    }
    // The user's own config.toml holding a value this Codex cannot read:
    // "unknown variant `default`, expected `fast` or `flex`" for service_tier
    // (daily errors dashboard, 2026-12-28). It is read on every run.
    if (/\bconfig\.toml\b[\s\S]{0,200}\b(?:unknown variant|unknown field|invalid type|TOML parse error)\b/i.test(detail)) {
      return `${detail}\n\nCodex could not read its own settings file on this device (~/.codex/config.toml), so every ` +
        'message fails until that is fixed. Correct or remove the setting named above; if a newer Codex wrote it, ' +
        'update the Codex CLI from OpenAgents Launcher (Agents → Codex → Update).';
    }
    // Ahead of the network check: a model that needs a newer Codex can
    // arrive with connection warnings in stderr, and the upgrade is the fix.
    if (/requires a newer version|upgrade to the latest (app|version)/i.test(detail)) {
      return `${detail}\n\nUpdate the Codex CLI from OpenAgents Launcher ` +
        '(Agents → Codex → Update), or run `npm install -g @openai/codex@latest`, ' +
        'then try again. Picking an older model also works around it for now.';
    }
    // A CDN, firewall or proxy in front of the service turned this device's
    // network away (REGION_BLOCKED): Codex's "Access blocked by Cloudflare …
    // restricted region", or a 403 answered with a web page. The sign-in is
    // not the problem, and the connection advice below would not say so.
    // Only when that is the failure itself. Either the reason quoted says it,
    // or the reason is a connection given up on and codex's last records say
    // it: signed in with ChatGPT, the run fails as "workspace routing
    // discovery failed", and the page is in the model-list refresh logged
    // just before a run of bare retries ("ERROR: Reconnecting... 3/5", left
    // out of the count). Not a page anywhere in the log: a tool or a web
    // fetch that was answered 403 with a page, early in a run that later
    // failed for a reason of its own, got told its network was blocked. And
    // not when the reason is a refusal of its own (a quota, a model).
    const gaveUpConnecting = (CODEX_CONNECTION_FAILURE.test(detail) || CODEX_RETRY_LINE.test(detail))
      && !SERVICE_REFUSAL.test(detail);
    const lastRecords = gaveUpConnecting
      ? codexStderrLines(stderr)
        .filter((l) => !/rmcp::/.test(l) && !isHarmlessRecord(l) && !CODEX_BARE_RETRY.test(l))
        .slice(-CONNECTION_EVIDENCE_LINES)
        .join('\n')
      : '';
    if (REGION_BLOCKED.test(detail.toLowerCase()) || REGION_BLOCKED.test(lastRecords.toLowerCase())) {
      return `${detail}\n\nThe model service (OpenAI, or the base URL this agent is set to) turned this device's ` +
        'network away before reading the request: usually a region it does not serve, or a VPN or proxy it blocks. ' +
        'The sign-in and key were not the problem, so signing in again will not help. Route Codex through a proxy ' +
        'in a supported region (HTTPS_PROXY), or point the agent at a different endpoint.';
    }
    // The other half of a connection failure: it is this device's network,
    // not Codex and not the agent's settings. Without it the user saw log
    // lines about websockets and a model list. The reason quoted can be as
    // bare as "workspace routing discovery failed", so the end of stderr
    // counts as evidence too, and a refusal in either rules it out.
    // Only the last few lines, and not codex's warnings: it warns of a timed
    // out model refresh on runs that then fail for a quota or a model.
    // Not the lines of codex's own ChatGPT MCP connector: they report its
    // sign-in to a side service, and an "AuthRequired" there says nothing
    // about why the run failed.
    const logged = codexStderrLines(stderr)
      .filter((l) => {
        if (/rmcp::/.test(l) || isHarmlessRecord(l)) return false;
        const record = CODEX_LOG_RECORD.exec(l);
        return !record || record[1] === 'ERROR';
      })
      .slice(-CONNECTION_EVIDENCE_LINES)
      .join('\n');
    const evidence = `${detail}\n${logged}`;
    if (CODEX_CONNECTION_FAILURE.test(evidence) && !SERVICE_REFUSAL.test(evidence)) {
      return `${detail}\n\nCodex lost its connection to the model service (OpenAI, or the base URL ` +
        "this agent is set to). Check this device's network, proxy or firewall, then try again.";
    }
    return detail;
  }

  /** Redact secrets (keys, tokens, bearer/authorization, query secrets) from diagnostics. */
  static _redact(s) {
    return redactSecrets(s);
  }

  // ------------------------------------------------------------------
  // Direct HTTP mode (fallback when CLI not available)
  // ------------------------------------------------------------------

  async _handleViaDirectApi(content, msgChannel, attachments = []) {
    try {
      const userMessage = (content + await this._inlineAttachments(attachments)).trim();
      // Resolves with text or rejects with the reason there is none.
      const responseText = await this._callCompletionApi(userMessage, msgChannel);
      // The file text stays in history so a follow-up question about it still has it.
      this._conversationHistory.push({ role: 'user', content: userMessage });
      this._conversationHistory.push({ role: 'assistant', content: responseText });
      if (this._conversationHistory.length > MAX_HISTORY_ENTRIES * 2) {
        this._conversationHistory = this._conversationHistory.slice(-MAX_HISTORY_ENTRIES * 2);
      }
      await this.sendResponse(msgChannel, responseText);
    } catch (e) {
      this._log(`Error in direct API: ${e.message}`);
      await this._sendRunFailure(msgChannel, { errorMessage: e.message });
    }
  }

  async _callCompletionApi(userMessage, channel) {
    const systemPrompt = this._buildSystemContext(channel);
    const messages = [{ role: 'system', content: systemPrompt }];
    messages.push(...this._conversationHistory);
    messages.push({ role: 'user', content: userMessage });

    const url = `${this._directBaseUrl}/chat/completions`;
    const payload = JSON.stringify({
      model: this._effectiveModel() || 'gpt-4o',
      messages,
      stream: true,
    });

    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const mod = parsed.protocol === 'https:' ? https : http;
      const idleMs = this._directIdleTimeoutMs || DIRECT_IDLE_TIMEOUT_MS;
      const totalMs = this._directTotalTimeoutMs || DIRECT_TOTAL_TIMEOUT_MS;
      const hardMs = Math.max(totalMs, this._directHardTimeoutMs || DIRECT_HARD_TIMEOUT_MS);
      const started = Date.now();
      // What arrived before things stopped, so a stalled relay can be told
      // apart from one that answered in a shape we don't read.
      const progress = { status: 0, bytes: 0, events: 0 };
      let reply = null; // what the stream has carried so far, once it is one
      const seconds = () => Math.round((Date.now() - started) / 1000);
      const contentChars = () => (reply ? reply.text.length + reply.reasoning.length + reply.toolArgs.length : 0);
      // Text and reasoning counted apart: "still thinking" and "a relay
      // sending empty events" looked the same as bytes and events alone.
      const note = () => {
        const content = reply && contentChars()
          ? `, ${reply.text.length} reply chars, ${reply.reasoning.length} reasoning chars`
          : '';
        return `HTTP ${progress.status || 'no response'}, ${progress.bytes} bytes, `
          + `${progress.events} events${content}, ${seconds()}s`;
      };

      let settled = false;
      let deadline = null;
      const finish = (err, text) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (!err) { resolve(text); return; }
        this._log(`Direct API failed after ${seconds()}s, ${err.message}`);
        reject(err);
      };

      this._log(`Direct API request started, model ${this._directModel || 'gpt-4o'} to ${parsed.host}${parsed.pathname}`);
      const req = mod.request(parsed, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this._directApiKey}`,
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: idleMs,
      }, (res) => {
        progress.status = res.statusCode;
        this._log(`Direct API response ${res.statusCode} after ${seconds()}s`);
        // Decode across chunk boundaries: a CJK character split between two
        // chunks came out as replacement characters when each was decoded alone.
        res.setEncoding('utf8');
        if (res.statusCode !== 200) {
          let body = '';
          res.on('data', (d) => { body += d; });
          res.on('end', () => finish(new Error(`LLM API returned ${res.statusCode}: ${body.slice(0, 300)}`)));
          return;
        }

        reply = { text: '', reasoning: '', toolArgs: '', error: '', finishReason: '' };
        let streamed = false;
        let body = ''; // the raw response, kept until it turns out to be an SSE stream
        let buffer = '';
        const takeLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) return;
          streamed = true;
          progress.events += 1;
          const data = trimmed.slice(5).trim();
          if (!data || data === '[DONE]') return;
          try { CodexAdapter._collectCompletion(reply, JSON.parse(data), 'delta'); } catch {}
        };
        res.on('data', (chunk) => {
          progress.bytes += chunk.length;
          if (!streamed) body += chunk;
          buffer += chunk;
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) takeLine(line);
        });
        res.on('end', () => {
          takeLine(buffer); // a stream whose last event has no trailing newline
          if (!streamed) {
            // Some relays ignore stream:true and answer with one JSON body.
            try { CodexAdapter._collectCompletion(reply, JSON.parse(body), 'message'); } catch {}
          }
          const text = CodexAdapter._completionText(reply);
          if (text) finish(null, text);
          else finish(new Error(CodexAdapter._emptyCompletionReason(reply, { streamed, body })));
        });
        res.on('aborted', () => finish(new Error(
          `The LLM API closed the connection mid-response (${note()})`)));
        res.on('error', (err) => finish(new Error(
          `The LLM API connection failed, ${err.message} (${note()})`)));
      });

      // Settle first, then destroy: the abort that follows would otherwise
      // report itself as a dropped connection and hide the real reason.
      req.on('timeout', () => {
        finish(new Error(
          `The LLM API stopped responding, no data for ${Math.round(idleMs / 1000)}s (${note()})`));
        req.destroy();
      });
      let charsAtCheck = 0;
      const onDeadline = () => {
        const elapsed = Date.now() - started;
        const chars = contentChars();
        if (chars > charsAtCheck && elapsed < hardMs) {
          charsAtCheck = chars;
          deadline = setTimeout(onDeadline, Math.min(totalMs, hardMs - elapsed));
          if (deadline.unref) deadline.unref();
          return;
        }
        const partial = reply ? CodexAdapter._completionText(reply) : '';
        if (partial) {
          this._log(`Direct API reply cut off at ${seconds()}s (${note()})`);
          finish(null, `${partial}\n\n_(Cut off: the model was still writing after ${seconds()}s.)_`);
        } else {
          const what = reply && reply.reasoning ? 'still thinking, no reply text yet' : 'no usable reply';
          finish(new Error(`The LLM API request went past ${seconds()}s with ${what} (${note()})`));
        }
        req.destroy();
      };
      deadline = setTimeout(onDeadline, totalMs);
      if (deadline.unref) deadline.unref();

      req.on('error', (err) => finish(err && err.message ? err : new Error(networkErrorText(err))));
      req.write(payload);
      req.end();
    });
  }

  /** Fold one streamed chunk (`delta`) or one whole response (`message`) into `reply`. */
  static _collectCompletion(reply, parsed, key) {
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.error) reply.error = CodexAdapter._unwrap(JSON.stringify(parsed));
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    if (!choice) return;
    const part = choice[key] || {};
    if (typeof part.content === 'string') reply.text += part.content;
    const reasoning = part.reasoning_content || part.reasoning;
    if (typeof reasoning === 'string') reply.reasoning += reasoning;
    for (const tc of part.tool_calls || []) {
      if (tc.function && tc.function.arguments) reply.toolArgs += tc.function.arguments;
    }
    if (choice.finish_reason) reply.finishReason = choice.finish_reason;
  }

  /** The reply text, falling back to a tool call's arguments when the model answered with one. */
  static _completionText({ text, toolArgs }) {
    if (text.trim()) return text.trim();
    if (!toolArgs) return '';
    try {
      const args = JSON.parse(toolArgs);
      return String(args.command || args.input || args.content || args.text || toolArgs).trim();
    } catch {
      return toolArgs.trim();
    }
  }

  /**
   * Why a 200 from the completions endpoint carried no reply. Each of these
   * used to resolve to '' and reach the user as "finished without producing a
   * reply", which is what a relay's in-band error looked like.
   */
  static _emptyCompletionReason({ error, reasoning, finishReason }, { streamed, body } = {}) {
    if (error) return error;
    if (reasoning) {
      return finishReason === 'length'
        ? 'The model ran out of output tokens while still reasoning, before it wrote an answer.'
        : 'The model returned reasoning but no answer.';
    }
    if (finishReason) return `The model returned no text (finish_reason: ${finishReason}).`;
    if (streamed) return 'The LLM API stream ended without any reply text.';
    // Lines that start with a colon are a stream's keep-alive comments: a relay
    // that sent nothing else was quoted as ": keepalive".
    const snippet = String(body || '').split(/\r?\n/).filter((l) => !l.startsWith(':')).join('\n').trim().slice(0, 200);
    return snippet
      ? `The LLM API response had no reply in it: ${snippet}`
      : 'The LLM API returned an empty response.';
  }
}

CodexAdapter.guestModelArgs = guestModelArgs;
CodexAdapter.NO_FINAL_ANSWER_NOTE = '_Codex ran its commands after writing this and ended the turn without a final answer. Ask again if the result is missing._';

module.exports = CodexAdapter;
