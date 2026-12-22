/**
 * CodeBuddy Code adapter for OpenAgents workspace.
 *
 * Bridges Tencent's CodeBuddy Code CLI (`npm i -g @tencent-ai/codebuddy-code`)
 * to an OpenAgents workspace:
 *   - polling loop + per-channel task dispatch (inherited from BaseAdapter)
 *   - one headless `codebuddy -p --output-format stream-json` run per user
 *     message; killing the process group stops the task
 *   - workspace tools over MCP, the same stdio server the Claude adapter wires
 *     up, pointed at with `--mcp-config`
 *   - session continuity per channel: the CLI's `session_id` comes back on the
 *     init frame and is replayed with `--resume` on the channel's next turn
 *
 * WHY THIS IS THE WORKBUDDY INTEGRATION. WorkBuddy (workbuddy.ai /
 * workbuddy.cn) is a desktop application with no command line and no public
 * API of its own — but its agent engine IS this CLI: the desktop app spawns
 * `codebuddy --serve` in a sidecar and talks to it over local ACP. Driving the
 * published CLI directly gets the same engine and the same account, without
 * reverse-engineering a private port that only exists while a GUI is open.
 * What it does NOT get is WorkBuddy's bundled office skills, which ship inside
 * the desktop app rather than the npm package — so this agent is the coding /
 * general terminal agent, not the deck-and-spreadsheet one.
 *
 * Three CLI-specific decisions are worth knowing before editing this file:
 *
 *   THE EXIT CODE MEANS NOTHING. A run whose model call failed still exits 0
 *   and reports the failure only inside the result frame. Verdicts come from
 *   classifyCodeBuddyRun(), which reads that frame first; treating exit 0 as
 *   success would post an empty answer over a 401.
 *
 *   THE PROMPT IS PIPED, NOT PASSED. `-p` takes no value and the turn goes in
 *   over stdin, so a long briefing plus recap can never hit the argv limit and
 *   a quote in a user message is not a command-line injection. The system
 *   prompt still rides in argv (the CLI has no other hook for it), which is why
 *   shims are resolved to their JS entry point before spawning — wrapping them
 *   in `cmd.exe /c` would cap the command line at 8191 characters.
 *
 *   TWO WAYS IN, ONE FAILURE. An agent authenticates either with
 *   CODEBUDDY_API_KEY / CODEBUDDY_AUTH_TOKEN in its environment or with a
 *   `/login` session on disk, and from out here a signed-out CLI and a bad key
 *   look identical (`errors_info[].category === "auth"`). The auth message
 *   names both paths rather than guessing which one the user meant.
 *
 * Verified end to end against codebuddy 2.142.0.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// spawn() here is the WSL bridge from ../wsl: same signature as
// child_process.spawn, and a straight pass-through unless the resolved CLI
// lives on the other side of the Windows/WSL boundary.
const { spawn } = require('../wsl');

const BaseAdapter = require('./base');
const { formatAttachmentsForPrompt, SESSION_DEFAULT_RE, generateSessionTitle } = require('./utils');
const { buildClaudeSystemPrompt } = require('./workspace-prompt');
const {
  defaultAgentWorkdir, whichBinary, whereBinary, getEnhancedEnv, resolveManagedNpmPackageBin,
} = require('../paths');
const {
  buildCodeBuddyArgs,
  classifyCodeBuddyRun,
  classifyCodeBuddyVersion,
  interpretCodeBuddyFrame,
  isValidModelId,
  parseCmdShimTarget,
  parseFrame,
  blockquoteNotice,
  permissionDenialNotice,
  requestedPermissionMode,
  reportableDenials,
  redactArgs,
  redactSecrets,
  resolveCodeBuddyEnv,
  truncate,
  ToolDenialTracker,
  CODEBUDDY_MIN_VERSION,
} = require('./codebuddy-stream');

const IS_WINDOWS = process.platform === 'win32';

// Max wall-clock for a single headless run, after which the process group is
// killed and the turn reported as interrupted.

// Idle watchdog: with no stdout frame for this long we nudge the channel, and
// after MAX consecutive silences we kill a run that is probably wedged.
const WATCHDOG_INTERVAL_MS = 15000;
const WATCHDOG_NUDGE_AT = 2;  // ~30s of silence → "still working"
const WATCHDOG_MAX = 20;      // ~5 min of silence → kill

// The CLI's own floor (its launcher refuses to start below this), so an
// interpreter under it cannot run the agent at all.
const MIN_NODE_MAJOR = 18;

// Cache window for the version / executability probe, so preflight never
// spawns `--version` more than once per window across channels.
const VERSION_PROBE_TTL_MS = 60000;

// Bin names the npm package installs, best first. All four point at the same
// entry point; `cbc` is last because it is the one most likely to collide with
// something else a user put on PATH.
const BIN_NAMES = ['codebuddy', 'codebuddy-code', 'cbc'];

const PACKAGE_NAME = '@tencent-ai/codebuddy-code';
const INSTALL_HINT = `npm install -g ${PACKAGE_NAME}`;

class CodeBuddyAdapter extends BaseAdapter {
  /**
   * @param {object} opts - BaseAdapter opts plus:
   * @param {Set} [opts.disabledModules]
   * @param {string} [opts.workingDir]
   */
  constructor(opts) {
    super(opts);
    this.disabledModules = opts.disabledModules || new Set();
    // channel → { sessionId, workingDir }
    this._channelSessions = {};
    // channel → child process (the in-flight headless run)
    this._channelProcesses = {};
    this._stoppingChannels = new Set();
    this._sessionsFile = path.join(
      os.homedir(), '.openagents', 'sessions',
      `${this.workspaceId}_${this.agentName}_codebuddy.json`,
    );
    this._versionProbe = null; // { at, bin, version, supported }
    this._loadSessions();
  }

  // ------------------------------------------------------------------
  // Session persistence (CodeBuddy session ids, bound to working dir)
  // ------------------------------------------------------------------

  _loadSessions() {
    try {
      if (fs.existsSync(this._sessionsFile)) {
        const data = JSON.parse(fs.readFileSync(this._sessionsFile, 'utf-8'));
        if (data && typeof data === 'object') {
          Object.assign(this._channelSessions, data);
          this._log(`Loaded ${Object.keys(data).length} CodeBuddy session(s)`);
        }
      }
    } catch {
      this._log('Could not load CodeBuddy sessions file, starting fresh');
    }
  }

  _saveSessions() {
    try {
      fs.mkdirSync(path.dirname(this._sessionsFile), { recursive: true });
      fs.writeFileSync(this._sessionsFile, JSON.stringify(this._channelSessions));
    } catch {}
  }

  /**
   * A resumable session id for this channel, or null.
   *
   * CodeBuddy stores a session's transcript against the directory it ran in, so
   * a saved id from a different directory would not resolve — resume only when
   * the directory still matches.
   */
  _resumableSession(channel, workingDir) {
    const entry = this._channelSessions[channel];
    if (!entry || !entry.sessionId) return null;
    if (entry.workingDir && workingDir && entry.workingDir !== workingDir) return null;
    return entry.sessionId;
  }

  _rememberSession(channel, sessionId, workingDir) {
    if (!sessionId) return;
    const prev = this._channelSessions[channel];
    if (prev && prev.sessionId === sessionId && prev.workingDir === workingDir) return;
    this._channelSessions[channel] = { sessionId, workingDir };
    this._saveSessions();
  }

  _clearSession(channel) {
    if (this._channelSessions[channel]) {
      delete this._channelSessions[channel];
      this._saveSessions();
    }
  }

  // ------------------------------------------------------------------
  // Shutdown
  // ------------------------------------------------------------------

  stop() {
    super.stop();
    void this._stopAllProcesses('Agent stopped.');
  }

  async _stopAllProcesses(message = 'Execution stopped.') {
    const entries = Object.entries(this._channelProcesses);
    if (!entries.length) return;
    this._log(`Stopping ${entries.length} running CodeBuddy process(es)...`);
    for (const [channel, proc] of entries) {
      this._stoppingChannels.add(channel);
      await this._stopProcess(proc);
      delete this._channelProcesses[channel];
      this._dropChannelQueue(channel);
      try { await this.sendResponse(channel, message); } catch {}
    }
  }

  /**
   * Stop a run gracefully, then forcefully.
   *
   * SIGINT first, which the CLI handles by finishing the turn it is on rather
   * than tearing down mid-write. Escalation targets the whole POSIX process
   * group (the CLI spawns shell tools of its own) or `taskkill /T` on Windows.
   */
  async _stopProcess(proc) {
    if (!proc || proc.exitCode !== null) return;
    try {
      if (IS_WINDOWS) {
        try { proc.kill('SIGINT'); } catch {}
        const exited = await this._waitExit(proc, 1500);
        if (!exited) {
          try { execFileSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { timeout: 5000, windowsHide: true }); } catch {}
        }
      } else {
        try { process.kill(-proc.pid, 'SIGINT'); } catch { try { proc.kill('SIGINT'); } catch {} }
        let exited = await this._waitExit(proc, 1500);
        if (!exited) {
          try { process.kill(-proc.pid, 'SIGTERM'); } catch { try { proc.kill('SIGTERM'); } catch {} }
          exited = await this._waitExit(proc, 1500);
        }
        if (!exited) {
          try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch {} }
          await this._waitExit(proc, 1000);
        }
      }
    } catch {}
  }

  _waitExit(proc, ms) {
    return new Promise((resolve) => {
      if (proc.exitCode !== null) { resolve(true); return; }
      const t = setTimeout(() => resolve(false), ms);
      proc.once('exit', () => { clearTimeout(t); resolve(true); });
    });
  }

  // ------------------------------------------------------------------
  // Binary resolution (cross-platform)
  // ------------------------------------------------------------------

  /**
   * Node interpreter used to execute the CLI's JS entry point.
   *
   * Prefer the launcher's managed runtime, and fall back to the interpreter
   * running this daemon when it clears the CLI's own Node floor. Returning null
   * means "no suitable Node" and the caller spawns the shim directly instead of
   * guessing.
   */
  _findNodeBin() {
    const home = os.homedir();
    const candidates = IS_WINDOWS
      ? [path.join(home, '.openagents', 'nodejs', 'node.exe')]
      : [path.join(home, '.openagents', 'nodejs', 'node'),
         path.join(home, '.openagents', 'nodejs', 'bin', 'node')];
    for (const c of candidates) {
      if (fs.existsSync(c) && this._nodeMajor(c) >= MIN_NODE_MAJOR) return c;
    }
    const ownMajor = parseInt(String(process.versions.node).split('.')[0], 10) || 0;
    return ownMajor >= MIN_NODE_MAJOR ? process.execPath : null;
  }

  /** Major version of a Node binary, or 0 when it cannot be read. */
  _nodeMajor(nodeBin) {
    try {
      const out = execFileSync(nodeBin, ['--version'], { encoding: 'utf-8', timeout: 5000, windowsHide: true });
      const m = String(out).match(/v(\d+)\./);
      return m ? parseInt(m[1], 10) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Locate the CodeBuddy CLI.
   *
   * The isolated runtime prefix is checked first so the version the launcher
   * installed wins over anything else on PATH. Tier 3 also covers the native
   * installer (`codebuddy.cn/cli/install.sh`), which drops a standalone binary
   * under ~/.codebuddy rather than into a Node prefix.
   */
  _findCodeBuddyBinary() {
    const home = os.homedir();
    const ext = IS_WINDOWS ? '.cmd' : '';

    const prefixes = [
      path.join(home, '.openagents', 'runtimes', 'codebuddy', 'node_modules'),
      path.join(home, '.openagents', 'nodejs', 'node_modules'),
    ];

    // The package's own entry point, as its package.json declares it. Running
    // it under Node skips the shim entirely. On Windows that is the only safe
    // route: through cmd.exe the multi-line system prompt is cut at its first
    // newline (the argv puts it last so nothing else is lost with it). So
    // there it wins over the .cmd shim, as long as there is a Node to run it.
    const managedEntry = resolveManagedNpmPackageBin('codebuddy', PACKAGE_NAME, BIN_NAMES[0]);
    if (IS_WINDOWS && managedEntry && this._findNodeBin()) return managedEntry;

    // Tier 0: npm shim inside an OpenAgents-managed prefix.
    for (const root of prefixes) {
      for (const name of BIN_NAMES) {
        const c = path.join(root, '.bin', `${name}${ext}`);
        if (fs.existsSync(c)) return c;
      }
    }

    // Tier 0b: the managed package installed without a .bin shim.
    if (managedEntry) return managedEntry;

    // Tier 1: PATH, via the codepage-safe lookup (a non-ASCII username would
    // otherwise be mangled into an ENOENT) using the enriched PATH.
    for (const name of BIN_NAMES) {
      const viaWhere = whereBinary(name);
      if (viaWhere) return viaWhere;
    }

    // Tier 2: next to the current Node interpreter (npm global installs).
    for (const name of BIN_NAMES) {
      const nearNode = path.join(path.dirname(process.execPath), `${name}${ext}`);
      if (fs.existsSync(nearNode)) return nearNode;
    }

    // Tier 3: common install locations. The standalone build (the `install.sh`
    // / `install.ps1` route, which needs no Node at all) puts itself on PATH
    // rather than in a documented directory, so the plausible homes are listed
    // here and the PATH lookups above and below are what actually catch it.
    for (const name of BIN_NAMES) {
      const candidates = IS_WINDOWS ? [
        path.join(process.env.APPDATA || '', 'npm', `${name}.cmd`),
        path.join(process.env.LOCALAPPDATA || '', 'CodeBuddy', 'bin', `${name}.exe`),
      ] : [
        path.join(home, '.codebuddy', 'bin', name),
        path.join(home, '.local', 'bin', name),
        path.join(home, '.npm-global', 'bin', name),
        `/opt/homebrew/bin/${name}`,
        `/usr/local/bin/${name}`,
      ];
      for (const c of candidates) if (fs.existsSync(c)) return c;
    }

    // Tier 4: deep scan of every known bin dir (nvm/fnm/volta/homebrew/…).
    for (const name of BIN_NAMES) {
      const viaWhich = whichBinary(name);
      if (viaWhich) return viaWhich;
    }

    return null;
  }

  /**
   * Resolve a shim to [nodeBin, jsEntry] so the JS entry point runs directly.
   * Returns null when no suitable Node exists or the target isn't a JS entry,
   * leaving the caller to spawn the shim as-is.
   */
  _resolveToNodeCmd(binPath) {
    const nodeBin = this._findNodeBin();
    if (!nodeBin) return null;

    if (binPath.endsWith('.mjs') || binPath.endsWith('.js')) return [nodeBin, binPath];

    if (IS_WINDOWS && binPath.toLowerCase().endsWith('.cmd')) {
      try {
        const cmdDir = path.dirname(path.resolve(binPath));
        const content = fs.readFileSync(binPath, 'utf-8');
        // Only a script Node can run. A shim forwarding to another .cmd is left
        // to cmd.exe, as before, rather than handed to Node as JavaScript.
        const target = parseCmdShimTarget(content, cmdDir);
        if (target && this._isNodeScript(target)) return [nodeBin, target];
      } catch {}
      return null;
    }

    try {
      let target = binPath;
      if (fs.lstatSync(binPath).isSymbolicLink()) {
        target = path.resolve(path.dirname(binPath), fs.readlinkSync(binPath));
      }
      if (target.endsWith('.mjs') || target.endsWith('.js')) return [nodeBin, target];
      if (this._isNodeShebangScript(target)) return [nodeBin, target];
    } catch {}
    return null;
  }

  /** True for a file Node can run directly — a .js/.mjs/.cjs, or a node-shebang script. */
  _isNodeScript(filePath) {
    try {
      if (!fs.statSync(filePath).isFile()) return false;
    } catch {
      return false;
    }
    return /\.[cm]?js$/i.test(filePath) || this._isNodeShebangScript(filePath);
  }

  /** True when a file begins with a `#!...node` shebang. */
  _isNodeShebangScript(filePath) {
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(64);
        const n = fs.readSync(fd, buf, 0, 64, 0);
        const head = buf.slice(0, n).toString('utf-8');
        return head.startsWith('#!') && /\bnode\b/.test(head.split('\n')[0]);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  /** Resolve [cmd, ...args] for spawning, handling node-script wrappers. */
  _spawnableCmd(binPath, args) {
    const resolved = this._resolveToNodeCmd(binPath);
    if (resolved) return [...resolved, ...args];
    if (IS_WINDOWS && binPath.toLowerCase().endsWith('.cmd')) {
      if (!this._warnedCmdFallback) {
        this._warnedCmdFallback = true;
        this._log(`Running ${path.basename(binPath)} through cmd.exe: no Node ${MIN_NODE_MAJOR}+ or no script found in the shim. `
          + 'cmd.exe cuts the multi-line system prompt at its first newline, so the agent may miss part of its workspace briefing.', 'warn');
      }
      return ['cmd.exe', '/c', binPath, ...args];
    }
    return [binPath, ...args];
  }

  // ------------------------------------------------------------------
  // Version preflight (cached; HARD minimum 2.0.0)
  // ------------------------------------------------------------------

  /** Run `--version` and return raw output. Isolated for testing. */
  _readVersionRaw(bin) {
    try {
      const [cmd, ...args] = this._spawnableCmd(bin, ['--version']);
      return execFileSync(cmd, args, {
        encoding: 'utf-8',
        timeout: 15000,
        windowsHide: true,
        env: { ...getEnhancedEnv(this.agentEnv), ...resolveCodeBuddyEnv(this.agentEnv) },
      });
    } catch (e) {
      // A CLI that errors on --version still tells us its version sometimes.
      return (e && (e.stdout || e.stderr)) ? String(e.stdout || e.stderr) : '';
    }
  }

  /** Cached version verdict for a resolved binary. */
  _checkVersion(bin) {
    const now = Date.now();
    if (this._versionProbe && this._versionProbe.bin === bin && now - this._versionProbe.at < VERSION_PROBE_TTL_MS) {
      return this._versionProbe;
    }
    const verdict = classifyCodeBuddyVersion(this._readVersionRaw(bin));
    this._versionProbe = { ...verdict, bin, at: now };
    return this._versionProbe;
  }

  // ------------------------------------------------------------------
  // Workspace MCP server
  // ------------------------------------------------------------------

  /**
   * Write the MCP config that gives this run the workspace_* tools, and return
   * its path (or null when the server entry point cannot be located — the run
   * still proceeds, just without workspace tools).
   *
   * The file carries the workspace token, so it is written 0600 into an
   * OpenAgents-owned directory rather than the user's project or their
   * ~/.codebuddy config. The caller deletes it when the run ends.
   */
  _writeMcpConfig(channel) {
    try {
      const mcpArgs = [
        'mcp-server',
        '--workspace-id', this.workspaceId,
        '--channel-name', channel,
        '--agent-name', this.agentName,
        '--endpoint', this.endpoint,
      ];
      if (this.disabledModules.has('files')) mcpArgs.push('--disable-files');
      if (this.disabledModules.has('browser')) mcpArgs.push('--disable-browser');
      if (this.disabledModules.has('knowledge')) mcpArgs.push('--disable-knowledge');

      const resolved = this._resolveMcpServerCmd(mcpArgs);
      if (!resolved) {
        this._log('Could not find the openagents binary — workspace MCP tools are unavailable this run');
        return null;
      }

      const config = {
        mcpServers: {
          'openagents-workspace': {
            type: 'stdio',
            command: resolved.command,
            args: resolved.args,
            env: { OA_WORKSPACE_TOKEN: this.token },
          },
        },
      };

      const dir = path.join(os.homedir(), '.openagents', 'mcp-configs');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `codebuddy-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch {}
      return file;
    } catch (e) {
      this._log(`Could not write the MCP config: ${redactSecrets(e && e.message)}`);
      return null;
    }
  }

  /**
   * Locate this package's own CLI, which hosts the workspace MCP server.
   * Returns { command, args } or null.
   */
  _resolveMcpServerCmd(mcpArgs) {
    const siblingBin = path.resolve(__dirname, '..', '..', 'bin', 'agent-connector.js');
    if (fs.existsSync(siblingBin)) {
      const node = this._findNodeBin();
      if (node) return { command: node, args: [siblingBin, ...mcpArgs] };
    }

    const home = os.homedir();
    const ext = IS_WINDOWS ? '.cmd' : '';
    const candidates = [];
    try {
      const runtimesRoot = path.join(home, '.openagents', 'runtimes');
      for (const d of fs.readdirSync(runtimesRoot, { withFileTypes: true })) {
        if (d.isDirectory()) {
          candidates.push(path.join(runtimesRoot, d.name, 'node_modules', '.bin', `openagents${ext}`));
        }
      }
    } catch {}
    candidates.push(path.join(home, '.openagents', 'nodejs', 'node_modules', '.bin', `openagents${ext}`));

    let bin = candidates.find((c) => fs.existsSync(c)) || null;
    if (!bin) bin = whereBinary('openagents');
    if (!bin) return null;

    const resolved = this._resolveToNodeCmd(bin);
    if (resolved) return { command: resolved[0], args: [...resolved.slice(1), ...mcpArgs] };
    return { command: bin, args: mcpArgs };
  }

  // ------------------------------------------------------------------
  // Prompt assembly
  // ------------------------------------------------------------------

  /**
   * Short transcript of recent channel chat, used to re-seed a fresh session.
   * Only needed when there is no session to resume — the CLI already holds the
   * history in that case.
   */
  async _buildChannelRecap(channel, currentMessage) {
    try {
      const messages = await this.client.getRecentMessages(this.workspaceId, channel, this.token, 30);
      if (!messages || messages.length === 0) return null;
      const lines = [];
      for (const m of messages) {
        const mt = m.messageType || 'chat';
        if (mt === 'status' || mt === 'thinking' || mt === 'loading' || mt === 'todos') continue;
        const text = (m.content || '').trim();
        if (!text || text === currentMessage) continue;
        const who = m.senderType === 'human' ? (m.senderName || 'user') : (m.senderName || 'agent');
        lines.push(`[${who}] ${truncate(text, 800)}`);
      }
      if (lines.length === 0) return null;
      return 'Recent conversation in this channel for context:\n\n' + lines.slice(-12).join('\n');
    } catch {
      return null;
    }
  }

  _dirExists(p) {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  }

  // ------------------------------------------------------------------
  // Run
  // ------------------------------------------------------------------

  /**
   * Run one headless turn and consume its stream-json output.
   *
   * The prompt goes in over stdin; the reply comes off the single `result`
   * frame. Assistant frames only drive the live ticker, so a change to the
   * streaming shape costs a progress update, never the answer.
   *
   * @returns {Promise<object>} { code, signal, result, sessionId, anyOutput, lastAssistantText, userStopped, stderr }
   */
  _runCodeBuddy(channel, bin, args, workingDir, prompt) {
    // Stopped while this turn was being prepared: start nothing (no tokens).
    if (this._stoppedBeforeStart(channel)) return Promise.resolve({ userStopped: true });
    return new Promise((resolve) => {
      const [cmd, ...spawnArgs] = this._spawnableCmd(bin, args);
      this._log(`Spawning: ${path.basename(cmd)} ${redactArgs(spawnArgs).join(' ')} (cwd=${workingDir})`);

      let proc;
      try {
        proc = spawn(cmd, spawnArgs, {
          cwd: workingDir,
          env: { ...getEnhancedEnv(this.agentEnv), ...resolveCodeBuddyEnv(this.agentEnv) },
          stdio: ['pipe', 'pipe', 'pipe'],
          // Own process group so the CLI's own shell tools die with it.
          detached: !IS_WINDOWS,
          windowsHide: true,
        });
      } catch (e) {
        resolve({ code: null, signal: null, result: null, sessionId: null, anyOutput: false, userStopped: false, spawnError: e && e.message });
        return;
      }

      this._channelProcesses[channel] = proc;

      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let anyOutput = false;
      let result = null;
      let sessionId = null;
      // The most recent assistant text, kept as a fallback answer. The CLI
      // builds the result frame's `result` from its last completed assistant
      // message, so an empty one on an otherwise clean run means the answer was
      // streamed but never summarized — posting "no response" over text the
      // user already watched arrive is the worse failure.
      let lastAssistantText = '';
      let lastFrameAt = Date.now();
      let silences = 0;
      let lastToolLabel = null;
      let killedByWatchdog = false;
      // The tool calls this run made and which ones the CLI refused.
      const denials = new ToolDenialTracker();
      const requestedMode = requestedPermissionMode(args);

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        if (this._channelProcesses[channel] === proc) delete this._channelProcesses[channel];
        resolve(payload);
      };

      const onFrame = (line) => {
        const frame = parseFrame(line);
        if (!frame) return;
        lastFrameAt = Date.now();
        silences = 0;
        anyOutput = true;

        const ev = interpretCodeBuddyFrame(frame);
        if (ev.kind === 'result') {
          result = ev;
          if (ev.sessionId) sessionId = ev.sessionId;
          denials.noteResultDenials(ev.permissionDenials);
          return;
        }
        if (ev.kind === 'init') {
          // The id arrives here, BEFORE any model call — which is what keeps a
          // channel resumable even when the turn itself fails.
          if (ev.sessionId) sessionId = ev.sessionId;
          // The mode the CLI reports should be the one asked for (`-y` →
          // bypassPermissions, plan mode → plan). A different one means a
          // setting on the machine overrode it — the first thing to know when
          // tools are refused.
          const reported = ev.permissionMode || 'unknown';
          this._log(`CodeBuddy run started (permissionMode requested=${requestedMode} reported=${reported}, model=${ev.model || 'unknown'})`);
          if (ev.permissionMode && ev.permissionMode !== requestedMode) {
            this._log(`CodeBuddy is running in ${ev.permissionMode}, not the requested ${requestedMode}: a CodeBuddy setting on this machine overrode it`, 'warn');
          }
          return;
        }
        if (ev.kind === 'tool_results') {
          for (const d of denials.noteToolResults(ev.results)) {
            this._log(`CodeBuddy refused ${d.toolName}${d.needsApproval ? ' (needs approval, none possible headless)' : ''}`, 'warn');
          }
          return;
        }
        if (ev.kind === 'assistant') {
          for (const tool of ev.tools) denials.noteToolUse(tool.id, tool.name, tool.target);
          if (ev.texts.length) lastAssistantText = ev.texts.join('\n');
          for (const text of ev.texts) {
            void this.sendThinking(channel, text).catch(() => {});
          }
          for (const tool of ev.tools) {
            if (tool.todos) {
              const wsTodos = tool.todos.map((t) => ({
                content: t.content, status: t.status || 'pending', assignee: t.assignee,
              }));
              void this.sendTodos(channel, wsTodos).catch(() => {});
            }
            // Only announce a CHANGE of activity: a run touching thirty files
            // would otherwise post thirty near-identical status lines.
            const label = tool.preview ? `${tool.name} › ${tool.preview}` : tool.name;
            if (label && label !== lastToolLabel) {
              lastToolLabel = label;
              void this.sendStatus(channel, label).catch(() => {});
            }
          }
          return;
        }
        if (ev.kind === 'status') {
          void this.sendStatus(channel, ev.text).catch(() => {});
          return;
        }
        if (ev.kind === 'unknown') {
          this._log(`Unrecognized frame (ignored): ${ev.raw}`);
        }
      };

      proc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf-8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          try { onFrame(line); } catch (e) { this._log(`Frame handling failed: ${redactSecrets(e && e.message)}`); }
        }
      });

      proc.stderr.on('data', (chunk) => {
        // Bounded: stderr carries progress under --verbose and must not grow
        // without limit on a long run.
        stderrBuf = truncate(stderrBuf + chunk.toString('utf-8'), 8000);
      });

      proc.on('error', (e) => {
        finish({ code: null, signal: null, result, sessionId, anyOutput, lastAssistantText, denials: denials.unresolved(), userStopped: false, spawnError: e && e.message });
      });

      proc.on('close', (code, signal) => {
        // Flush a trailing line with no newline (the result frame, if the CLI
        // exits without one).
        if (stdoutBuf.trim()) { try { onFrame(stdoutBuf); } catch {} }
        const userStopped = this._stoppingChannels.has(channel);
        this._stoppingChannels.delete(channel);
        finish({
          code,
          signal: killedByWatchdog ? 'SIGKILL' : signal,
          result,
          sessionId,
          anyOutput,
          lastAssistantText,
          denials: denials.unresolved(),
          resolvedDenials: denials.all().length - denials.unresolved().length,
          userStopped,
          stderr: redactSecrets(stderrBuf),
        });
      });

      const watchdog = setInterval(() => {
        if (Date.now() - lastFrameAt < WATCHDOG_INTERVAL_MS) return;
        silences += 1;
        if (silences === WATCHDOG_NUDGE_AT) {
          void this.sendStatus(channel, 'still working...').catch(() => {});
        }
        if (silences >= WATCHDOG_MAX) {
          this._log('No output for ~5 minutes — killing a wedged run');
          killedByWatchdog = true;
          void this._stopProcess(proc);
        }
      }, WATCHDOG_INTERVAL_MS);

      try {
        proc.stdin.on('error', () => {});
        proc.stdin.write(prompt, 'utf-8');
        proc.stdin.end();
      } catch (e) {
        this._log(`Could not write the prompt to stdin: ${redactSecrets(e && e.message)}`);
      }
    });
  }

  // ------------------------------------------------------------------
  // Message handling
  // ------------------------------------------------------------------

  async _handleMessage(msg) {
    let content = (msg.content || '').trim();
    const attachments = msg.attachments || [];
    const attText = formatAttachmentsForPrompt(attachments, 'mcp');
    if (attText) content = content ? content + attText : attText.trim();
    if (!content) return;

    const channel = msg.sessionId || this.channelName;
    this._stoppingChannels.delete(channel);
    const sender = msg.senderName || msg.senderType || 'user';
    this._log(`Processing message from ${sender} in ${channel}: ${redactSecrets(truncate(content, 80))}`);

    // Resolve the working directory up front. Never silently fall back to the
    // launcher/repo dir — a wrong cwd is a destructive surprise, not a default.
    const workingDir = this.workingDir || defaultAgentWorkdir(this.agentName);
    if (this.workingDir && !this._dirExists(this.workingDir)) {
      await this.sendError(channel, `Working directory does not exist: ${this.workingDir}`);
      return;
    }

    const bin = this._findCodeBuddyBinary();
    if (!bin) {
      await this.sendError(channel, `CodeBuddy CLI not found. Install it with: ${INSTALL_HINT}`);
      return;
    }

    // HARD minimum gate. A confirmed-older CLI has no stream-json contract to
    // parse; an undetermined version (supported === null) proceeds leniently.
    const ver = this._checkVersion(bin);
    if (ver.supported === false) {
      this._log(`Refusing to start: CodeBuddy ${ver.version} < minimum ${CODEBUDDY_MIN_VERSION}`);
      await this.sendError(channel,
        `CodeBuddy CLI ${ver.version} is below the minimum supported version ${CODEBUDDY_MIN_VERSION} ` +
        `(the line that ships headless stream-json output). Upgrade with: ${INSTALL_HINT}`);
      return;
    }
    if (ver.supported === null) {
      this._log('Could not determine the CodeBuddy version — proceeding leniently');
    }

    // Auto-title + resume-from on first encounter (parity with other adapters).
    if (!this._titledSessions.has(channel)) {
      this._titledSessions.add(channel);
      try {
        const info = await this.client.getSession(this.workspaceId, channel, this.token);
        const resumeFrom = info.resumeFrom;
        if (resumeFrom && !this._channelSessions[channel] && this._channelSessions[resumeFrom]) {
          this._channelSessions[channel] = { ...this._channelSessions[resumeFrom] };
          this._saveSessions();
        }
        const title = generateSessionTitle(content);
        if (title && !info.titleManuallySet && SESSION_DEFAULT_RE.test(info.title || '')) {
          await this.client.updateSession(this.workspaceId, channel, this.token, { title, autoTitle: true });
        }
      } catch {}
    }

    await this.sendStatus(channel, 'thinking...');

    // The Claude builder is reused verbatim: CodeBuddy takes the same
    // --append-system-prompt hook and reaches the workspace through the same
    // stdio MCP server, so the briefing it needs is character-for-character the
    // one that adapter already writes. A CodeBuddy-shaped copy would be a fork
    // to keep in sync for no behavioral difference.
    const systemPrompt = buildClaudeSystemPrompt({
      agentName: this.agentName,
      workspaceId: this.workspaceId,
      channelName: channel,
      mode: this._mode,
      model: this.modelLabel(),
      browserEnabled: await this.getBrowserEnabled(),
      toolMode: 'mcp',
    });

    const model = (this.workspaceModel || this.agentEnv.CODEBUDDY_MODEL || '').trim();
    if (model && !isValidModelId(model)) {
      // Never hand it to the CLI: on the cmd.exe fallback a quote, `&` or
      // newline in it would be re-parsed by cmd.exe.
      this._log(`Refusing to start: invalid model id ${JSON.stringify(redactSecrets(truncate(model, 80)))}`, 'warn');
      await this.sendError(channel,
        `Invalid CodeBuddy model id "${truncate(model, 80)}". A model id may only contain letters, digits `
        + 'and . _ - : / @ + [ ]. Pick another model in the workspace or fix CODEBUDDY_MODEL.');
      return;
    }
    const effort = (this.agentEnv.CODEBUDDY_EFFORT || '').trim();
    const maxTurns = parseInt(this.agentEnv.CODEBUDDY_MAX_TURNS || '', 10);

    // One retry: a stale session id (its transcript pruned, or the directory
    // re-keyed) fails the resume, and the turn is worth re-running fresh.
    for (let attempt = 0; attempt < 2; attempt++) {
      const resumeId = attempt === 0 ? this._resumableSession(channel, workingDir) : null;

      // Resuming → the CLI already holds the history, so send the bare turn.
      // Fresh → prepend a recap of the channel.
      let prompt = content;
      if (!resumeId) {
        const recap = await this._buildChannelRecap(channel, content);
        if (recap) prompt = `${recap}\n\n---\n\n${content}`;
      }

      const mcpConfigPath = this._writeMcpConfig(channel);
      const args = buildCodeBuddyArgs({
        appendSystemPrompt: systemPrompt,
        model,
        effort,
        maxTurns: Number.isFinite(maxTurns) ? maxTurns : undefined,
        resumeSessionId: resumeId || undefined,
        mcpConfigPath: mcpConfigPath || undefined,
        planMode: this._mode === 'plan',
      });

      let run;
      try {
        run = await this._runCodeBuddy(channel, bin, args, workingDir, prompt);
      } finally {
        if (mcpConfigPath) { try { fs.unlinkSync(mcpConfigPath); } catch {} }
      }

      if (run.userStopped) return;

      if (run.spawnError) {
        await this.sendError(channel,
          `CodeBuddy CLI could not be started (${redactSecrets(run.spawnError)}). Reinstall it with: ${INSTALL_HINT}`);
        return;
      }

      const verdict = classifyCodeBuddyRun(run);

      // A resume that produced nothing usable is the stale-session case: drop
      // the binding and retry once from scratch.
      if (resumeId && !verdict.ok && !run.anyOutput && attempt === 0) {
        this._log(`Resume of session ${resumeId} produced nothing — clearing and retrying fresh`);
        this._clearSession(channel);
        continue;
      }

      // Persist the session id for the next turn. It comes off the init frame,
      // so this survives a turn that failed at the model call.
      this._rememberSession(channel, run.sessionId || resumeId, workingDir);

      const resultText = run.result && run.result.text ? run.result.text.trim() : '';
      const finalText = resultText || (verdict.ok ? (run.lastAssistantText || '').trim() : '');
      // Refused tools do not fail the run, and the answer may still describe
      // the work as done. So a refusal nothing made up for goes FIRST, ahead of
      // that answer, and the turn is not reported as completed: `completed`
      // fires the "task finished" push and lets the workspace hand the request
      // on as done.
      //
      // Not on a plan turn, where refusing writes and commands is what was
      // asked of the CLI: those refusals neither lead the reply nor make it
      // an error. A refused read is still unexpected there and still said.
      const permissionMode = requestedPermissionMode(args);
      const denials = reportableDenials(run.denials, permissionMode);
      const expected = (run.denials || []).length - denials.length;
      if (expected) this._log(`${expected} refused call(s) not reported: the run was in ${permissionMode} mode, which refuses them by design`);
      const denialNotice = permissionDenialNotice(denials);
      // A blockquote, not `_…_`: a tool name with underscores (an MCP tool)
      // ended the emphasis in the middle of the line.
      const withNotice = (text) => (denialNotice ? `${blockquoteNotice(denialNotice)}\n\n${text}` : text);
      if (run.resolvedDenials) this._log(`${run.resolvedDenials} refused call(s) were made up for by a later call of the same tool on the same target`);

      if (verdict.ok) {
        try {
          await this.sendResponse(channel, withNotice(finalText || 'No response generated. Please try again.'),
            { statusKind: denialNotice ? 'error' : 'completed' });
        } catch {}
        return;
      }

      // A failed run that still produced text (the model answered, then a later
      // step failed) delivers the text with the reason appended rather than
      // replacing an answer the user can use — as an error, not a completion.
      if (finalText) {
        this._log(`Run reported ${verdict.kind} but returned text; text delivered`);
        try {
          await this.sendResponse(channel, withNotice(`${finalText}\n\n_${verdict.userMessage}_`), { statusKind: 'error' });
        } catch {}
        return;
      }

      try { await this.sendError(channel, withNotice(verdict.userMessage)); } catch {}
      return;
    }
  }
}

module.exports = CodeBuddyAdapter;
