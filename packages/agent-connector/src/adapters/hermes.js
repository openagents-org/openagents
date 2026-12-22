/**
 * Hermes adapter for OpenAgents workspace.
 *
 * Bridges Nous Research's Hermes Agent CLI (https://github.com/NousResearch/hermes-agent)
 * to an OpenAgents workspace by spawning `hermes chat -q <prompt> -Q` per
 * incoming message and posting the response back to the workspace channel.
 *
 * Mirrors the Python adapter at openagents-sdk/src/openagents/adapters/hermes.py:
 * - per-channel Hermes session IDs persisted to ~/.openagents/sessions/
 * - profile auto-detection from the agent name (falls back to 'default')
 * - workspace context injection (identity + recent history + agent roster)
 * - subprocess isolation (hermes manages its own HERMES_HOME per profile)
 *
 * One workspace thread is one Hermes session, resumed with `--resume` on every
 * later message. Two rules keep that session — and the provider's prompt cache
 * behind it — worth resuming:
 * - a session is only given up when Hermes says it no longer exists. A turn
 *   that fails, runs out of iterations or is stopped still belongs to it;
 * - the workspace instructions ride alongside the conversation as a prefill
 *   message instead of being written into it again with every user message.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { rememberWorkspaceSessions } = require('../session-origins');
const os = require('os');
const path = require('path');
const { execSync, execFile } = require('child_process');
// spawn() here is the WSL bridge from ../wsl: same signature as
// child_process.spawn, and a straight pass-through unless the resolved CLI
// lives on the other side of the Windows/WSL boundary.
const { spawn, bridgeSpawn, isWslBinary, toWslPath, toWindowsPath, windowsBinaryKind } = require('../wsl');

const BaseAdapter = require('./base');
const { buildOpenclawSystemPrompt } = require('./workspace-prompt');
const { isRecapEligible } = require('./decision-log');
const { REASON } = require('./health-status');
const { whichBinary, whereBinary } = require('../paths');
const { classifyRunFailure, classifyFailureText, classifiedError, isClassifiedError } = require('./run-failure');
const { configuredModel } = require('../agent-model');
const { maskSecretValues } = require('./utils');

const IS_WINDOWS = process.platform === 'win32';
/** The variable each run hands its key in; every agent's provider names it as key_env. */
const PROVIDER_KEY_ENV = 'OPENAGENTS_HERMES_API_KEY';
// `hermes config set` calls from all Hermes agents in this process, one at a time.
let configWrites = Promise.resolve();
let legacyEndpointReleased = false;
/** A Windows launcher script, which Node runs only through cmd.exe. */
const isWindowsShim = (file) => /\.(cmd|bat)$/i.test(String(file || ''));
const HERMES_INSTALL_HINT = IS_WINDOWS
  ? 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.ps1 | iex"'
  : 'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash';
