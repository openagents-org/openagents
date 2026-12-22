/**
 * Grok Build adapter for OpenAgents workspace (agent type `cursor`: Cursor was
 * renamed Grok Build on 2026-11-30, and the type id stays so existing agents
 * keep working).
 *
 * Bridges the Grok Build CLI (`grok`), or the legacy Cursor Agent CLI
 * (`cursor-agent`) on a device that has only that, to an OpenAgents workspace via:
 * - Polling loop for incoming messages
 * - CLI subprocess (stream-json) for task execution. `grok --output-format
 *   stream-json` emits the same events cursor-agent did (system/init,
 *   assistant, tool_call started/completed, result), so one parser reads both.
 * - SKILL.md file for workspace tool access
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
// spawn() here is the WSL bridge from ../wsl: same signature as
// child_process.spawn, and a straight pass-through unless the resolved CLI
// lives on the other side of the Windows/WSL boundary.
const { spawn } = require('../wsl');

const BaseAdapter = require('./base');
const { classifyRunFailure } = require('./run-failure');
const { formatAttachmentsForPrompt, SESSION_DEFAULT_RE, generateSessionTitle } = require('./utils');
const { buildCursorSkillMd, workspaceSkillName } = require('./workspace-prompt');
const { defaultAgentWorkdir, whichBinary, whereBinary, grokHome } = require('../paths');
const { resolveCursorNodeEntry } = require('./cursor-node-entry');

const IS_WINDOWS = process.platform === 'win32';
// How long the CLI gets to exit by itself after emitting its `result`.
const RESULT_EXIT_GRACE_MS = 3000;

// The Grok Build CLI's names. Its installer also adds a bare `agent` (and
// links `cursor-agent` to it on macOS/Linux); those take the legacy flags,
// which grok accepts too, so only these names get grok's own flags.
const GROK_NAMES = ['grok', 'gork'];
// The legacy Cursor Agent CLI's names.
const LEGACY_NAMES = ['cursor-agent', 'agent'];

const INSTALL_HINT = IS_WINDOWS
  ? 'irm https://x.ai/cli/unified/install.ps1 | iex'
  : 'curl -fsSL https://x.ai/cli/unified/install.sh | bash';

// What a failed run should tell the channel, per cause. The classifier
// appends the CLI's own words, redacted; see run-failure.js.
const CURSOR_GUIDANCE = {
  auth:
    'Grok Build could not authenticate. Set a Grok Build API key (GROK_BUILD_API_KEY) ' +
    'for this agent, or run `grok login` on the device.',
  quota:
    'Grok Build is rate-limiting this agent, or the plan is out of requests. Wait ' +
    'and try again, or check the usage on the Grok Build account.',
  network:
    "Grok Build could not reach its API from this device. Check the " +
    "device's network, or its proxy.",
  model:
    'Grok Build rejected the requested model. Check GROK_BUILD_MODEL for this agent, or ' +
    'clear it to use the CLI default.',
};

/**
 * The model the agent is set to: GROK_BUILD_MODEL, or CURSOR_MODEL from an env
 * that has not been through the rename (env-renames.js) — a bare process env.
 */
function agentModel(env) {
  return (env && (env.GROK_BUILD_MODEL || env.CURSOR_MODEL)) || '';
}

/**
 * The environment the CLI runs in. Both grok and the legacy cursor-agent read
 * the account key from CURSOR_API_KEY only, so the agent's GROK_BUILD_API_KEY
 * goes to them under that name, over any CURSOR_API_KEY the device carries.
 */
function cliEnv(env) {
  const out = { ...(env || {}) };
  if (out.GROK_BUILD_API_KEY) out.CURSOR_API_KEY = out.GROK_BUILD_API_KEY;
  delete out.GROK_BUILD_API_KEY;
  delete out.GROK_BUILD_MODEL;
  return out;
}

