/**
 * OpenCode 2.x for the OpenCode adapter, over the Agent Client Protocol.
 *
 * OpenCode 2.x (the desktop app's `opencode-cli`, npm `@opencode/cli`) changed
 * its command line: the 1.x `run --format json` stream this adapter parses
 * moved, and its sessions and saved keys live where the 1.x CLI cannot read
 * them. It does serve ACP (`opencode acp`), which is a protocol rather than an
 * output format. When a 2.x CLI is on the machine, OpenCodeAdapter hands each
 * message here (opencode.js _handleMessage); otherwise it runs 1.x as before.
 *
 * One `acp` process per message, as the Kiro adapter does:
 *   initialize → session/resume (this channel's session) | session/new
 *   → set the model and mode → session/prompt, streaming session/update into
 *   the channel → end the process with everything it started.
 *
 * What carries over from the 1.x path: the agent's environment (its API keys
 * and OPENCODE_CONFIG_CONTENT reach 2.x the same way), the gateway provider
 * written into the project's .opencode/opencode.json, the workspace briefing,
 * the conversation an agent was joined from, imported local sessions, routine
 * runs starting fresh, and the failure categories and wording (with 2.x
 * advice where it differs). What 2.x adds: the keys and models the user set
 * up in the OpenCode app work as they are.
 *
 * Workspace tools reach OpenCode as an MCP server in session/new's
 * `mcpServers`; the workspace token travels in that server's env over stdin.
 * The briefing goes into the conversation (ACP has no system prompt field), so
 * it never holds the token.
 *
 * Verified CLI behaviour is listed in opencode-acp-runtime.js.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { spawn } = require('../wsl');

const { AcpClient, AcpRpcError, AcpTimeoutError } = require('./acp-client');
const { formatAttachmentsForPrompt, redactSecrets } = require('./utils');
const { buildOpenCodeSystemPrompt } = require('./workspace-prompt');
const { rememberWorkspaceSessions } = require('../session-origins');
const { descendantsOf, parseProcessTable } = require('./qoder-runtime');
const { truncate } = require('./kiro-runtime');
const {
  OPENCODE_V2_VERIFIED_VERSION,
  ACP_PROTOCOL_VERSION,
  WORKSPACE_MCP_NAME,
  configOption,
  chooseModel,
  interpretUpdate,
  permissionOutcome,
  providerErrorText,
  isStaleSessionError,
  isModelNotFoundError,
  rpcErrorText,
  toAcpMcpServer,
} = require('./opencode-acp-runtime');

const IS_WINDOWS = process.platform === 'win32';
const WORKSPACE_MCP_BIN = path.resolve(__dirname, '..', '..', 'bin', 'agent-connector.js');

// initialize + session/new start OpenCode and every MCP server it is handed.
const HANDSHAKE_TIMEOUT_MS = 120000;
// Idle watchdog, as in the Kiro adapter: no frame for ~30s nudges the
// channel, ~5 min ends a run that is probably wedged. Paused while a tool runs.
const WATCHDOG_INTERVAL_MS = 15000;
const WATCHDOG_NUDGE_AT = 2;
const WATCHDOG_MAX = 20;
const STOP_GRACE_MS = 3000;
const CANCEL_GRACE_MS = 1500;
const STDERR_CAP = 8000;
// How long OpenCode gets to load its model list before the one retry.
const CATALOG_RETRY_MS = 3000;
const THINKING_PREVIEW = 600;

/** What a failed turn's error says, whichever way the ACP client raised it. */
function errorText(e) {
  if (e instanceof AcpRpcError) return rpcErrorText(e.rpcError);
  if (e instanceof AcpTimeoutError) return `${e.message} (timed out)`;
  return (e && e.message) || '';
}