const SESSION_ID_RE = /session_id:\s*(\S+)/;
const SESSION_LINE_RE = /^session_id:\s*\S+$/;
// Hermes validates the toolsets in its own config.yaml before the turn starts
// and prints this to stdout, ahead of the reply, when one is unknown to the
// installed version (e.g. `messaging` left over in `platform_toolsets.cli`).
const TOOLSET_WARNING_RE = /^Warning: Unknown toolsets:/;
// Status lines Hermes prints to stdout ahead of the reply: a model name it
// rewrote ("⚠️  Normalized model 'deepseek-flash' to 'deepseek-v4-flash' for
// deepseek.") and context compaction ("⟳ compacting context…"). Posted as the
// reply's first line, the warning sign made a good answer read as an error
// (daily errors dashboard, 2026-12-09).
// Whole lines only (a token count after the compaction line is allowed), so
// a reply that starts on the same line is never cut.
const STATUS_LINE_RE = /^(?:\u26a0\ufe0f?\s*Normalized model '[^'\n]*' to '[^'\n]*'(?: for [^\n]+?)?\.?|\u27f3\s*compacting context(?:\u2026|\.{3})?(?:\s*(?:\([^)\n]*\)|[\d.,]+k?(?:\s*tokens)?(?:\s*(?:\u2192|->)\s*[\d.,]+k?(?:\s*tokens)?)?))?)$/i;
// What Hermes prints, in place of a session_id, when `--resume` names a
// session it no longer has. Upstream localises that line
// (t("cli.resume.session_not_found")), so this only matches the English text;
// under another locale a lost session is not recognised as lost.
const SESSION_NOT_FOUND_RE = /session not found/i;
// What Hermes says when a resumed session was opened on credentials that are
// no longer in config.yaml: "This chat can't use the API key it was started
// with any more (model.api_key: removed from config.yaml since this session
// started), so nothing can run in it." A session pins its credentials, so a
// session begun on the device-wide `model:` key an earlier version wrote
// (handed back once each agent got a provider of its own) could never run
// again; only a new session can. English only, like SESSION_NOT_FOUND_RE.
const SESSION_CREDENTIALS_GONE_RE = /(?:can't|cannot) use the (?:API key|credentials?) it was started with|removed from config\.yaml since this session started/i;
const MAX_HISTORY_ENTRIES = 12;
const OPENAGENTS_RULES = [
  '\n## OpenAgents-specific Rules',
  '- Your final text response is posted back to the workspace automatically.',
  '- If you need to ask the user something, ask in normal text. Do not try to open an interactive prompt.',
  '- Do not reveal secrets, tokens, raw auth headers, or internal command lines.',
  '- Keep status concise. Focus on useful output over theatre.',
];
// Hermes sends the messages in this file at the head of every model request
// without storing them in the session.
const PREFILL_ENV = 'HERMES_PREFILL_MESSAGES_FILE';
// The CLI has read that variable since release 0.16.0 of 2026.6.5; 0.15.1
// (2026.5.29) still took the path from config.yaml only. `hermes --version`
// prints the release date as "(YYYY.M.D)"; desktop-app installs print only the
// version ("Hermes Agent v0.21.6 · stable").
const PREFILL_ENV_SINCE = [2026, 6, 5];
const PREFILL_ENV_SINCE_VERSION = [0, 16, 0];
const RELEASE_DATE_RE = /\((\d{4})\.(\d{1,2})\.(\d{1,2})\)/;
const SEMVER_RE = /\bv(\d+)\.(\d+)\.(\d+)\b/;
// Our prefill files, in os.tmpdir(); they carry the workspace token. One left
// behind by a killed daemon is removed at the next start once this old.
const PREFILL_FILE_RE = /^openagents-hermes-[0-9a-f]+\.(?:json|txt)$/;
// The longest message that goes to Hermes as the value of `-q`. Windows caps
// a whole command line at 32,767 characters and refuses a longer one with
// "spawn ENAMETOOLONG"; the message is measured as Node (libuv) quotes it, and
// the rest of the command line (binary, flags, ids) stays well under the
// remaining ~1,700. The workspace instructions alone are ~23,000 characters
// for a Hermes that takes them in the message. Linux caps one argument at
// 128 KiB. A longer message is written to a
// file (PREFILL_FILE_RE, swept the same way) that Hermes reads as the message
// itself with `--query-file` (Hermes 2026.8.18 and later).
const MAX_QUERY_CHARS_WINDOWS = 31000;
const MAX_QUERY_BYTES = 100 * 1024;
const TOO_LONG_FOR_OLD_HERMES = 'This message is too long to pass to Hermes on the command line, and this Hermes '
  + 'is too old to read it from a file (`--query-file`). Update Hermes (run `hermes update` on the device), '
  + 'then send the message again.';
const STALE_PREFILL_MS = 60 * 60 * 1000;
// `prefill_messages_file:` in config.yaml, at top level or under `agent:`.
const CONFIG_PREFILL_RE = /^[ \t]*prefill_messages_file[ \t]*:(.*)$/gm;
const PREFILL_CLOSING = [
  '',
  '---',
  '',
  'The text above is standing context from the OpenAgents workspace, not a message to answer. The conversation follows.',
];

// What a failed `hermes chat` run should tell the channel, per cause. The
// classifier appends the CLI's own words, redacted; see run-failure.js.
const HERMES_GUIDANCE = {
  auth:
    'Hermes could not authenticate. Set LLM_API_KEY (with LLM_BASE_URL and ' +
    'LLM_MODEL) for this agent, or run `hermes setup` on the device to sign in ' +
    'to a provider.',
  quota:
    "The provider is rate-limiting this agent or its quota is exhausted. Wait " +
    'and try again, or use a key with more quota.',
  network:
    'Hermes could not reach its provider from this device. Check the device\'s ' +
    'network, or its proxy, and LLM_BASE_URL if a custom endpoint is set.',
  model:
    'The provider rejected the requested model. Pick another model for this ' +
    'agent, or clear LLM_MODEL to use the profile default.',
  provider:
    'Hermes has no inference provider configured. Set LLM_API_KEY (with ' +
    'LLM_BASE_URL and LLM_MODEL) for this agent, or run `hermes setup` on the ' +
    'device to choose one.',
  config:
    "Hermes's own configuration is invalid — check the profile's config under " +
    'HERMES_HOME, or run `hermes setup` again.',
};

// A provider's refusal of the model id, in the wordings the shared classifier
// (run-failure.js) leaves unlabelled: OpenAI-style "The model `x` does not
// exist or you do not have access to it" / code model_not_found, OpenRouter's
// "x is not a valid model ID", Anthropic's "not_found_error … model: x".
const MODEL_REJECTED_RE = /\bmodel_not_found\b|not a valid model\b|\bmodel\b[^\n]{0,120}\b(?:does not exist|not exist|is not available)\b|\bnot_found_error\b[^\n]{0,40}\bmodel\b/i;

class HermesAdapter extends BaseAdapter {
  /**
   * @param {object} opts - BaseAdapter opts plus:
   * @param {string} [opts.hermesProfile] - explicit Hermes profile, or 'auto'
   * @param {string} [opts.hermesSource]  - `--source` label (default: 'tool')
   * @param {number} [opts.maxTurns]      - `--max-turns` value
   * @param {boolean} [opts.yolo]         - pass `--yolo` to skip prompts
   * @param {Set} [opts.disabledModules]
   */
  constructor(opts) {
    super(opts);
    this.disabledModules = opts.disabledModules || new Set();
    // Pin the channel's glossary into the context prefix.
    this._usesPinnedContext = true;
    this.hermesProfile = this._resolveProfile(opts.hermesProfile, this.agentName);
    this.hermesSource = opts.hermesSource || 'tool';
    this.maxTurns = Number.isInteger(opts.maxTurns) ? opts.maxTurns : 60;
    this.yolo = !!opts.yolo;

    this._channelSessions = {};
    this._channelProcesses = {};
    // A model picked in the workspace that this Hermes's provider refused.
    // While it is still the pick, runs go without `--model`.
    this._refusedPick = null;
    // { bin, ok }: whether the resolved hermes reads PREFILL_ENV.
    this._prefillEnvSupport = null;
    this._sessionsFile = path.join(
      os.homedir(), '.openagents', 'sessions',
      `${this.workspaceId}_${this.agentName}_hermes.json`,
    );
    this._loadSessions();
    HermesAdapter.sweepStalePrefillFiles();

    this._hermesBin = this._findHermesBinary();
    if (this._hermesBin) {
      this._log(`Using Hermes binary: ${this._hermesBin} (profile=${this.hermesProfile})`);
    } else {
      this._log(`Warning: hermes CLI not found. Install: ${HERMES_INSTALL_HINT}`);
    }
  }

  // ------------------------------------------------------------------
  // Binary discovery (multi-tier, matching codex/claude pattern)
  // ------------------------------------------------------------------

  _findHermesBinary() {
    const found = this._locateHermesBinary();
    return IS_WINDOWS ? HermesAdapter.nativeExeFor(found) : found;
  }

  /**
   * The hermes.exe a Windows `.cmd`/`.bat` launcher stands for, else `file`.
   *
   * Every turn runs `hermes chat -q <prompt>` with the prompt as an argument.
   * Node will not start a `.cmd` without a shell (EINVAL since the
   * CVE-2024-27980 fix), and a shell is no answer: cmd.exe re-reads the prompt
   * text, so `&`, `|` or `%` in a message would run as commands. A launcher
   * found first on PATH therefore failed every message with "spawn EINVAL".
   * Looked for, in order: a hermes.exe beside it, an .exe the launcher names
   * (absolute, or relative to its own folder as `%~dp0`), and the native
   * installer's venv.
   */
  static nativeExeFor(file, { exists = fs.existsSync, read = fs.readFileSync, localAppData } = {}) {
    if (!file || !isWindowsShim(file)) return file;
    const dir = path.win32.dirname(file);
    const candidates = [path.win32.join(dir, 'hermes.exe')];
    let text = '';
    try { text = String(read(file, 'utf8')).slice(0, 64 * 1024); } catch {}
    for (const m of text.matchAll(/"?((?:%~?dp0%?\\?|[A-Za-z]:\\)[^"\r\n]*?\.exe)"?/gi)) {
      const named = m[1].replace(/^%~?dp0%?\\?/i, `${dir}\\`);
      candidates.push(path.win32.normalize(named));
    }
    const appData = localAppData || process.env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.win32.join(appData, 'hermes', 'hermes-agent', 'venv', 'Scripts', 'hermes.exe'));
    for (const c of candidates) {
      try { if (exists(c)) return c; } catch {}
    }
    return file;
  }

  _locateHermesBinary() {
    const home = os.homedir();

    // Tier 1: PATH (enriched env so we see the dirs the launcher adds; a fresh
    // install updates the user PATH, which the running daemon won't pick up).
    // windowsHide stops a console window from flashing.
    // Codepage-safe lookup (whereBinary forces UTF-8 output + verifies existence
    // so a non-ASCII/Chinese username isn't mangled into an ENOENT). Native
    // Windows is supported (install.ps1); the installer adds venv\Scripts to the
    // user PATH, which a running daemon won't see — hence the enriched env
    // (whereBinary's default) + the explicit candidates in Tier 2.
    const viaWhere = whereBinary('hermes');
    if (viaWhere) return viaWhere;

    // Tier 2: Common install locations. The native Windows installer
    // (install.ps1) provisions a portable venv and drops hermes.exe under
    // %LOCALAPPDATA%\hermes\hermes-agent\venv\Scripts (with the uv shim in
    // %LOCALAPPDATA%\hermes\bin). The Unix installer uses ~/.local/bin.
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const candidates = IS_WINDOWS ? [
      path.join(localAppData, 'hermes', 'hermes-agent', 'venv', 'Scripts', 'hermes.exe'),
      path.join(localAppData, 'hermes', 'hermes-agent', 'venv', 'Scripts', 'hermes.cmd'),
      path.join(localAppData, 'hermes', 'bin', 'hermes.exe'),
      path.join(localAppData, 'hermes', 'bin', 'hermes.cmd'),
      path.join(home, '.hermes', 'bin', 'hermes.exe'),
      path.join(home, '.hermes', 'bin', 'hermes.cmd'),
      path.join(home, '.hermes', 'bin', 'hermes'),
      path.join(home, '.local', 'bin', 'hermes.exe'),
      path.join(home, '.local', 'bin', 'hermes.cmd'),
      path.join(home, '.local', 'bin', 'hermes'),
    ] : [
      path.join(home, '.hermes', 'bin', 'hermes'),
      path.join(home, '.local', 'bin', 'hermes'),
      '/opt/homebrew/bin/hermes',
      '/usr/local/bin/hermes',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }

    // Tier 3: Deep scan of every known bin dir — which ends inside WSL when
    // nothing native turned up, so a hermes the user set up in their distro is
    // found here and comes back marked for the ../wsl spawn bridge. Native
    // Windows (Tiers 1-2) is still preferred.
    const viaWhich = whichBinary('hermes');
    if (viaWhich) return viaWhich;

    return null;
  }

  /**
   * Preflight gate (run by the daemon before join). Hermes can do nothing
   * without its CLI, so when none can be resolved we surface a precise
   * 'runtime_missing' reason and skip the workspace join — instead of joining,
   * reporting "online" and then failing every message. That contradiction is
   * exactly what users hit: the workspace showed a green hermes and "all set"
   * while the smoke test on the same screen said "Not installed", because
   * `create_agent --install` treats a failed third-party install script as a
   * warning and connects the agent anyway.
   *
   * Re-resolves rather than trusting the constructor's lookup: an install that
   * landed after the daemon started must not need a restart to be seen. NOTE:
   * 'runtime_missing' (binary gone/never landed at run time), NOT
   * 'not_installed' — install detection lives in the installer.
   */
  preflight() {
    if (!this._hermesBin) this._hermesBin = this._findHermesBinary();
    if (!this._hermesBin) {
      return {
        ok: false,
        reason: REASON.RUNTIME_MISSING,
        message: `Hermes CLI not found — install with: ${HERMES_INSTALL_HINT}`,
      };
    }
    this._log(`Hermes CLI resolved: ${this._hermesBin}`);
    return { ok: true };
  }

  _resolveProfile(explicit, agentName) {
    if (explicit && explicit !== '' && explicit !== 'auto') return explicit;
    // Match agent name to an existing ~/.hermes/profiles/<name> if present
    try {
      const profileDir = path.join(os.homedir(), '.hermes', 'profiles', agentName);
      if (fs.existsSync(profileDir)) return agentName;
    } catch {}
    return 'default';
  }

  // ------------------------------------------------------------------
  // Session persistence (per-channel Hermes session IDs)
  // ------------------------------------------------------------------

  _loadSessions() {
    try {
      if (fs.existsSync(this._sessionsFile)) {
        const data = JSON.parse(fs.readFileSync(this._sessionsFile, 'utf-8'));
        if (data && typeof data === 'object') {
          Object.assign(this._channelSessions, data);
          rememberWorkspaceSessions('hermes', Object.values(data));
          this._log(`Loaded ${Object.keys(data).length} Hermes session(s)`);
        }
      }
    } catch {
      this._log('Could not load Hermes sessions file, starting fresh');
    }
  }

  _saveSessions() {
    try {
      rememberWorkspaceSessions('hermes', Object.values(this._channelSessions));
      fs.mkdirSync(path.dirname(this._sessionsFile), { recursive: true });
      fs.writeFileSync(this._sessionsFile, JSON.stringify(this._channelSessions));
    } catch {}
  }

  _forgetSession(channelName) {
    if (!(channelName in this._channelSessions)) return;
    delete this._channelSessions[channelName];
    this._saveSessions();
  }

  // ------------------------------------------------------------------
  // Prompt assembly
  // ------------------------------------------------------------------

  async _getAgentsText() {
    try {
      const agents = await this.client.getAgents(this.workspaceId, this.token);
      if (!Array.isArray(agents) || agents.length === 0) return '';
      const lines = agents
        .map((a) => {
          const name = a.agentName || a.agent_name || a.name;
          if (!name) return null;
          const role = a.role || 'member';
          const status = a.status || 'unknown';
          return `- ${name} (${role}, ${status})`;
        })
        .filter(Boolean);
      return lines.length ? `## Available Workspace Agents\n${lines.join('\n')}` : '';
    } catch {
      return '';
    }
  }

  /**
   * What was said in this channel before the message being answered — for a
   * Hermes session that starts with nothing: a thread the agent joins midway,
   * or one whose earlier session can no longer be resumed. A resumed session
   * holds its own history and is never given this.
   *
   * Bounded, because the whole prompt travels as a single argv entry.
   */
  async _getRecentHistoryText(channelName, currentMessage) {
    try {
      const messages = await this.client.getRecentMessages(
        this.workspaceId, channelName, this.token, 30,
      );
      const lines = (messages || [])
        .filter((m) => isRecapEligible(m, currentMessage))
        .slice(-MAX_HISTORY_ENTRIES)
        .map((m) => {
          const sender = m.senderName || m.senderType || 'unknown';
          return `- ${sender}: ${m.content.trim().slice(0, 400)}`;
        });
      return lines.length ? `## Recent Workspace Messages\n${lines.join('\n')}` : '';
    } catch {
      return '';
    }
  }

  /**
   * The workspace's standing instructions for a channel: who the agent is
   * here, the mode, the workspace API, the pinned decisions and glossary.
   */
  _buildWorkspaceInstructions(channelName) {
    return [
      buildOpenclawSystemPrompt({
        agentName: this.agentName,
        workspaceId: this.workspaceId,
        channelName,
        endpoint: this.endpoint,
        token: this.token,
        mode: this._mode,
        model: this.modelLabel(),
        disabledModules: this.disabledModules,
        ...this.pinnedPromptOpts(channelName),
      }),
      ...OPENAGENTS_RULES,
    ].join('\n').trim();
  }

  /**
   * The prompt for one turn.
   *
   * A session that is starting out is told who else is in the workspace and
   * what was said before; a resumed one has its own history and gets the
   * user's message as it is. `instructions` is only passed when they could not
   * go out as a prefill and have to travel in the message instead.
   */
  async _buildPrompt(channelName, content, resumeId, instructions = '') {
    const parts = [];
    if (instructions) parts.push(instructions);
    if (!resumeId) {
      const [agentsText, historyText] = await Promise.all([
        this._getAgentsText(),
        this._getRecentHistoryText(channelName, content),
      ]);
      if (agentsText) parts.push('\n' + agentsText);
      if (historyText) parts.push('\n' + historyText);
    }
    const context = parts.join('\n').trim();
    if (context) return `${context}\n\n---\n\nUser message:\n${content}`;
    // The prompt is the value of `-q`; one starting with a dash would be read
    // as another flag.
    return content.startsWith('-') ? `User message:\n${content}` : content;
  }

  // ------------------------------------------------------------------
  // Workspace instructions as a Hermes prefill
  // ------------------------------------------------------------------

  /** What `hermes --version` prints; it opens with e.g. "Hermes Agent v0.21.4 (2026.9.24)". */
  _hermesVersionText() {
    const { file, args } = bridgeSpawn(this._hermesBin, ['--version']);
    return new Promise((resolve, reject) => {
      execFile(file, args, {
        env: { ...(this.agentEnv || process.env) },
        timeout: 20000,
        windowsHide: true,
      }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    });
  }

  /** True when a `hermes --version` output names a release that reads PREFILL_ENV. */
  _readsPrefillEnv(versionText) {
    const text = String(versionText || '');
    const atLeast = (have, want) => {
      const i = have.findIndex((n, k) => n !== want[k]);
      return i === -1 || have[i] > want[i];
    };
    const date = RELEASE_DATE_RE.exec(text);
    if (date) return atLeast(date.slice(1, 4).map(Number), PREFILL_ENV_SINCE);
    const ver = SEMVER_RE.exec(text);
    // The old calendar tags (v2026.3.12) are dates, not versions.
    if (ver && Number(ver[1]) < 1000) return atLeast(ver.slice(1, 4).map(Number), PREFILL_ENV_SINCE_VERSION);
    return false;
  }

  /**
   * True when the user already points Hermes at a prefill file of their own,
   * through the variable or `prefill_messages_file` in config.yaml. Setting
   * the variable would replace theirs, so the instructions go in the message.
   */
  _userHasPrefill() {
    const env = this.agentEnv || process.env;
    if (String(env[PREFILL_ENV] || '').trim()) return true;
    const homeEnv = String(env.HERMES_HOME || '').trim();
    const home = homeEnv || (IS_WINDOWS
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes')
      : path.join(os.homedir(), '.hermes'));
    const configs = [path.join(home, 'config.yaml')];
    if (this.hermesProfile && this.hermesProfile !== 'default') {
      configs.push(path.join(home, 'profiles', this.hermesProfile, 'config.yaml'));
    }
    return configs.some((file) => {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
      return HermesAdapter.configHasPrefill(text);
    });
  }

  /** True when a config.yaml text sets `prefill_messages_file` to something. */
  static configHasPrefill(text) {
    for (const m of String(text || '').matchAll(CONFIG_PREFILL_RE)) {
      const value = m[1].replace(/\s#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
      if (value && value !== '~' && value.toLowerCase() !== 'null') return true;
    }
    return false;
  }

  /**
   * Whether this hermes takes its prefill file from the environment. One that
   * does not would simply start without the workspace instructions, so a
   * version that cannot be read counts as too old. Asked once per binary.
   */
  async _supportsPrefillEnv() {
    const known = this._prefillEnvSupport;
    if (known && known.bin === this._hermesBin) return known.ok;
    let ok = false;
    try { ok = this._readsPrefillEnv(await this._hermesVersionText()); } catch {}
    if (!ok) this._log(`This hermes does not read ${PREFILL_ENV}; sending the workspace instructions with each message`);
    this._prefillEnvSupport = { bin: this._hermesBin, ok };
    return ok;
  }

  /**
   * Write the instructions where Hermes will pick them up as a prefill: one
   * user message, placed ahead of the conversation on every model request and
   * never stored in the session.
   *
   * Prepending them to each user message, as this adapter used to, wrote a
   * fresh ~18 KB copy into the session every turn. The provider's prompt cache
   * had never seen that copy, so it was new input each time, and it grew the
   * conversation by that much per message however short the message — towards
   * the point where Hermes compresses the conversation, which rewrites the
   * cached prefix as well. Sending them once per session is not an option
   * either: that compression folds old messages into a "reference only"
   * summary, instructions included. As a prefill they are always there,
   * always current, and identical from one request to the next.
   *
   * Returns the file's path, or null when they have to go in the message.
   */
  async _writePrefill(instructions) {
    if (!(await this._supportsPrefillEnv())) return null;
    if (this._userHasPrefill()) {
      if (!this._userPrefillLogged) {
        this._userPrefillLogged = true;
        this._log('Hermes already has a prefill_messages_file; keeping it and sending the workspace instructions with each message');
      }
      return null;
    }
    const file = path.join(os.tmpdir(), `openagents-hermes-${crypto.randomBytes(8).toString('hex')}.json`);
    const content = [instructions, ...PREFILL_CLOSING].join('\n');
    try {
      // Owner-only: the instructions carry the workspace token.
      fs.writeFileSync(file, JSON.stringify([{ role: 'user', content }]), { mode: 0o600 });
      return file;
    } catch (e) {
      this._log(`Could not write the Hermes prefill file (${e.message}); sending workspace instructions with the message`);
      return null;
    }
  }

  /**
   * Whether `prompt` is too long to pass as the value of `-q` on a command
   * line of `platform`'s kind. On Windows it is measured quoted the way libuv
   * quotes an argument: wrapped in quotes, each `"` escaped, and a run of
   * backslashes doubled where it ends at a `"` or at the end.
   */
  static queryTooLong(prompt, platform = process.platform) {
    const text = String(prompt || '');
    if (platform !== 'win32') return Buffer.byteLength(text, 'utf-8') > MAX_QUERY_BYTES;
    let extra = 2;
    for (const m of text.matchAll(/(\\*)("|$)/g)) {
      if (!m[1] && !m[2]) continue;
      extra += m[1].length + (m[2] ? 1 : 0);
    }
    return text.length + extra > MAX_QUERY_CHARS_WINDOWS;
  }

  /**
   * Whose command-line limit the spawn meets: Windows' for a daemon on
   * Windows and for a hermes.exe started from inside WSL.
   */
  _argvPlatform() {
    return IS_WINDOWS || windowsBinaryKind(this._hermesBin) === 'exe' ? 'win32' : process.platform;
  }

  /** A file of this daemon's, as the path the hermes on the other side of a WSL boundary opens. */
  _pathForHermes(file) {
    if (isWslBinary(this._hermesBin)) return toWslPath(file);
    if (windowsBinaryKind(this._hermesBin) === 'exe') return toWindowsPath(file);
    return file;
  }

  /** Whether this hermes has `chat --query-file`, from its own help; once per binary. */
  async _supportsQueryFile() {
    const known = this._queryFileSupport;
    if (known && known.bin === this._hermesBin) return known.ok;
    let ok = false;
    try {
      const { file, args } = bridgeSpawn(this._hermesBin, ['chat', '--help']);
      const help = await new Promise((resolve, reject) => {
        execFile(file, args, { env: { ...(this.agentEnv || process.env) }, timeout: 20000, windowsHide: true },
          (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
      });
      ok = /--query-file\b/.test(help);
    } catch {}
    this._queryFileSupport = { bin: this._hermesBin, ok };
    return ok;
  }

  /**
   * Write a message too long for the command line to an owner-only file (it
   * can carry the workspace instructions and their token). Hermes reads it
   * once, at startup.
   */
  _writePromptFile(prompt) {
    const file = path.join(os.tmpdir(), `openagents-hermes-${crypto.randomBytes(8).toString('hex')}.txt`);
    fs.writeFileSync(file, prompt, { encoding: 'utf-8', mode: 0o600 });
    this._log(`Message is ${prompt.length} characters, too long for the command line; Hermes reads it from a file`);
    return file;
  }

  // ------------------------------------------------------------------
  // Output parsing
  // ------------------------------------------------------------------

  _parseHermesOutput(raw, meta) {
    let sessionId = null;
    let body = raw;

    // Hermes -Q mode emits session_id to stderr (meta); the response body is
    // on stdout (raw). Older Hermes printed session_id on stdout, so fall
    // back to extracting it from the body when stderr carried none.
    if (meta) {
      const m = SESSION_ID_RE.exec(meta);
      if (m) sessionId = m[1];
    }
    if (!sessionId) {
      const m = SESSION_ID_RE.exec(body);
      if (m) {
        sessionId = m[1];
        body = body.replace(SESSION_ID_RE, '');
      }
    }

    const lines = [];
    for (const line of body.split(/\r?\n/)) {
      const stripped = line.trim();
      if (!stripped) continue;
      if (stripped.startsWith('↻ Resumed session ')) continue;
      // Only before the reply begins: the reply itself may quote the line.
      if (!lines.length && TOOLSET_WARNING_RE.test(stripped)) {
        this._log?.(`Hermes config: ${stripped} (check toolsets in ~/.hermes/config.yaml)`, 'warn');
        continue;
      }
      if (!lines.length && STATUS_LINE_RE.test(stripped)) {
        this._log?.(`Hermes: ${stripped}`);
        continue;
      }
      lines.push(line);
    }
    return { text: lines.join('\n').trim(), sessionId };
  }

  /** Hermes's stderr without the session bookkeeping it prints on every run. */
  _stderrDetail(stderr) {
    return String(stderr || '')
      .split(/\r?\n/)
      .filter((line) => {
        const stripped = line.trim();
        return stripped && !SESSION_LINE_RE.test(stripped) && !stripped.startsWith('↻ Resumed session ');
      })
      .join('\n')
      .trim();
  }

  // ------------------------------------------------------------------
  // Subprocess lifecycle
  // ------------------------------------------------------------------

  _buildHermesCmd(prompt, resumeSessionId, queryFile = null) {
    if (!this._hermesBin) {
      throw new Error(`hermes CLI not found. Install with: ${HERMES_INSTALL_HINT}`);
    }
    const args = [];
    if (this.hermesProfile && this.hermesProfile !== 'default') {
      args.push('-p', this.hermesProfile);
    }
    args.push(
      'chat',
      ...(queryFile ? ['--query-file', queryFile] : ['-q', prompt]),
      '-Q',
      '--source', this.hermesSource,
      '--max-turns', String(this.maxTurns),
    );
    const endpoint = this._endpoint();
    if (endpoint) args.push('--provider', endpoint.provider);
    // One model flag for keyed and signed-in agents alike: the workspace's
    // pick, else the agent's own. Only this invocation, never model.default,
    // which every agent on the same profile reads. Resolved again per turn.
    const model = this.modelLabel();
    if (model) args.push('--model', model);
    if (resumeSessionId) args.push('--resume', resumeSessionId);
    if (this.yolo) args.push('--yolo');
    return args;
  }

  /**
   * The model a run is started on, and whether it is the workspace's pick
   * (`saved`) or the agent's own HERMES_MODEL / LLM_MODEL. Null when Hermes is
   * left on its provider's default: nothing is set, or the pick was refused.
   */
  _runModel() {
    const picked = String(this.workspaceModel || '').trim();
    if (picked) return picked === this._refusedPick ? null : { id: picked, saved: true };
    const own = configuredModel(this.agentType || 'hermes', this.agentEnv);
    return own ? { id: own, saved: false } : null;
  }

  /** What is passed as `--model`, so the agent is never told a model it is not running on. */
  modelLabel() {
    const model = this._runModel();
    return model ? model.id : null;
  }

  /**
   * True for a run the provider turned down for its model before anything
   * came of it. Hermes then prints nothing to stdout and the provider's error
   * to stderr. A turn that printed anything has done work and is not this.
   */
  _modelRefused(run) {
    if (!run || run.stopped || run.exitCode === 0 || run.text || run.missing) return false;
    const kind = classifyFailureText(run.detail, { skip: ['session'] });
    return kind === 'model' || (kind === null && MODEL_REJECTED_RE.test(run.detail || ''));
  }

  /**
   * This agent's own endpoint, or null for one on Hermes's own sign-in.
   *
   * Hermes reads a custom endpoint only from its config.yaml, and once kept a
   * single one for the whole device under `model:`. Every keyed Hermes agent
   * wrote its URL and key there, so the last one saved ran all of them: a
   * second agent on another relay took over the first one's endpoint, and a
   * key rewritten under a running session ended it with
   * "launch_credentials_unavailable". Each agent now has a provider of its
   * own under `providers:`, named for the agent and picked per run with
   * `--provider`; its key is never written to the file but read from this
   * run's environment through the provider's `key_env`.
   */
  _endpoint() {
    const env = this.agentEnv || {};
    const baseUrl = String(env.LLM_BASE_URL || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return null;
    return {
      provider: HermesAdapter.providerName(this.agentName),
      baseUrl,
      apiKey: String(env.LLM_API_KEY || env.OPENAI_API_KEY || '').trim(),
    };
  }

  /**
   * The `providers:` key for an agent. Hermes takes lower-case letters,
   * digits, `-` and `_`; a name that had to be changed to fit gets a short
   * hash of the original, so `Hermes 1` and `hermes-1` stay two providers.
   */
  static providerName(agentName) {
    const raw = String(agentName || '');
    const slug = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 40) || 'agent';
    if (slug === raw) return `openagents-${slug}`;
    const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 6);
    return `openagents-${slug}-${hash}`;
  }

  /**
   * Write this agent's provider into the config.yaml its runs read (its
   * profile's), once per endpoint. `hermes config set` owns the schema and
   * the file's location; writes from every Hermes agent in this daemon are
   * queued, because each is a read-modify-write of the same file and two at
   * once could drop one agent's entry.
   */
  async _ensureProvider(endpoint) {
    const stamp = [this._hermesBin, this.hermesProfile, endpoint.provider, endpoint.baseUrl].join('\n');
    if (this._providerStamp === stamp) return;
    const profile = this.hermesProfile && this.hermesProfile !== 'default' ? ['-p', this.hermesProfile] : [];
    const key = `providers.${endpoint.provider}`;
    const write = async () => {
      HermesAdapter.releaseLegacyEndpoint();
      await this._hermesConfigSet([...profile, 'config', 'set', `${key}.api`, endpoint.baseUrl]);
      await this._hermesConfigSet([...profile, 'config', 'set', `${key}.key_env`, PROVIDER_KEY_ENV]);
    };
    const queued = configWrites.then(write, write);
    configWrites = queued.catch(() => {});
    try {
      await queued;
    } catch (e) {
      throw classifiedError(
        `Hermes could not save this agent's endpoint to its config.yaml: ${this._redact(e && e.message)}`,
      );
    }
    this._providerStamp = stamp;
  }

  /** One `hermes config set …`, in the environment this agent's runs get. */
  _hermesConfigSet(args) {
    const bridged = bridgeSpawn(this._hermesBin, args, { env: { ...(this.agentEnv || process.env) }, windowsHide: true });
    return new Promise((resolve, reject) => {
      execFile(bridged.file, bridged.args, { ...bridged.opts, timeout: 30000 }, (err, _stdout, stderr) => {
        if (err) reject(new Error(String(stderr || '').trim() || err.message));
        else resolve();
      });
    });
  }

  /**
   * Hand back the device-wide `model:` lines an earlier version wrote for a
   * keyed agent (restoreNativeAuth: only while they are still exactly what it
   * wrote). No agent needs them now, and left in place they kept a relay and
   * its key under the user's own `hermes` and every signed-in agent. Once per
   * process.
   */
  static releaseLegacyEndpoint() {
    if (legacyEndpointReleased) return;
    legacyEndpointReleased = true;
    try { HermesAdapter.restoreNativeAuth(); } catch {}
  }

  /**
   * Run one Hermes turn and report what became of it.
   *
   * `sessionId` is what Hermes itself reported for this run. It prints one
   * whenever the turn got as far as the session — finished or not — and none
   * when the turn never began. `detail` is its stderr without that
   * bookkeeping; `stopped` says the user stopped the turn.
   *
   * @returns {Promise<{stopped: boolean, exitCode: number|null, text: string,
   *   sessionId: string|null, detail: string}>}
   */
  async _runHermes(prompt, channelName, resumeId = null, prefillFile = null, queryFile = null) {
    // Stopped while this turn was being prepared: start nothing (no tokens).
    if (this._stoppedBeforeStart(channelName)) {
      return { stopped: true, exitCode: null, text: '', sessionId: null, detail: '' };
    }
    // Only a launcher script was found (nativeExeFor had no hermes.exe to
    // swap in): say so instead of Node's bare "spawn EINVAL".
    if (IS_WINDOWS && isWindowsShim(this._hermesBin) && !isWslBinary(this._hermesBin)) {
      throw classifiedError(
        `Hermes was found only as the launcher script ${this._hermesBin}, which cannot be run ` +
        'with the message as an argument. Reinstall Hermes so that hermes.exe is present, ' +
        `then restart the agent: ${HERMES_INSTALL_HINT}`,
      );
    }

    const endpoint = this._endpoint();
    if (endpoint) await this._ensureProvider(endpoint);
    const args = this._buildHermesCmd(prompt, resumeId, queryFile);
    this._log(`Running hermes (profile=${this.hermesProfile}, channel=${channelName}, resume=${!!resumeId}${endpoint ? `, provider=${endpoint.provider}` : ''})`);

    const env = { ...(this.agentEnv || process.env) };
    if (prefillFile) env[PREFILL_ENV] = prefillFile;
    if (endpoint) env[PROVIDER_KEY_ENV] = endpoint.apiKey;

    // A hermes that lives inside WSL is rewritten to `wsl.exe -e <path> …` by
    // the bridge in ../wsl (which also forces detached off, there being no
    // process group on the far side, and hands the distro the agent's env via
    // WSLENV). hermes then uses its own config — ~/.hermes inside the distro —
    // for model and keys. Nothing to special-case here.
    const proc = spawn(this._hermesBin, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: this.workingDir,
      // No process group on Windows (can't signal one); windowsHide keeps a
      // console from flashing up.
      detached: !IS_WINDOWS,
      windowsHide: true,
    });
    this._channelProcesses[channelName] = proc;

    let stdout = '';
    let stderr = '';
    let spawnError = null;
    proc.stdout.on('data', (d) => { stdout += d.toString('utf-8'); });
    proc.stderr.on('data', (d) => { stderr += d.toString('utf-8'); });

    // 'exit' can fire with output still in the pipes, and the session id is
    // the last thing Hermes prints. 'close' means they are drained — but it
    // never comes while a process the agent left running holds them open, so
    // it is only waited for briefly.
    const exitCode = await new Promise((resolve) => {
      let code = null;
      let drain = null;
      const done = () => { clearTimeout(drain); resolve(code); };
      proc.on('exit', (c) => { code = c; drain = setTimeout(done, 1000); });
      proc.on('close', done);
      proc.on('error', (e) => { spawnError = e; code = -1; done(); });
    });
    delete this._channelProcesses[channelName];

    // Hermes -Q mode: response body on stdout, session metadata
    // (session_id:, resume banner) on stderr — parse both streams.
    const { text, sessionId } = this._parseHermesOutput(stdout, stderr);
    return {
      stopped: this._stopRequestedDuringTurn(channelName),
      exitCode,
      text,
      sessionId,
      detail: spawnError ? spawnError.message : this._stderrDetail(stderr),
      ...(spawnError && spawnError.code === 'ENOENT' ? { missing: true } : {}),
    };
  }

  /**
   * Look the CLI up again when the one found earlier is gone.
   *
   * The path is resolved once and kept. A Hermes that updated or was
   * reinstalled elsewhere since then failed every message with "spawn
   * …\hermes.exe ENOENT" until the daemon restarted (daily errors dashboard,
   * 2026-12-20). Done before a turn, since saving the endpoint and reading
   * `--query-file` support start the CLI too. The old path stays when nothing
   * is found, so the turn names what is missing.
   */
  _refreshHermesBin() {
    const bin = this._hermesBin;
    if (!bin || isWslBinary(bin) || !path.isAbsolute(bin) || fs.existsSync(bin)) return;
    const found = this._findHermesBinary();
    if (!found || found === bin) return;
    this._log(`Hermes is no longer at ${bin}; running ${found}`);
    this._hermesBin = found;
  }

  /** Run Hermes; when its CLI went away since the lookup, once more from where it is now. */
  async _runHermesFound(prompt, channelName, resumeId, prefillFile, queryFile) {
    // This run's own path: another channel may replace the shared one meanwhile.
    const tried = this._hermesBin;
    const run = await this._runHermes(prompt, channelName, resumeId, prefillFile, queryFile);
    if (!run.missing || run.stopped) return run;
    // A missing cwd is reported as the binary's ENOENT too.
    const dir = this.workingDir;
    if (dir && !fs.existsSync(dir)) {
      throw classifiedError(`Hermes could not start: this agent's working directory does not exist (${dir}). `
        + "Create it, or pick another folder in the agent's settings, then try again.");
    }
    // Nothing ran, so running it again repeats no work.
    const found = this._findHermesBinary();
    if (found && found !== tried) {
      this._log(`Hermes is no longer at ${tried}; running ${found}`);
      this._hermesBin = found;
      return this._runHermes(prompt, channelName, resumeId, prefillFile, queryFile);
    }
    throw classifiedError(`Hermes could not start: ${tried} is missing or cannot be run. If Hermes is updating, wait for `
      + `it to finish and send the message again; otherwise reinstall it: ${HERMES_INSTALL_HINT}`);
  }

  /**
   * One prompt-and-run against a given session (null starts a new one), and
   * the bookkeeping that follows from it.
   */
  async _attemptTurn(channelName, content, resumeId) {
    const model = this._runModel();
    const run = await this._attemptTurnOnce(channelName, content, resumeId);
    // A pick saved before picks were passed to Hermes at all (they were
    // ignored for an agent on Hermes's own sign-in) may name a model its
    // provider does not serve: every turn would then fail. Run the turn once
    // more on the provider's default, and leave the pick out from then on.
    // Only for the workspace's pick: a model set in the agent's own
    // HERMES_MODEL / LLM_MODEL, or for its own endpoint, is reported as it is.
    if (!model || !model.saved || this._endpoint() || !this._modelRefused(run)) return run;
    this._refusedPick = model.id;
    const again = await this._attemptTurnOnce(channelName, content, resumeId);
    if (again.stopped || again.exitCode !== 0) {
      // The default did not answer either, so nothing was learned about the pick.
      this._refusedPick = null;
      return again;
    }
    this._log(`Hermes's provider refused the saved model ${model.id}; running on the provider's default until another is picked`);
    await this._postNotice(
      channelName,
      `The model saved for this agent (${model.id}) is not available on this Hermes provider, `
      + "so the provider's default model was used. Pick another model for this agent to change that.",
    );
    return again;
  }

  async _attemptTurnOnce(channelName, content, resumeId) {
    this._refreshHermesBin();
    const instructions = this._buildWorkspaceInstructions(channelName);
    const prefillFile = await this._writePrefill(instructions);
    let run;
    let promptFile = null;
    try {
      const prompt = await this._buildPrompt(channelName, content, resumeId, prefillFile ? '' : instructions);
      let queryFile = null;
      if (HermesAdapter.queryTooLong(prompt, this._argvPlatform())) {
        if (!(await this._supportsQueryFile())) throw classifiedError(TOO_LONG_FOR_OLD_HERMES);
        promptFile = this._writePromptFile(prompt);
        queryFile = this._pathForHermes(promptFile);
      }
      run = await this._runHermesFound(prompt, channelName, resumeId, prefillFile, queryFile);
    } finally {
      // Hermes reads it once, at startup.
      if (prefillFile) try { fs.unlinkSync(prefillFile); } catch {}
      if (promptFile) try { fs.unlinkSync(promptFile); } catch {}
    }

    // Whatever the exit code, a reported session exists and holds this turn.
    if (run.sessionId && run.sessionId !== this._channelSessions[channelName]) {
      this._channelSessions[channelName] = run.sessionId;
      this._saveSessions();
    }
    return run;
  }

  /**
   * Answer one message in the channel's Hermes session, starting a new session
   * only when there is none to resume.
   *
   * Hermes exits non-zero for every turn that does not finish: a provider
   * error, the iteration limit, a user stop. Each of those still prints the
   * session id — the session is intact and the turn is in it — so none of them
   * is a reason to let go of it. Reading any non-zero exit as "the resume
   * failed" used to drop the session and run the same prompt again in an empty
   * one: the conversation was lost, the work was done twice (tool calls
   * included, for a turn that had spent its iterations), and the user was
   * shown the second failure instead of Hermes's account of the first.
   *
   * What does call for a new session is a resumed turn that never began — no
   * session id comes back, typically with "Session not found". The saved id is
   * only replaced once the new run reports one of its own, or dropped when
   * Hermes said outright that it is gone: a Hermes that cannot start at all
   * (no credentials, say) says nothing about the session either.
   */
  async _converse(channelName, content) {
    const resumeId = this._channelSessions[channelName] || null;
    const run = await this._attemptTurn(channelName, content, resumeId);
    if (resumeId && !run.stopped && SESSION_CREDENTIALS_GONE_RE.test(`${run.text || ''}\n${run.detail || ''}`)) {
      this._log(`Hermes session ${resumeId} was started on credentials no longer in config.yaml, starting a new one`);
      this._forgetSession(channelName);
      return this._attemptTurn(channelName, content, null);
    }
    const neverBegan = !run.stopped && run.exitCode !== 0 && !run.sessionId;
    if (!resumeId || !neverBegan) return run;

    this._log(`Hermes could not resume session ${resumeId} (code=${run.exitCode}), starting a new one`);
    if (SESSION_NOT_FOUND_RE.test(run.detail)) this._forgetSession(channelName);
    return this._attemptTurn(channelName, content, null);
  }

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
    if (!content) return;

    const msgChannel = msg.sessionId || this.channelName;
    const sender = msg.senderName || msg.senderType || 'user';
    this._log(`Processing workspace message from ${sender} in ${msgChannel}`);

    // Re-resolve per message: the constructor's lookup is a snapshot, and an
    // agent that was created before its CLI finished installing would
    // otherwise stay broken until the daemon restarts.
    if (!this._hermesBin) this._hermesBin = this._findHermesBinary();
    if (!this._hermesBin) {
      const message = `Hermes CLI not found — install with: ${HERMES_INSTALL_HINT}`;
      this._reportStatus(REASON.RUNTIME_MISSING, message);
      await this.sendError(msgChannel, message);
      return;
    }

    await this._autoTitleAndSendStatus(msgChannel, content);

    try {
      const run = await this._converse(msgChannel, content);
      // The stop handler has already told the channel.
      if (run.stopped) return;

      if (run.exitCode === 0) {
        await this.sendResponse(msgChannel, run.text || 'No response generated. Please try again.');
      } else if (run.text) {
        // The turn did not finish, and stdout is Hermes's own account of why,
        // after whatever answer it had reached. Worth more to the user than
        // an exit code.
        // It is prose, so the shape rules of redaction stay off it; what is
        // masked is this agent's own secrets, which a provider error quoted
        // there would echo.
        // Masked before it is cut, so a secret straddling the cut cannot
        // survive as a fragment; the reason is at the end, so keep the tail.
        this._log(`Hermes turn did not finish (code=${run.exitCode})`, 'error');
        const said = maskSecretValues(run.text, this._knownSecrets());
        await this.sendError(msgChannel, said.length > 2000 ? `…${said.slice(-2000)}` : said);
      } else {
        // Nothing on stdout, so the reason is whatever Hermes wrote to stderr:
        // in -Q mode that is where it reports a backend error that produced
        // no reply, and a credential check that failed before the turn began.
        // stdout is never classified — it is the model's reply, and a reply
        // that mentions a sign-in page is not an auth failure.
        const failure = classifyRunFailure({
          code: run.exitCode,
          stderr: run.detail,
          cli: 'Hermes',
          guidance: HERMES_GUIDANCE,
          skip: ['session'],
          secrets: this._knownSecrets(),
        });
        this._log(`Hermes run failed (${failure.kind}, code=${run.exitCode})`, 'error');
        throw classifiedError(failure.message);
      }
    } catch (e) {
      this._log(`Hermes adapter error: ${e.message}`);
      // A classified failure is already the sentence the user should read;
      // anything else is an adapter-side error and says so.
      await this.sendError(
        msgChannel,
        isClassifiedError(e) ? e.message : `Error processing message: ${this._redact(e.message)}`,
      );
    }
  }

  // ------------------------------------------------------------------
  // Static: configure Hermes's native model config from LLM env vars
  // ------------------------------------------------------------------

  /**
   * Remove prefill files a killed daemon left in `dir`: only ours, only once
   * older than `maxAgeMs`. Best effort. Returns how many were removed.
   */
  static sweepStalePrefillFiles(dir = os.tmpdir(), maxAgeMs = STALE_PREFILL_MS, now = Date.now()) {
    let removed = 0;
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return 0; }
    for (const name of names) {
      if (!PREFILL_FILE_RE.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || now - st.mtimeMs <= maxAgeMs) continue;
        fs.unlinkSync(file);
        removed++;
      } catch {}
    }
    return removed;
  }

  /** Where the `model:` lines replaced by an earlier version's custom endpoint are kept. */
  static nativeAuthRecordFile() {
    return path.join(os.homedir(), '.openagents', 'native-auth', 'hermes.json');
  }

  /**
   * Remember what writing a custom endpoint into `model:` replaced (earlier
   * versions did; each agent now has a provider of its own, see _endpoint).
   * `original` is each managed `model:` line from before the FIRST custom
   * endpoint, kept across later ones; `written` identifies each as that write
   * left it, by hash only, so the key it wrote is not copied here.
   */
  static recordNativeAuth(configFile, beforeText, afterText) {
    const recordFile = HermesAdapter.nativeAuthRecordFile();
    const previous = readRecord(recordFile);
    const original = previous && previous.configFile === configFile
      ? previous.original
      : HermesAdapter.modelLines(beforeText);
    const written = {};
    for (const [name, line] of Object.entries(HermesAdapter.modelLines(afterText))) written[name] = hashLine(line);
    fs.mkdirSync(path.dirname(recordFile), { recursive: true });
    // `original` may hold a key of the user's own provider.
    fs.writeFileSync(recordFile, JSON.stringify({ configFile, original, written }, null, 2), { mode: 0o600 });
  }

  /**
   * Hand Hermes back the `model:` lines an earlier version replaced with a
   * custom endpoint, for an agent that now runs on the `hermes setup` sign-in
   * (and, through releaseLegacyEndpoint, once for every device). Without this the custom
   * endpoint and key stayed in config.yaml, and the signed-in agent kept
   * calling them (401 once the key was gone or wrong).
   *
   * Only while every one of them is still exactly what that write left: lines the user has changed since (`hermes setup`, `hermes model`)
   * are theirs and stay. Either way the record is dropped.
   */
  static restoreNativeAuth() {
    const recordFile = HermesAdapter.nativeAuthRecordFile();
    const record = readRecord(recordFile);
    if (!record) return { skipped: true, reason: 'nothing recorded' };
    const drop = () => { try { fs.unlinkSync(recordFile); } catch {} };
    let text;
    try { text = fs.readFileSync(record.configFile, 'utf8'); } catch {
      drop();
      return { skipped: true, reason: 'config.yaml not found' };
    }
    const current = HermesAdapter.modelLines(text);
    if (Object.keys(current).some((name) => hashLine(current[name]) !== (record.written || {})[name])) {
      drop();
      return { skipped: true, reason: 'model section changed since' };
    }
    fs.writeFileSync(record.configFile, HermesAdapter.restoreModelLines(text, record.original || {}));
    drop();
    return { restored: true };
  }

  /**
   * The lines of a config.yaml text that a custom endpoint used to be written to, verbatim
   * or null where absent: the top-level `model:` line itself (`hermes config
   * set` turns a plain `model: <id>` into a mapping) and its `default`,
   * `provider`, `base_url` and `api_key` keys.
   */
  static modelLines(text) {
    const { lines, at } = locateModelLines(text);
    const out = {};
    for (const name of MODEL_LINE_NAMES) out[name] = at[name] >= 0 ? lines[at[name]] : null;
    return out;
  }

  /**
   * `text` with each managed `model:` line put back as `original` has it: a
   * line that was not there before is removed, one that was is restored in
   * place (or under `model:`). Every other line, comments included, is left
   * exactly as it is.
   */
  static restoreModelLines(text, original) {
    const { lines, at } = locateModelLines(text);
    const eol = /\r\n/.test(String(text || '')) ? '\r\n' : '\n';
    const drop = new Set();
    const insert = [];
    for (const name of MODEL_LINE_NAMES) {
      const was = original[name] == null ? null : String(original[name]);
      if (at[name] >= 0) {
        if (was == null) drop.add(at[name]);
        else lines[at[name]] = was;
      } else if (was != null && name !== 'header') {
        insert.push(was);
      }
    }
    const out = [];
    lines.forEach((line, i) => {
      if (!drop.has(i)) out.push(line);
      if (i === at.header && !drop.has(i)) out.push(...insert);
    });
    return out.join(eol);
  }
}