/** Whether a resolved CLI path is the Grok Build CLI itself (not a legacy name). */
function isGrokBinary(binPath) {
  // Either separator: a Windows path must read the same wherever this runs (WSL, tests).
  const base = String(binPath || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
  return GROK_NAMES.includes(base);
}

class CursorAdapter extends BaseAdapter {
  constructor(opts) {
    super(opts);
    this.disabledModules = opts.disabledModules || new Set();
    this._channelSessions = {};
    this._channelProcesses = {};
    this._stoppingChannels = new Set();
    this._sessionsFile = path.join(
      os.homedir(), '.openagents', 'sessions',
      `${this.workspaceId}_${this.agentName}_cursor.json`
    );
    this._loadSessions();
  }

  _loadSessions() {
    try {
      if (fs.existsSync(this._sessionsFile)) {
        const data = JSON.parse(fs.readFileSync(this._sessionsFile, 'utf-8'));
        if (data && typeof data === 'object') {
          Object.assign(this._channelSessions, data);
          this._log(`Loaded ${Object.keys(data).length} session(s)`);
        }
      }
    } catch {
      this._log('Could not load sessions file, starting fresh');
    }
  }

  _saveSessions() {
    try {
      const dir = path.dirname(this._sessionsFile);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this._sessionsFile, JSON.stringify(this._channelSessions));
    } catch {}
  }

  async _onControlAction(action, payload) {
    if (action === 'restart') {
      const channel = (payload && typeof payload === 'object') ? payload.channel : null;
      if (channel) {
        if (this._channelProcesses[channel]) {
          this._stoppingChannels.add(channel);
          await this._stopProcess(this._channelProcesses[channel]);
          delete this._channelProcesses[channel];
          this._dropChannelQueue(channel);
        }
        delete this._channelSessions[channel];
        this._saveSessions();
        try { await this.sendResponse(channel, 'Session cleared. Send a new message to start fresh.'); } catch {}
      }
      return;
    }
    // Shared actions (status, routines, skill.install, model.set).
    await super._onControlAction(action, payload);
  }

  stop() {
    this._stopAllProcesses(
      'Task interrupted — daemon restarting. Send another message to continue.'
    ).catch(() => {});
    super.stop();
  }

  async _stopProcess(proc) {
    if (!proc || proc.exitCode !== null) return;
    try {
      if (IS_WINDOWS) {
        try { proc.kill('SIGINT'); } catch {}
        const exited = await new Promise((resolve) => {
          if (proc.exitCode !== null) { resolve(true); return; }
          const timeout = setTimeout(() => resolve(false), 1500);
          proc.once('exit', () => { clearTimeout(timeout); resolve(true); });
        });
        if (!exited) {
          try { execSync(`taskkill /F /T /PID ${proc.pid}`, { timeout: 5000 }); } catch {}
        }
      } else {
        try { process.kill(-proc.pid, 'SIGTERM'); } catch {
          proc.kill('SIGTERM');
        }
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (done) return; done = true; resolve(); };
          const timeout = setTimeout(() => {
            try { process.kill(-proc.pid, 'SIGKILL'); } catch {
              proc.kill('SIGKILL');
            }
            const reapTimeout = setTimeout(finish, 1000);
            proc.once('exit', () => { clearTimeout(reapTimeout); finish(); });
          }, 1500);
          proc.once('exit', () => { clearTimeout(timeout); finish(); });
        });
      }
    } catch {}
  }

  async _buildChannelRecap(channelName, currentMessage) {
    const messages = await this.client.getRecentMessages(
      this.workspaceId, channelName, this.token, 30
    );
    if (!messages || messages.length === 0) return null;

    const lines = [];
    for (const m of messages) {
      const mt = m.messageType || 'chat';
      if (mt === 'status' || mt === 'thinking' || mt === 'loading') continue;
      const text = (m.content || '').trim();
      if (!text) continue;
      if (text === currentMessage) continue;
      const who = m.senderType === 'human'
        ? (m.senderName || 'user')
        : (m.senderName || 'agent');
      const truncated = text.length > 800 ? text.slice(0, 800) + '…' : text;
      lines.push(`[${who}] ${truncated}`);
    }
    if (lines.length === 0) return null;

    const tail = lines.slice(-15).join('\n');
    return (
      'You previously worked in this channel but your prior session is no ' +
      'longer available, so here is the recent conversation for context:\n\n' +
      tail
    );
  }

  async _stopAllProcesses(completionMessage = 'Execution stopped.') {
    const entries = Object.entries(this._channelProcesses);
    if (!entries.length) return;
    this._log(`Stopping ${entries.length} running process(es)...`);
    for (const [channel, proc] of entries) {
      this._stoppingChannels.add(channel);
      await this._stopProcess(proc);
      delete this._channelProcesses[channel];
      delete this._channelQueues[channel];
      try { await this.sendResponse(channel, completionMessage); } catch {}
    }
  }

  // ── Binary resolution ──

  _findCursorBinary() {
    return this._findGrokBinary() || this._findLegacyCursorBinary();
  }

  /**
   * The Grok Build CLI, wherever its installer or the user put it. Looked for
   * before any legacy name: once Grok Build is installed, a cursor-agent left
   * on PATH is the older program.
   */
  _findGrokBinary() {
    const home = os.homedir();
    const exe = IS_WINDOWS ? '.exe' : '';
    // Where the installers put it: $GROK_HOME/bin, and ~/.local/bin on macOS/Linux.
    const candidates = [
      path.join(grokHome(this.agentEnv || process.env), 'bin', `grok${exe}`),
      path.join(home, '.grok', 'bin', `grok${exe}`),
      ...(IS_WINDOWS ? [] : [path.join(home, '.local', 'bin', 'grok')]),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    // PATH (enriched — the installer edits the *registry* PATH, which an
    // already-running daemon does not see), then every known bin dir.
    return whereBinary(['grok']) || whichBinary('grok') || null;
  }

  /** The legacy Cursor Agent CLI, for a device that has not moved to Grok Build. */
  _findLegacyCursorBinary() {
    const home = os.homedir();
    const ext = IS_WINDOWS ? '.cmd' : '';
    const names = LEGACY_NAMES;

    // Tier 0: Isolated runtime prefix
    for (const name of names) {
      const runtimeCandidate = path.join(home, '.openagents', 'runtimes', 'cursor', 'node_modules', '.bin', `${name}${ext}`);
      if (fs.existsSync(runtimeCandidate)) return runtimeCandidate;
    }

    // Tier 0b: Legacy portable install
    for (const name of names) {
      const portableCandidate = path.join(home, '.openagents', 'nodejs', 'node_modules', '.bin', `${name}${ext}`);
      if (fs.existsSync(portableCandidate)) return portableCandidate;
    }

    // Tier 1: PATH search. Use the ENRICHED env so the lookup sees the dirs the
    // launcher adds — a freshly-run cursor installer updates the *user* PATH,
    // which the daemon's already-running process won't see, so `where` against
    // the daemon's own PATH comes up empty even though cursor-agent is installed.
    // windowsHide stops a console window from flashing.
    // Codepage-safe lookup (whereBinary forces UTF-8 output + verifies existence
    // so a non-ASCII/Chinese username isn't mangled into an ENOENT). Tries both
    // cursor-agent and the bare `agent` name across .cmd/.exe/no-ext.
    const viaWhere = whereBinary(names);
    if (viaWhere) return viaWhere;

    // Tier 2: Next to current Node.js interpreter (npm global)
    const nodeBinDir = path.dirname(process.execPath);
    for (const name of names) {
      const nearNode = path.join(nodeBinDir, `${name}${ext}`);
      if (fs.existsSync(nearNode)) return nearNode;
    }

    // Tier 3: Common install locations
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const candidates = IS_WINDOWS ? [
      // The Windows installer (install?win32=true) drops cursor-agent under the
      // user home's .local/bin — the same place the Unix installer uses. This
      // was missing, so a successful install was invisible to the launcher.
      path.join(home, '.local', 'bin', 'cursor-agent.exe'),
      path.join(home, '.local', 'bin', 'cursor-agent.cmd'),
      path.join(home, '.local', 'bin', 'cursor-agent'),
      path.join(home, '.local', 'bin', 'agent.exe'),
      path.join(home, '.local', 'bin', 'agent.cmd'),
      // Older/alternate layout: %LOCALAPPDATA%\Programs\cursor-agent\.
      path.join(localAppData, 'Programs', 'cursor-agent', 'cursor-agent.exe'),
      path.join(localAppData, 'Programs', 'cursor-agent', 'agent.exe'),
      // Windows native installer (install?win32=true) drops the CLI here.
      path.join(localAppData, 'cursor-agent', 'cursor-agent.cmd'),
      path.join(localAppData, 'cursor-agent', 'cursor-agent.exe'),
      path.join(localAppData, 'cursor-agent', 'agent.cmd'),
      path.join(localAppData, 'cursor-agent', 'agent.exe'),
      path.join(home, '.cursor', 'bin', 'cursor-agent.cmd'),
      path.join(home, '.cursor', 'bin', 'cursor-agent.exe'),
      path.join(home, '.cursor', 'bin', 'cursor-agent'),
      path.join(home, '.cursor', 'bin', 'agent.cmd'),
      path.join(home, '.cursor', 'bin', 'agent.exe'),
      path.join(home, '.cursor', 'bin', 'agent'),
      path.join(process.env.APPDATA || '', 'npm', 'cursor-agent.cmd'),
      path.join(process.env.APPDATA || '', 'npm', 'agent.cmd'),
    ] : [
      path.join(home, '.local', 'bin', 'cursor-agent'),
      path.join(home, '.local', 'bin', 'agent'),
      path.join(home, '.npm-global', 'bin', 'cursor-agent'),
      path.join(home, '.npm-global', 'bin', 'agent'),
      path.join(home, '.cursor', 'bin', 'cursor-agent'),
      path.join(home, '.cursor', 'bin', 'agent'),
      '/opt/homebrew/bin/cursor-agent',
      '/opt/homebrew/bin/agent',
      '/usr/local/bin/cursor-agent',
      '/usr/local/bin/agent',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }

    // Tier 4: Deep scan of every known bin dir (nvm/fnm/volta, homebrew, …).
    for (const name of names) {
      const viaWhich = whichBinary(name);
      if (viaWhich) return viaWhich;
    }

    return null;
  }

  _findNodeBin() {
    const home = os.homedir();
    const candidates = IS_WINDOWS
      ? [path.join(home, '.openagents', 'nodejs', 'node.exe')]
      : [path.join(home, '.openagents', 'nodejs', 'node'),
         path.join(home, '.openagents', 'nodejs', 'bin', 'node')];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    // Fall back to the node already running this daemon (absolute, always valid).
    // Bare 'node' can be off-PATH in a packaged daemon or CI runner.
    return process.execPath;
  }

  _resolveToNodeCmd(binPath) {
    // Cursor's own launcher first. Left to the `cmd.exe /c` fallback below, the
    // prompt goes through cmd.exe and PowerShell before it reaches node, and
    // cmd.exe stops reading a command line at its first newline. Every prompt
    // carries one (the identity header ends in a blank line), so the message
    // itself and every flag after it — --output-format, --trust, --force,
    // --model, --workspace, --resume — were dropped. The CLI then ran the
    // header alone, untrusted, and exited with "Workspace Trust Required",
    // which reached the chat as "No response generated".
    if (IS_WINDOWS) {
      const own = resolveCursorNodeEntry(binPath);
      if (own) return own;
    }
    const nodeBin = this._findNodeBin();
    if (IS_WINDOWS && binPath.toLowerCase().endsWith('.cmd')) {
      const cmdDir = path.dirname(path.resolve(binPath));
      const cmdContent = fs.readFileSync(binPath, 'utf-8');
      const jsMatch = cmdContent.match(/%dp0%\\([^\s"*?]+\.m?js)/i);
      if (jsMatch) {
        return [nodeBin, path.resolve(cmdDir, jsMatch[1])];
      }
      // .cmd shims that forward to a native .exe — resolve to the exe and spawn
      // it directly. Wrapping such a .cmd in `cmd.exe /c` caps the command line
      // at cmd.exe's 8191-char limit, truncating long args (e.g. system prompts).
      const exeMatch = cmdContent.match(/%dp0%\\([^\s"*?]+\.exe)/i);
      if (exeMatch) {
        return [path.resolve(cmdDir, exeMatch[1])];
      }
    } else {
      try {
        let target = binPath;
        if (fs.lstatSync(binPath).isSymbolicLink()) {
          target = path.resolve(path.dirname(binPath), fs.readlinkSync(binPath));
        }
        if (target.endsWith('.js') || target.endsWith('.mjs')) {
          return [nodeBin, target];
        }
      } catch {}
    }
    return null;
  }

  // ── Skill file writing ──

  _writeSkillFile(channelName, { grok = false } = {}) {
    // Never fall back to process.cwd() (C:\WINDOWS\system32 on a packaged
    // Windows daemon → EPERM); use a writable per-agent dir under ~/.openagents.
    const workDir = this.workingDir || defaultAgentWorkdir(this.agentName);
    const name = workspaceSkillName(this.agentName);
    let skillFile;
    if (grok) {
      // Grok Build only discovers a skill as <skills>/<name>/SKILL.md — a flat
      // .cursor/skills/<name>.md, what cursor-agent read, is never listed, so
      // the agent had no workspace tools. .grok/skills needs no project trust.
      const skillDir = path.join(workDir, '.grok', 'skills', name);
      fs.mkdirSync(skillDir, { recursive: true });
      skillFile = path.join(skillDir, 'SKILL.md');
    } else {
      const skillDir = path.join(workDir, '.cursor', 'skills');
      fs.mkdirSync(skillDir, { recursive: true });
      // Per-agent filename: agents sharing a working directory used to clobber
      // one shared openagents-workspace.md, so uploads carried the identity of
      // whichever agent wrote the file last. Drop that legacy file so a stale
      // copy (with another agent's embedded identity) can never be read again.
      skillFile = path.join(skillDir, `${name}.md`);
      try { fs.unlinkSync(path.join(skillDir, 'openagents-workspace.md')); } catch {}
    }

    const skillContent = buildCursorSkillMd({
      endpoint: this.endpoint,
      workspaceId: this.workspaceId,
      token: this.token,
      agentName: this.agentName,
      channelName,
      disabledModules: this.disabledModules,
    });
    fs.writeFileSync(skillFile, skillContent, 'utf-8');
    this._log(`Wrote workspace skill to ${skillFile}`);
  }

  // ── Command building ──

  _buildCursorCmd(prompt, channelName, { skipResume = false, agentBin = this._findCursorBinary() } = {}) {
    if (!agentBin) {
      throw new Error(`Grok Build CLI not found. Install with: ${INSTALL_HINT}`);
    }
    const grok = isGrokBinary(agentBin);

    // The CLI gets no system prompt from us, so it would otherwise learn its
    // identity ONLY from whichever workspace skill it happens to open. With a
    // shared working directory several agents' skills coexist (same
    // description, different embedded identity), so every spawn must pin who
    // this agent is and exactly which skill file is its interface — otherwise
    // it can read a sibling's skill and upload under that agent's name.
    const identityHeader =
      `[workspace] You are agent '${this.agentName}', answering in channel '${channelName}'. For ANY workspace ` +
      `operation (messages, files, agents, browser) read and follow ONLY the ` +
      `'${workspaceSkillName(this.agentName)}' skill. Other ` +
      `openagents-workspace-* skills belong to OTHER agents and carry the ` +
      `wrong identity — never use them.\n\n`;

    // grok's own flags: --always-approve, --cwd. cursor-agent's: --trust,
    // --force, --workspace (grok accepts those too, as hidden aliases, which is
    // what keeps a bare `agent` or a linked `cursor-agent` working).
    const cmd = grok
      ? [agentBin, '-p', identityHeader + prompt, '--output-format', 'stream-json', '--always-approve']
      : [agentBin, '-p', identityHeader + prompt, '--output-format', 'stream-json', '--trust', '--force'];

    // Model selection
    const model = agentModel(this.agentEnv || process.env);
    if (model) {
      cmd.push('--model', model);
    }

    // Working directory
    if (this.workingDir) {
      cmd.push(grok ? '--cwd' : '--workspace', this.workingDir);
    }

    // Resume existing conversation
    const sessionId = this._channelSessions[channelName];
    if (sessionId && !skipResume) {
      cmd.push('--resume', sessionId);
    }

    return cmd;
  }

  // ── Message handling ──

  async _handleMessage(msg) {
    let content = (msg.content || '').trim();
    const attachments = msg.attachments || [];

    const attText = formatAttachmentsForPrompt(attachments);
    if (attText) {
      content = content ? content + attText : attText.trim();
    }

    if (!content) return;

    const msgChannel = msg.sessionId || this.channelName;
    this._stoppingChannels.delete(msgChannel);
    const sender = msg.senderName || msg.senderType || 'user';
    this._log(`Processing message from ${sender} in ${msgChannel}: ${content.slice(0, 80)}...`);

    // Auto-title on first encounter
    if (!this._titledSessions.has(msgChannel)) {
      this._titledSessions.add(msgChannel);
      try {
        const info = await this.client.getSession(this.workspaceId, msgChannel, this.token);
        const resumeFrom = info.resumeFrom;
        if (resumeFrom && !this._channelSessions[msgChannel]) {
          const sourceSession = this._channelSessions[resumeFrom];
          if (sourceSession) {
            this._channelSessions[msgChannel] = sourceSession;
            this._saveSessions();
            this._log(`Resuming channel ${msgChannel} from ${resumeFrom}`);
          }
        }
        const title = generateSessionTitle(content);
        if (title && !info.titleManuallySet && SESSION_DEFAULT_RE.test(info.title || '')) {
          await this.client.updateSession(
            this.workspaceId, msgChannel, this.token,
            { title, autoTitle: true }
          );
        }
      } catch {}
    }

    await this.sendStatus(msgChannel, 'thinking...');

    // Which CLI runs this turn decides where its skill goes and which flags it takes.
    const agentBin = this._findCursorBinary();

    // Write workspace skill file before each spawn
    try {
      this._writeSkillFile(msgChannel, { grok: isGrokBinary(agentBin) });
    } catch (e) {
      this._log(`Warning: could not write skill file: ${e.message}`);
    }

    let cmd;
    let _shouldRetry = false;
    let effectiveContent = content;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        try {
          const recap = await this._buildChannelRecap(msgChannel, content);
          if (recap) effectiveContent = `${recap}\n\n---\n\n${content}`;
        } catch {}
      }

      try {
        cmd = this._buildCursorCmd(effectiveContent, msgChannel, { skipResume: attempt > 0, agentBin });
      } catch (e) {
        await this.sendError(msgChannel, e.message);
        return;
      }

    // Stopped while this turn was being prepared: start nothing (no tokens).
    if (this._stoppedBeforeStart(msgChannel)) return;

    try {
      const launcher = cmd[0];
      const resolved = this._resolveToNodeCmd(launcher);
      if (resolved) {
        cmd = [...resolved, ...cmd.slice(1)];
      } else if (IS_WINDOWS && cmd[0].toLowerCase().endsWith('.cmd')) {
        if (cmd.some((a) => typeof a === 'string' && a.includes('\n'))) {
          this._log(
            `Could not find the Cursor CLI's node.exe for ${launcher}; starting it through cmd.exe, `
            + 'which stops reading at the first newline, so the prompt and the flags after it may be truncated',
            'warn',
          );
        }
        cmd = ['cmd.exe', '/c', ...cmd];
      }

      const cleanEnv = cliEnv(this.agentEnv || process.env);
      // Starting node directly skips Cursor's launcher script, so set what the
      // script would have: its own name, and node's compile cache.
      if (IS_WINDOWS && resolved) {
        if (!cleanEnv.CURSOR_INVOKED_AS) cleanEnv.CURSOR_INVOKED_AS = path.basename(launcher);
        if (!cleanEnv.NODE_COMPILE_CACHE && cleanEnv.LOCALAPPDATA) {
          cleanEnv.NODE_COMPILE_CACHE = path.join(cleanEnv.LOCALAPPDATA, 'cursor-compile-cache');
        }
      }

      const proc = spawn(cmd[0], cmd.slice(1), {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv,
        cwd: this.workingDir,
        detached: !IS_WINDOWS,
        windowsHide: true,
      });
      this._channelProcesses[msgChannel] = proc;

      const lastResponseText = [];
      let hasToolUseSinceLastText = false;
      let postedThinking = false;
      let everPostedAnything = false;
      let stderrBuf = '';
      // Set from a result event with is_error — see the exit handler.
      let resultError = null;
      let lineBuffer = '';
      let _pendingLines = Promise.resolve();

      if (proc.stderr) {
        proc.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf-8'); });
      }

      _shouldRetry = await new Promise((resolve, reject) => {
        let consecutiveTimeouts = 0;
        let lastDataTime = Date.now();
        let timeoutTimer = null;
        let resultTimer = null;

        const resetTimeout = () => {
          consecutiveTimeouts = 0;
          lastDataTime = Date.now();
        };

        const startTimeoutMonitor = () => {
          timeoutTimer = setInterval(async () => {
            const elapsed = Date.now() - lastDataTime;
            if (elapsed >= 15000) {
              consecutiveTimeouts++;
              lastDataTime = Date.now();
              if (consecutiveTimeouts === 2) {
                try { await this.sendStatus(msgChannel, 'Compacting conversation...'); } catch {}
              }
              if (consecutiveTimeouts >= 20) {
                this._log(`Process idle for ${consecutiveTimeouts * 15}s, killing...`);
                await this._stopProcess(proc);
              }
            }
          }, 15000);
        };
        startTimeoutMonitor();

        const processLine = async (line) => {
          line = line.trim();
          if (!line) return;
          resetTimeout();

          let event;
          try { event = JSON.parse(line); } catch { return; }

          const eventType = event.type;

          if (eventType === 'assistant') {
            const blocks = (event.message || {}).content || [];
            for (const block of blocks) {
              if (block.type === 'text' && block.text && block.text.trim()) {
                if (hasToolUseSinceLastText) {
                  lastResponseText.length = 0;
                  hasToolUseSinceLastText = false;
                }
                lastResponseText.push(block.text.trim());
                postedThinking = true;
                everPostedAnything = true;
                try { await this.sendThinking(msgChannel, block.text.trim()); } catch {}
              }
            }
          } else if (eventType === 'tool_call') {
            const subtype = event.subtype || '';
            if (subtype === 'started') {
              hasToolUseSinceLastText = true;
              postedThinking = false;
              lastResponseText.length = 0;
              const tc = event.tool_call || {};
              const toolName = _extractToolName(tc);
              const toolDetail = _extractToolDetail(tc);
              const label = toolDetail ? `${toolName} › ${toolDetail}` : toolName;
              await this.sendStatus(msgChannel, label);
              everPostedAnything = true;
            }
          } else if (eventType === 'result') {
            const sessionId = event.session_id;
            if (sessionId) {
              this._channelSessions[msgChannel] = sessionId;
              this._saveSessions();
            }
            if (event.is_error) {
              // Kept for the exit handler: an errored result is the only place
              // the CLI says WHY, and it used to be logged and dropped.
              // grok puts the reason in `errors[]` rather than `result`.
              const errors = Array.isArray(event.errors) ? event.errors.filter(Boolean).join('\n') : '';
              resultError = String(event.result || '') || errors || 'Grok Build reported an error';
              this._log(`Grok Build error: ${resultError.slice(0, 200)}`);
            }
            // `result` ends the turn, but the CLI's -p does not always exit
            // after it. The reply is sent from the exit handler, so a CLI left
            // hanging held it back until the 300s idle kill — the minutes-long
            // first message. Give it a moment to exit on its own, then end it.
            if (!resultTimer) {
              resultTimer = setTimeout(() => {
                if (proc.exitCode !== null || proc.signalCode !== null) return;
                this._log(`CLI still running ${RESULT_EXIT_GRACE_MS}ms after its result, stopping it`);
                void this._stopProcess(proc);
              }, RESULT_EXIT_GRACE_MS);
            }
          } else if (eventType === 'system') {
            const sessionId = event.session_id;
            if (sessionId && !this._channelSessions[msgChannel]) {
              this._channelSessions[msgChannel] = sessionId;
              this._saveSessions();
            }
          }
        };

        proc.on('exit', async (code) => {
          if (timeoutTimer) clearInterval(timeoutTimer);
          if (resultTimer) clearTimeout(resultTimer);

          try { await _pendingLines; } catch {}

          const lines = lineBuffer.split('\n');
          for (const line of lines) {
            try { await processLine(line); } catch {}
          }

          delete this._channelProcesses[msgChannel];

          const stoppedByUser = this._stoppingChannels.has(msgChannel);

          if (stoppedByUser) {
            // BaseAdapter._handleUserStop cancels the plan before announcing.
          } else if (!msg._todoNudge) {
            try {
              // Pending includes work waiting for a human or an earlier step.
              // Only explicitly active work is eligible for automatic continuation.
              const remaining = (await this.getRemainingTodos(msgChannel))
                .filter((todo) => todo.status === 'in_progress');
              if (remaining.length > 0) {
                const items = remaining.map((t) => `- ${t.content}`).join('\n');
                const nudge = `You have ${remaining.length} remaining task(s) from your plan:\n${items}\n\nPlease continue working on them.`;
                if (!this._channelQueues[msgChannel]) this._channelQueues[msgChannel] = [];
                this._channelQueues[msgChannel].push({
                  content: nudge,
                  senderType: 'system',
                  senderName: 'system:todos',
                  sessionId: msgChannel,
                  messageType: 'chat',
                  _todoNudge: true,
                });
              }
            } catch {}
          }
          // Finishing a reminder does not cancel tasks waiting for user input.

          if (stoppedByUser) {
            this._stoppingChannels.delete(msgChannel);
            resolve(false);
            return;
          }

          this._log(`CLI exited: code=${code}, lastResponseText=${lastResponseText.length} items, everPosted=${everPostedAnything}, hasSession=${!!this._channelSessions[msgChannel]}`);
          if (code !== 0 && stderrBuf.trim()) {
            this._log(`stderr: ${stderrBuf.trim().slice(0, 500)}`);
          }

          // Why the run failed, if it did — from the errored result event, or
          // from stderr and the exit code when the CLI died before one.
          const failure = (code !== 0 || resultError)
            ? classifyRunFailure({
              code,
              stderr: stderrBuf,
              error: resultError,
              cli: 'Grok Build CLI',
              guidance: CURSOR_GUIDANCE,
              skip: ['session'],
              secrets: this._knownSecrets(),
            })
            : null;
          if (failure) this._log(`Run failed (${failure.kind})`, 'error');
          // Only a failure nothing explains is worth a fresh session. Clearing
          // it for a bad key or an exhausted quota throws the channel's history
          // away and buys a second helping of the same error.
          const worthRetrying = !failure || failure.kind === 'unknown';

          if (lastResponseText.length > 0) {
            const fullResponse = lastResponseText.join('\n').trim();
            if (/prompt is too long/i.test(fullResponse) && this._channelSessions[msgChannel]) {
              this._log(`Prompt too long with resumed session for ${msgChannel}, clearing and retrying`);
              delete this._channelSessions[msgChannel];
              this._saveSessions();
              resolve(true);
            } else if (fullResponse) {
              try { await this.sendResponse(msgChannel, fullResponse); } catch {}
              resolve(false);
            } else {
              resolve(false);
            }
          } else if (this._channelSessions[msgChannel] && !everPostedAnything && worthRetrying) {
            this._log(`Stale session detected for ${msgChannel}, clearing and retrying without resume`);
            delete this._channelSessions[msgChannel];
            this._saveSessions();
            resolve(true);
          } else if (failure) {
            try { await this.sendError(msgChannel, failure.message); } catch {}
            resolve(false);
          } else {
            if (!everPostedAnything) {
              try { await this.sendResponse(msgChannel, 'No response generated. Please try again.'); } catch {}
            }
            resolve(false);
          }
        });

        proc.on('error', (err) => {
          if (timeoutTimer) clearInterval(timeoutTimer);
          if (resultTimer) clearTimeout(resultTimer);
          reject(err);
        });

        proc.stdout.on('data', (chunk) => {
          lineBuffer += chunk.toString('utf-8');
          resetTimeout();
          const lines = lineBuffer.split('\n');
          lineBuffer = lines.pop();
          for (const line of lines) {
            _pendingLines = _pendingLines.then(() => processLine(line)).catch(() => {});
          }
        });
      });
    } catch (e) {
      this._log(`Error handling message: ${e.message}`);
      await this.sendError(msgChannel, `Error processing message: ${this._redact(e.message)}`);
      break;
    }
    if (!_shouldRetry) break;
    } // end for attempt

    delete this._channelProcesses[msgChannel];
  }
}

// grok reports some tools as a plain `function` call with its own tool id
// (grok 2.0.21: glob, grep, list_dir …); these read as the labels above.
const FUNCTION_LABELS = {
  glob: 'Glob', grep: 'Grep', list_dir: 'List', read_file: 'Read', write: 'Write',
  search_replace: 'Edit', run_terminal_command: 'Bash', web_search: 'WebSearch', web_fetch: 'WebFetch',
};

/**
 * Extract human-readable tool name from a stream-json tool_call object.
 * Both CLIs use nested keys like readToolCall, writeToolCall; grok names its
 * shell tool shellToolCall where cursor-agent said bashToolCall, and reports
 * others as a `function` call.
 */
function _extractToolName(tc) {
  if (tc.readToolCall) return 'Read';
  if (tc.writeToolCall) return 'Write';
  if (tc.editToolCall) return 'Edit';
  if (tc.bashToolCall || tc.terminalToolCall || tc.shellToolCall) return 'Bash';
  if (tc.globToolCall) return 'Glob';
  if (tc.grepToolCall) return 'Grep';
  if (tc.function) return FUNCTION_LABELS[tc.function.name] || tc.function.name || 'tool';
  const keys = Object.keys(tc).filter((k) => k.endsWith('ToolCall'));
  if (keys.length > 0) return keys[0].replace('ToolCall', '');
  return 'tool';
}

function _extractToolDetail(tc) {
  const call = tc.readToolCall || tc.writeToolCall || tc.editToolCall
    || tc.bashToolCall || tc.terminalToolCall || tc.shellToolCall || tc.globToolCall || tc.grepToolCall;
  let args = call && call.args;
  // A `function` call carries its arguments as a JSON string.
  if (!args && tc.function && typeof tc.function.arguments === 'string') {
    try { args = JSON.parse(tc.function.arguments); } catch { args = null; }
  }
  if (!args || typeof args !== 'object') return '';
  const detail = args.command || args.path || args.file_path || args.target_file || args.pattern
    || args.query || args.target_directory || '';
  return typeof detail === 'string' ? detail : '';
}

module.exports = CursorAdapter;
module.exports.resolveCursorNodeEntry = resolveCursorNodeEntry;
module.exports.isGrokBinary = isGrokBinary;
module.exports.cliEnv = cliEnv;
module.exports.agentModel = agentModel;
module.exports._extractToolName = _extractToolName;
module.exports._extractToolDetail = _extractToolDetail;