/** Where the wording for OpenCode 2.x differs from the 1.x messages. */
const V2_FAILURE_MESSAGES = {
  cli_not_executable: 'The OpenCode 2.x CLI on this device could not be started. Reinstall or update OpenCode (or the OpenCode app), then retry.',
  model_not_found: "This agent's model is not one OpenCode offers on this device. Choose a model OpenCode lists (`opencode models`) for this agent, or connect that model's provider in OpenCode, then retry.",
  credential_missing: "OpenCode has no sign-in or API key for this agent's model. Connect the provider in the OpenCode app (or run `opencode auth login`), or add an API key in this agent's settings, then retry.",
  auth_failed: "The model's provider rejected OpenCode's credentials. Check the provider's key or sign-in in the OpenCode app (or `opencode auth login`), or the API key in this agent's settings, then retry.",
  provider_not_configured: "OpenCode has no provider set up for this agent's model. Connect one in the OpenCode app (or `opencode auth login`), or choose another model, then retry.",
  timeout: 'OpenCode produced no output for about 5 minutes and was stopped. Try a smaller task, or check OpenCode on this device.',
  unsupported_version: 'This OpenCode 2.x CLI does not serve the Agent Client Protocol the way OpenAgents expects. Update OpenCode, then retry.',
};

class OpenCodeAcpRunner {
  /** @param {import('./opencode')} adapter - the OpenCodeAdapter this runs for */
  constructor(adapter) {
    this.a = adapter;
    // channel → { sessionId, cwd, briefing }
    this._sessions = {};
    this._sessionsFile = this._sessionsFileFor();
    this._watchdogIntervalMs = WATCHDOG_INTERVAL_MS;
    this._watchdogMax = WATCHDOG_MAX;
    this._handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS;
    this._loadSessions();
  }

  // ------------------------------------------------------------------
  // Sessions: kept apart from the 1.x ones (other ids, other store), and per
  // working directory like them.
  // ------------------------------------------------------------------

  _sessionsFileFor() {
    const a = this.a;
    if (!a.workingDir) return path.join(a.agentHome, 'sessions-v2.json');
    const slug = crypto.createHash('sha256').update(a.workingDir).digest('hex').slice(0, 16);
    return path.join(a.agentHome, `sessions-v2-${slug}.json`);
  }

  _loadSessions() {
    try {
      const data = JSON.parse(fs.readFileSync(this._sessionsFile, 'utf-8'));
      if (data && typeof data === 'object') {
        Object.assign(this._sessions, data);
        rememberWorkspaceSessions('opencode', Object.values(data).map((r) => r && r.sessionId).filter(Boolean));
      }
    } catch { /* none yet */ }
  }

  _saveSessions() {
    try {
      rememberWorkspaceSessions('opencode', Object.values(this._sessions).map((r) => r && r.sessionId).filter(Boolean));
      fs.mkdirSync(path.dirname(this._sessionsFile), { recursive: true });
      fs.writeFileSync(this._sessionsFile, JSON.stringify(this._sessions));
    } catch { /* best effort */ }
  }

  _resumable(channel, cwd) {
    const entry = this._sessions[channel];
    if (!entry || !entry.sessionId) return null;
    if (entry.cwd && cwd && entry.cwd !== cwd) return null;
    return entry;
  }

  _remember(channel, record) {
    if (!record || !record.sessionId) return;
    const prev = this._sessions[channel];
    this._sessions[channel] = record;
    this._saveSessions();
    if (!prev || prev.sessionId !== record.sessionId) {
      this.a._log(`OpenCode 2.x session for channel ${channel}: ${record.sessionId}`);
    }
  }

  _forget(channel) {
    if (this._sessions[channel]) {
      delete this._sessions[channel];
      this._saveSessions();
    }
  }

  // ------------------------------------------------------------------
  // What a turn is started with
  // ------------------------------------------------------------------

  /** The agent's environment, without the 1.x-only database fallback. */
  _env() {
    return { ...(this.a.agentEnv || process.env) };
  }

  _wiresWorkspaceMcp(bin) {
    const a = this.a;
    if (String(bin || '').startsWith('wsl:')) return false;
    return Boolean(a.token && a.workspaceId) && fs.existsSync(WORKSPACE_MCP_BIN);
  }