// What a custom endpoint used to be written to in config.yaml: the `model:` line and these keys under it.
const MODEL_KEYS = ['default', 'provider', 'base_url', 'api_key'];
const MODEL_LINE_NAMES = ['header', ...MODEL_KEYS];

/**
 * Line indexes of the managed `model:` lines (-1 where absent). The section
 * runs to the next top-level key: Hermes's own config.yaml has a long run of
 * column-0 comments inside it, and `hermes config set model.api_key` appends
 * the key after them. Only direct children count, by their indentation.
 */
function locateModelLines(text) {
  const lines = String(text || '').split(/\r?\n/);
  const at = Object.fromEntries(MODEL_LINE_NAMES.map((name) => [name, -1]));
  at.header = lines.findIndex((line) => /^model[ \t]*:/.test(line));
  if (at.header < 0) return { lines, at };
  let indent = null;
  for (let i = at.header + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || line.startsWith('#')) continue;
    const m = /^([ \t]+)([A-Za-z_]+)[ \t]*:/.exec(line);
    if (!/^[ \t]/.test(line)) break;
    if (/^[ \t]*#/.test(line) || !m) continue;
    if (indent == null) indent = m[1];
    if (m[1] === indent && MODEL_KEYS.includes(m[2]) && at[m[2]] < 0) at[m[2]] = i;
  }
  return { lines, at };
}

function hashLine(line) {
  return line == null ? null : crypto.createHash('sha256').update(line).digest('hex');
}

function readRecord(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record && typeof record.configFile === 'string' ? record : null;
  } catch {
    return null;
  }
}

module.exports = HermesAdapter;