  /** The workspace MCP server in ACP's stdio shape. */
  _workspaceMcpServer(channel) {
    const a = this.a;
    const args = [WORKSPACE_MCP_BIN, 'mcp-server',
      '--workspace-id', a.workspaceId,
      '--channel-name', channel,
      '--agent-name', a.agentName,
      '--endpoint', a.endpoint];
    const disabled = a.disabledModules || new Set();
    if (disabled.has('files')) args.push('--disable-files');
    if (disabled.has('browser')) args.push('--disable-browser');
    if (disabled.has('knowledge')) args.push('--disable-knowledge');
    const env = { OA_WORKSPACE_TOKEN: a.token };
    const requester = a.requesterEmailFor ? a.requesterEmailFor(channel) : null;
    if (requester) env.OPENAGENTS_REQUESTER_EMAIL = requester;
    return toAcpMcpServer(WORKSPACE_MCP_NAME, { command: process.execPath, args, env });
  }

  /** The model this agent asks for: the workspace's pick, then its own settings. */
  _wantedModel() {
    const a = this.a;
    return String(a.workspaceModel || '').trim() || a._resolveModel();
  }

  /** Recent channel chat, to seed a fresh session (a resumed one has it). */
  async _channelRecap(channel, currentMessage) {
    const a = this.a;
    try {
      const messages = await a.client.getRecentMessages(a.workspaceId, channel, a.token, 30);
      if (!messages || !messages.length) return null;
      const lines = [];
      for (const m of messages) {
        const mt = m.messageType || 'chat';
        if (mt === 'status' || mt === 'thinking' || mt === 'loading' || mt === 'todos') continue;
        const text = (m.content || '').trim();
        if (!text || text === currentMessage) continue;
        const who = m.senderType === 'human' ? (m.senderName || 'user') : (m.senderName || 'agent');
        lines.push(`[${who}] ${truncate(text, 800)}`);
      }
      if (!lines.length) return null;
      return 'Recent conversation in this channel for context:\n\n' + lines.slice(-12).join('\n');
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------
  // Message handling
  // ------------------------------------------------------------------

  /**
   * Answer one message on OpenCode 2.x.
   * @param {object} msg - as BaseAdapter hands it to _handleMessage
   * @param {{bin: string, version: string|null}} cli
   */
  async handleMessage(msg, cli) {
    const a = this.a;
    const bin = cli.bin;
    const mcp = this._wiresWorkspaceMcp(bin);

    let content = (msg.content || '').trim();
    const attText = formatAttachmentsForPrompt(msg.attachments || [], mcp ? 'mcp' : undefined);
    if (attText) content = content ? content + attText : attText.trim();
    if (!content) return;

    const channel = msg.sessionId || a.channelName;
    const sender = msg.senderName || msg.senderType || 'user';
    a._log(`Processing message from ${sender} in ${channel} on OpenCode ${cli.version || '2.x'}: ${a._redact(truncate(content, 80))}`);
    if (cli.version && cli.version !== OPENCODE_V2_VERIFIED_VERSION && !this._versionNoted) {
      this._versionNoted = true;
      a._log(`OpenCode ${cli.version} (ACP verified against ${OPENCODE_V2_VERIFIED_VERSION})`);
    }
    // Every routine fire carries its full instructions: a new session each
    // time, still saved so a reply in the routine thread continues that run.
    const fresh = sender === 'system:routine' || a._freshChannels.has(channel);
    a._freshChannels.delete(channel);

    await a._autoTitleAndSendStatus(channel, content);

    const cwd = a._resolveCwd();
    try {
      fs.accessSync(cwd, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      await this._fail(channel, 'cwd_unavailable', '', `cannot access ${cwd}`);
      return;
    }
    // A custom OpenAI-compatible gateway is declared in the project's
    // .opencode/opencode.json, which 2.x reads as 1.x does.
    a._ensureCustomProviderConfig(cwd);

    const wanted = this._wantedModel();
    const secrets = a._knownSecrets();
    const env = this._env();
    const mcpServers = mcp ? [this._workspaceMcpServer(channel)] : [];
    const browserEnabled = typeof a.getBrowserEnabled === 'function' ? await a.getBrowserEnabled() : false;
    const briefing = buildOpenCodeSystemPrompt({
      agentName: a.agentName,
      workspaceId: a.workspaceId,
      channelName: channel,
      endpoint: a.endpoint,
      token: a.token,
      mode: a._mode,
      model: wanted || null,
      disabledModules: a.disabledModules,
      browserEnabled,
      workspaceMcp: mcp,
      ...a.pinnedPromptOpts(channel),
    });
    const briefingHash = crypto.createHash('sha256').update(briefing).digest('hex').slice(0, 16);

    // One retry: a remembered session OpenCode no longer has is replaced by a
    // new one, seeded from the channel recap, rather than failing the message.
    let catalogWaited = false;
    // Read once: _seedTranscript hands an imported conversation over only the
    // first time it is asked, and the catalog retry below needs it again.
    let seed;
    for (let attempt = 0; attempt < 2; attempt++) {
      const resumable = attempt === 0 && !fresh ? this._resumable(channel, cwd) : null;
      const blocks = [];
      if (!resumable || resumable.briefing !== briefingHash) {
        blocks.push({ type: 'text', text: `<openagents_workspace_briefing>\n${briefing}\n</openagents_workspace_briefing>` });
      }
      // Every turn, not only a new session's: a guest's turn takes the file away.
      a._ensureWorkspaceSkill(channel);
      if (!resumable) {
        if (seed === undefined) seed = a._seedTranscript(channel, {
          known: this._sessions,
          binary: bin,
          exportArgs: (id) => ['session', 'export', id],
          env,
        }) || '';
        if (seed) blocks.push({ type: 'text', text: seed });
        const recap = await this._channelRecap(channel, content);
        if (recap) blocks.push({ type: 'text', text: recap });
      }
      blocks.push({ type: 'text', text: content });

      const run = await this._runTurn({
        channel, bin, cwd, env, resumeId: resumable ? resumable.sessionId : null,
        mcpServers, blocks, secrets, wanted,
      });

      if (run.staleSession) {
        a._log(`OpenCode session ${resumable && resumable.sessionId} is gone — starting a new one`, 'warn');
        this._forget(channel);
        if (attempt === 0) {
          await a.sendStatus(channel, 'Previous OpenCode session was unavailable — starting a new one.');
          continue;
        }
      }

      const record = run.sessionId ? { sessionId: run.sessionId, cwd, briefing: briefingHash } : null;

      if (run.userStopped || a._stoppingChannels.has(channel)) {
        // A cancelled session stays resumable, so the channel keeps its thread.
        if (record) this._remember(channel, record);
        a._stoppingChannels.delete(channel);
        return;
      }
      if (run.modelMissing) {
        // Nothing was sent: the session holds only what this turn would have
        // added, so it is not kept.
        const near = run.modelMissing.suggestions && run.modelMissing.suggestions.length
          ? ` Models with a similar name: ${run.modelMissing.suggestions.join(', ')}.` : '';
        await this._fail(channel, 'model_not_found', `"${wanted}" is not among the models OpenCode offers on this device.${near}`,
          `model ${wanted} not offered`);
        return;
      }
      if (run.spawnError) {
        await this._fail(channel, 'cli_not_executable', redactSecrets(run.spawnError, secrets), run.spawnError);
        return;
      }
      if (run.watchdog) {
        if (record) this._remember(channel, record);
        await this._fail(channel, 'timeout', '', 'no ACP frame for ~5 minutes');
        return;
      }
      if (run.error) {
        // OpenCode was still loading its model list, so nothing was sent:
        // `No models are available: {"errorName":"CatalogNotReady"}` (daily
        // errors dashboard, 2026-12-30). Give it a moment and ask once more.
        if (!catalogWaited && !run.anyOutput && /CatalogNotReady/.test(errorText(run.error))) {
          catalogWaited = true;
          a._log(`OpenCode's model list is not ready yet in ${channel}; trying again`, 'warn');
          await new Promise((r) => setTimeout(r, this._catalogRetryMs ?? CATALOG_RETRY_MS));
          // The agent was stopped meanwhile. No process was registered for
          // stop() to end and report on, so say it here.
          if (a.wasStopRequested()) {
            await a.sendStatus(channel, 'Task interrupted — daemon restarting. Send another message to continue.');
            return;
          }
          attempt--;
          continue;
        }
        // A failure after the model answered still delivers the answer.
        if (record && run.anyOutput) this._remember(channel, record);
        const verdict = this._classify(run, secrets);
        a._log(`OpenCode 2.x failure [${verdict.category}] in ${channel}: ${a._redact(verdict.diagnostic).slice(0, 300)}`, 'error');
        if (run.text && verdict.category !== 'auth_failed' && verdict.category !== 'credential_missing') {
          const messages = { ...a._failureMessages(), ...V2_FAILURE_MESSAGES };
          await a.sendResponse(channel, `${run.text}\n\n_${messages[verdict.category] || messages.unknown_error}_`);
        } else {
          await this._fail(channel, verdict.category, verdict.detail, verdict.diagnostic, verdict.explained);
        }
        return;
      }

      if (record) this._remember(channel, record);
      if (!run.text) {
        await this._fail(channel, 'empty_response', '', `stopReason ${run.stopReason}`);
        return;
      }
      await a.sendResponse(channel, this._finalText(run));
      return;
    }
  }

  /** The reply for a finished turn, with a note when it did not end normally. */
  _finalText(run) {
    const text = run.text || '';
    if (run.stopReason === 'max_tokens') return `${text}\n\n_OpenCode stopped at the model's output token limit._`;
    if (run.stopReason === 'max_turn_requests') return `${text}\n\n_OpenCode stopped at its per-turn request limit._`;
    return text;
  }

  /** A failed turn → OpenCode's failure taxonomy, with what OpenCode said the cause was. */
  _classify(run, secrets) {
    const text = errorText(run.error);
    const cause = run.providerError ? providerErrorText(run.providerError) : '';
    const hay = [text, cause, run.stderr].filter(Boolean).join('\n');
    const verdict = this.a.constructor._classifyFailure({ code: run.exitCode, stderr: redactSecrets(hay, secrets) });
    // The provider's own sentence beats the generic RPC message.
    if (cause && !verdict.explained) verdict.detail = redactSecrets(cause, secrets).slice(0, 300);
    return verdict;
  }

  async _fail(channel, category, detail, diagnostic, explained = false) {
    const a = this.a;
    if (diagnostic) a._log(`OpenCode 2.x failure [${category}] in ${channel}: ${a._redact(String(diagnostic)).slice(0, 300)}`, 'error');
    await a._sendClassifiedError(channel, category, detail, explained, { ...a._failureMessages(), ...V2_FAILURE_MESSAGES });
  }

  // ------------------------------------------------------------------
  // One turn over ACP
  // ------------------------------------------------------------------

  /** Spawn `<cli> acp`. Isolated for testing. */
  _spawn(bin, args, { cwd, env }) {
    return spawn(bin, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group: a stop reaches OpenCode and the MCP servers and
      // shell commands it started.
      detached: !IS_WINDOWS,
      windowsHide: true,
    });
  }

  /**
   * Start `acp`, open or resume the channel's session, set model and mode,
   * send the prompt, stream its updates into the channel, end the process.
   *
   * @returns {Promise<object>} { stopReason, text, sessionId, anyOutput,
   *   userStopped, staleSession, modelMissing, error, providerError, stderr,
   *   watchdog, spawnError, exitCode }
   */
  async _runTurn({ channel, bin, cwd, env, resumeId, mcpServers, blocks, secrets, wanted }) {
    const a = this.a;
    if (a._stoppedBeforeStart(channel)) return { userStopped: true };

    let proc;
    try {
      proc = this._spawn(bin, ['acp'], { cwd, env });
    } catch (e) {
      return { spawnError: (e && e.message) || 'spawn failed' };
    }
    proc.__opencodeV2 = true;
    a._log(`Spawning: ${path.basename(bin)} acp (cwd=${cwd})`);
    a._channelProcesses[channel] = proc;

    let stderr = '';
    if (proc.stderr) {
      proc.stderr.on('error', () => {});
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => { stderr = truncate(stderr + chunk, STDERR_CAP); });
    }
    let spawnError = null;
    proc.on('error', (e) => { spawnError = (e && e.message) || 'spawn failed'; });

    // ── stream state ──
    let segment = '';          // text since the last tool call — the reply
    const earlier = [];        // narration before tool calls, kept as a fallback
    let thought = '';
    let anyOutput = false;
    let lastLabel = null;
    let providerError = null;
    let retryNoted = false;
    let replaying = false;     // session/load replays history before it answers
    const toolsInFlight = new Set();
    const tools = {};          // toolCallId → { toolKind, label, posted }
    const toolNames = {};      // toolCallId → name from its tool_call
    let pending = Promise.resolve();
    const post = (fn) => { pending = pending.then(fn).catch(() => {}); };

    const flushThought = () => {
      const t = thought.trim();
      thought = '';
      if (t) post(() => a.sendThinking(channel, redactSecrets(truncate(t, THINKING_PREVIEW), secrets)));
    };
    const flushNarration = () => {
      const t = segment.trim();
      segment = '';
      if (!t) return;
      earlier.push(t);
      post(() => a.sendThinking(channel, redactSecrets(truncate(t, THINKING_PREVIEW), secrets)));
    };
    const postLabel = (id, label, name, shell) => {
      if (id && tools[id]) tools[id].posted = true;
      // Tool-activity privacy (issue #1349): the tool name posts on its own
      // when the mode holds the detailed label back.
      const text = a.formatToolActivity(name, null, { shell, render: () => label });
      if (text && text !== lastLabel) {
        lastLabel = text;
        post(() => a.sendStatus(channel, text));
      }
    };

    let lastFrameAt = Date.now();
    const onNotification = (method, params) => {
      if (method !== 'session/update' || replaying) return;
      const ev = interpretUpdate(params, secrets, toolNames);
      switch (ev.kind) {
        case 'message':
          anyOutput = true;
          segment += ev.text;
          break;
        case 'thought':
          anyOutput = true;
          thought += ev.text;
          break;
        case 'tool_start':
          anyOutput = true;
          flushThought();
          flushNarration();
          if (ev.id) {
            toolsInFlight.add(ev.id);
            if (ev.name) toolNames[ev.id] = ev.name;
            if (!tools[ev.id]) tools[ev.id] = { toolKind: ev.toolKind, label: ev.label, name: ev.name, shell: ev.shell, posted: false };
          }
          // The tool's name alone waits for the update that says what it does.
          if (ev.detailed || !ev.id) postLabel(ev.id, ev.label, ev.name, ev.shell);
          break;
        case 'tool_progress':
          if (ev.id && tools[ev.id] && !tools[ev.id].posted && ev.detailed) {
            postLabel(ev.id, ev.label, tools[ev.id].name, ev.shell);
          }
          break;
        case 'tool_end':
          if (ev.id) {
            toolsInFlight.delete(ev.id);
            if (tools[ev.id] && !tools[ev.id].posted) {
              postLabel(ev.id, tools[ev.id].label, tools[ev.id].name, tools[ev.id].shell);
            }
          } else {
            toolsInFlight.clear();
          }
          break;
        case 'plan':
          if (ev.todos.length) post(() => a.sendTodos(channel, ev.todos));
          break;
        case 'retry':
          if (ev.error) providerError = ev.error;
          if (ev.error && !retryNoted) {
            retryNoted = true;
            const why = redactSecrets(truncate(providerErrorText(ev.error), 200), secrets);
            post(() => a.sendStatus(channel, `OpenCode is retrying the model provider${why ? ` (${why})` : ''}...`));
          }
          break;
        case 'provider_error':
          providerError = ev.error;
          break;
        case 'compacting':
          post(() => a.sendStatus(channel, 'OpenCode is summarizing the conversation to fit the model...'));
          break;
        default:
          break;
      }
    };

    const onRequest = (method, params) => {
      if (method === 'session/request_permission') {
        const id = params && params.toolCall && params.toolCall.toolCallId;
        const answer = permissionOutcome(params, { mode: a._mode, toolKind: id && tools[id] ? tools[id].toolKind : null });
        if (a._mode === 'plan' && answer.outcome.optionId && /^reject/.test(answer.outcome.optionId)) {
          a._log(`Plan mode: refused ${truncate((params.toolCall && params.toolCall.title) || 'a tool call', 80)}`);
        }
        return answer;
      }
      return undefined; // fs/* and terminal/* are not advertised
    };

    const client = new AcpClient(proc, {
      onNotification,
      onRequest,
      onActivity: () => { lastFrameAt = Date.now(); },
      onUnparsed: (line) => a._log(`Unparsed OpenCode output (ignored): ${redactSecrets(truncate(line, 200), secrets)}`),
    });

    let settle;
    const run = { proc, client, sessionId: null, done: false, settled: new Promise((r) => { settle = r; }) };
    proc.__acpRun = run;

    let silences = 0;
    let killedByWatchdog = false;
    const watchdog = setInterval(() => {
      if (toolsInFlight.size) { silences = 0; return; }
      if (Date.now() - lastFrameAt < this._watchdogIntervalMs) return;
      silences += 1;
      if (silences === WATCHDOG_NUDGE_AT) post(() => a.sendStatus(channel, 'still working...'));
      if (silences >= this._watchdogMax) {
        a._log('No output for ~5 minutes — ending a wedged OpenCode run', 'warn');
        killedByWatchdog = true;
        void this._killTree(proc);
      }
    }, this._watchdogIntervalMs);

    const result = {
      stopReason: null, text: '', sessionId: null, anyOutput: false, userStopped: false,
      staleSession: false, modelMissing: null, error: null, providerError: null, stderr: '', watchdog: false,
    };

    try {
      const hs = { timeoutMs: this._handshakeTimeoutMs };
      const init = await client.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'openagents', version: this._clientVersion() },
      }, hs);
      const caps = (init && init.agentCapabilities) || {};
      const canResume = !!(caps.sessionCapabilities && caps.sessionCapabilities.resume);

      let sessionId = null;
      let opened = null;
      if (resumeId && (canResume || caps.loadSession)) {
        try {
          if (canResume) {
            opened = await client.request('session/resume', { sessionId: resumeId, cwd, mcpServers }, hs);
          } else {
            replaying = true;
            opened = await client.request('session/load', { sessionId: resumeId, cwd, mcpServers }, hs);
          }
          sessionId = resumeId;
        } catch (e) {
          if (e instanceof AcpRpcError && isStaleSessionError(e.rpcError)) {
            result.staleSession = true;
            return result;
          }
          throw e;
        } finally {
          replaying = false;
        }
      } else {
        opened = await client.request('session/new', { cwd, mcpServers }, hs);
        sessionId = opened && opened.sessionId;
        if (!sessionId) throw new Error('OpenCode did not return a session id');
      }
      run.sessionId = sessionId;
      result.sessionId = sessionId;

      const options = (opened && opened.configOptions) || [];
      const choice = chooseModel(options, wanted);
      if (choice.missing) {
        result.modelMissing = choice;
        return result;
      }
      const current = configOption(options, 'model');
      if (choice.value && (!current || current.currentValue !== choice.value)) {
        try {
          await client.request('session/set_config_option', { sessionId, configId: 'model', value: choice.value }, hs);
        } catch (e) {
          if (e instanceof AcpRpcError && isModelNotFoundError(e.rpcError)) {
            result.modelMissing = { value: null, missing: true, suggestions: [] };
            return result;
          }
          throw e;
        }
      } else if (!choice.value && current) {
        a._log(`No model configured for this agent — OpenCode runs its default (${current.currentValue})`);
      }
      // Plan mode is OpenCode's own read-only `plan` agent.
      const modeOption = configOption(options, 'mode');
      const mode = a._mode === 'plan' ? 'plan' : 'build';
      const modeValues = modeOption && Array.isArray(modeOption.options) ? modeOption.options.map((o) => o && o.value) : [];
      if (modeOption && modeOption.currentValue !== mode && modeValues.includes(mode)) {
        await client.request('session/set_config_option', { sessionId, configId: 'mode', value: mode }, hs);
      }

      if (a._stoppingChannels.has(channel)) {
        result.userStopped = true;
        return result;
      }

      const answer = await client.request('session/prompt', { sessionId, prompt: blocks });
      result.stopReason = (answer && answer.stopReason) || 'end_turn';
    } catch (e) {
      result.error = e;
    } finally {
      run.done = true;
      clearInterval(watchdog);
      settle();
      flushThought();
      await pending;
      result.text = segment.trim() || earlier.join('\n\n').trim();
      result.anyOutput = anyOutput;
      result.providerError = providerError;
      result.watchdog = killedByWatchdog;
      result.userStopped = result.userStopped || a._stoppingChannels.has(channel) || result.stopReason === 'cancelled';
      client.close('turn finished');
      await this._killTree(proc);
      if (a._channelProcesses[channel] === proc) delete a._channelProcesses[channel];
      result.stderr = redactSecrets(stderr, secrets);
      result.exitCode = proc.exitCode;
      // A CLI that never started also fails `initialize`; the spawn error
      // is the one that explains it.
      if (spawnError) result.spawnError = spawnError;
    }
    return result;
  }

  _clientVersion() {
    try { return require('../../package.json').version || '0.0.0'; } catch { return '0.0.0'; }
  }

  // ------------------------------------------------------------------
  // Stop
  // ------------------------------------------------------------------

  /**
   * End a turn's `acp` and everything it started. A turn still running is
   * cancelled through ACP first, so the session records the interruption and
   * stays resumable. Resolves true once the process is gone.
   */
  async stopProcess(proc) {
    if (!proc || proc.exitCode !== null || proc.signalCode) return true;
    const run = proc.__acpRun;
    if (run && run.client && run.sessionId && !run.client.closed && !run.done) {
      run.client.notify('session/cancel', { sessionId: run.sessionId });
      await Promise.race([run.settled, sleep(CANCEL_GRACE_MS)]);
    }
    return this._killTree(proc);
  }

  async _killTree(proc) {
    if (!proc || proc.exitCode !== null || proc.signalCode) return true;
    if (IS_WINDOWS) {
      this._taskkill(proc.pid);
      let exited = await waitExit(proc, STOP_GRACE_MS);
      if (!exited) {
        try { proc.kill(); } catch {}
        exited = await waitExit(proc, 1000);
      }
      return exited;
    }
    const groups = new Set([proc.pid]);
    const pids = new Set();
    for (const d of descendantsOf(this._processTable(), proc.pid)) {
      pids.add(d.pid);
      if (d.pgid > 1 && d.pgid !== process.pid) groups.add(d.pgid);
    }
    const signal = (sig) => {
      for (const g of groups) { try { process.kill(-g, sig); } catch {} }
      for (const p of pids) { try { process.kill(p, sig); } catch {} }
      try { proc.kill(sig); } catch {}
    };
    signal('SIGTERM');
    if (await waitExit(proc, STOP_GRACE_MS) && ![...pids].some(alive)) return true;
    signal('SIGKILL');
    return waitExit(proc, 1000);
  }

  /** Kill a Windows process tree. Isolated for testing. */
  _taskkill(pid) {
    // stdio ignored: a process that ended after the cancel makes taskkill
    // print "not found" (in the console's codepage) into the daemon's stderr.
    try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { timeout: 5000, windowsHide: true, stdio: 'ignore' }); } catch {}
  }

  /** The process table as { pid, ppid, pgid } rows. Isolated for testing. */
  _processTable() {
    try {
      return parseProcessTable(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf-8', timeout: 3000 }));
    } catch {
      return [];
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

function waitExit(proc, ms) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode) { resolve(true); return; }
    const t = setTimeout(() => resolve(proc.exitCode !== null || !!proc.signalCode), ms);
    proc.once('exit', () => { clearTimeout(t); resolve(true); });
  });
}

module.exports = { OpenCodeAcpRunner, V2_FAILURE_MESSAGES };
