/**
 * Antigravity CLI (agy) adapter for OpenAgents workspace.
 *
 * Successor to the Gemini CLI adapter: Google transitioned Gemini CLI into
 * Antigravity CLI in May 2026 and cut individual-account access to the old
 * CLI that June. agy is a closed-source Go binary — no npm runtime prefix —
 * driven headless via `agy -p <prompt> --output-format stream-json`.
 *
 * Stream interpretation, argv building, and failure classification live in
 * ./antigravity-stream.js (pure, unit-tested); this file owns process
 * lifecycle and workspace I/O, structurally mirroring gemini.js.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
// spawn() here is the WSL bridge from ../wsl: same signature as
// child_process.spawn, and a straight pass-through unless the resolved CLI
// lives on the other side of the Windows/WSL boundary.
const { spawn, resolveWslBinary, isWslBinary, toWslPath } = require('../wsl');

const BaseAdapter = require('./base');
const { whereBinary } = require('../paths');
const { isWindowsShim, nativeExeFor } = require('./windows-shim');
const { SESSION_DEFAULT_RE, generateSessionTitle, maskSecretValues } = require('./utils');
const { buildClaudeSystemPrompt, buildApiSkillsPrompt } = require('./workspace-prompt');
const { syncWorkspaceSkillFile } = require('./workspace-skill-file');
const { saveAttachments } = require('./attachment-files');
const {
  agyPromptFitsArgv,
  agyStdinMessage,
  buildAgyArgv,
  parseAgyEvent,
  AgyRunState,
  classifyAgyFailure,
  quietAgyMessage,
  agyShouldRetryStaleConversation,
  agyCountsAsDeadResume,
  AGY_DEAD_RESUME_LIMIT,
  agyBinaryCandidates,
} = require('./antigravity-stream');

const IS_WINDOWS = process.platform === 'win32';
// Idle watchdog, in 15-second ticks: no stdout for 5 minutes stops a run,
// or for 30 minutes while a tool step agy started has not finished.
const IDLE_TICKS = 20;
const TOOL_IDLE_TICKS = 120;

class AntigravityAdapter extends BaseAdapter {
  /**
   * @param {object} opts - BaseAdapter opts plus:
   * @param {Set} [opts.disabledModules]
   * @param {string} [opts.workingDir]
   */
  constructor(opts) {
    super(opts);
    this.disabledModules = opts.disabledModules || new Set();
    // Read-only pinned context, same as gemini: agy has no MCP bridge to the
    // workspace knowledge tools, so it can see the glossary but not write it.
    this._usesPinnedContext = true;
    this._channelConversations = {}; // channel → agy conversation_id
    this._channelProcesses = {}; // channel → child process
    // channel → resumed runs in a row that failed before any output. In
    // memory only: a restart starts the count again.
    this._resumeFailures = {};
    this._sessionsFile = path.join(
      os.homedir(), '.openagents', 'sessions',
      `${this.workspaceId}_${this.agentName}_antigravity.json`
    );
    this._loadSessions();
  }

  _loadSessions() {
    try {
      if (fs.existsSync(this._sessionsFile)) {
        const data = JSON.parse(fs.readFileSync(this._sessionsFile, 'utf-8'));
        if (data && typeof data === 'object') {
          Object.assign(this._channelConversations, data);
          this._log(`Loaded ${Object.keys(data).length} conversation(s)`);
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
      fs.writeFileSync(this._sessionsFile, JSON.stringify(this._channelConversations));
    } catch {}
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

  /**
   * What a failure to start agy means. A spawn ENOENT names the binary even
   * when the binary is there and the cwd is what is missing, and the bare
   * errno was posted as "Error processing message: spawn …/agy ENOENT" on
   * every message (daily errors dashboard, 2026-11-30). The folder is not
   * made here: a missing one can be an unmounted drive, and a fresh empty
   * folder in its place would hide that.
   */
  _spawnFailureMessage(e, bin) {
    if (e && e.code === 'EINVAL' && isWindowsShim(bin) && !isWslBinary(bin)) {
      return `Antigravity CLI could not start: only the launcher script ${bin} was found, and it cannot be run with the message as an argument. Reinstall Antigravity from OpenAgents Launcher (Agents → Antigravity) so that agy.exe is present, then try again.`;
    }
    const spawnEnoent = e && e.code === 'ENOENT'
      && (String(e.syscall || '').startsWith('spawn') || /^spawn\s/.test(String(e.message || '')));
    // A WSL-side binary is checked by the bridge, not by a host path.
    if (!spawnEnoent || isWslBinary(bin)) return `Error processing message: ${this._redact(e && e.message)}`;
    const dir = this.workingDir;
    if (dir && !(() => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } })()) {
      return `Antigravity CLI could not start: this agent's working directory does not exist (${dir}). Create it, or pick another folder in the agent's settings, then try again.`;
    }
    if (bin && fs.existsSync(bin)) {
      return `Antigravity CLI could not start: ${bin} is there but this system could not run it: a broken install, a build for another system, or a script whose interpreter is not on PATH. Reinstalling it from OpenAgents Launcher (Agents → Antigravity) fixes the first two.`;
    }
    return 'Antigravity CLI could not start: the agy CLI is no longer installed on this device. Reinstall it from OpenAgents Launcher (Agents → Antigravity), then try again.';
  }

  _findAgyBinary() {
    // PATH first (codepage-safe lookup, see whereBinary), then the install
    // script's fixed destinations.
    const candidates = agyBinaryCandidates({
      home: os.homedir(),
      isWindows: IS_WINDOWS,
      localAppData: process.env.LOCALAPPDATA,
    });
    const viaWhere = whereBinary('agy');
    // A launcher script first on PATH failed every message with "spawn EINVAL"
    // (daily errors dashboard, 2026-12-24): run the agy.exe it stands for.
    if (viaWhere) return IS_WINDOWS ? nativeExeFor(viaWhere, { exeName: 'agy.exe', fallbacks: candidates }) : viaWhere;
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    // Nothing native anywhere. Last of all, look inside WSL: a CLI the user
    // installed in their distro is a real install, and the marked path it comes
    // back as is what the spawn bridge in ../wsl turns into a wsl.exe run.
    return resolveWslBinary('agy');
  }

  /**
   * agy ignores a bare GEMINI_API_KEY unless the settings file also selects
   * the gemini provider — and, inversely, refuses to start when the provider
   * is selected but the key is missing. When the user configured a key for
   * this agent, select the provider for them; never touch the file otherwise
   * (a keyring/OAuth sign-in needs no provider entry and must not gain one,
   * or the CLI stops starting the day the key is removed).
   */
  _ensureAgyAuth() {
    if (this._agyAuthReady) return;
    this._agyAuthReady = true;
    try {
      const env = this.agentEnv || process.env;
      const apiKey = (env.GEMINI_API_KEY || '').trim();
      if (!apiKey) return; // OAuth / keyring — leave the user's setup alone.
      const dir = path.join(os.homedir(), '.gemini', 'antigravity-cli');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'settings.json');
      let settings = {};
      try { settings = JSON.parse(fs.readFileSync(file, 'utf-8')) || {}; } catch {}
      if (settings.modelProvider === 'gemini') return; // already selected.
      settings.modelProvider = 'gemini';
      fs.writeFileSync(file, JSON.stringify(settings, null, 2));
      this._log('Configured Antigravity CLI for API-key auth (~/.gemini/antigravity-cli/settings.json)');
    } catch (e) {
      this._log(`agy auth setup skipped: ${e.message}`);
    }
  }

  _buildAgyCmd(prompt, channelName, { skipResume = false } = {}) {
    this._ensureAgyAuth();
    const agyBin = this._findAgyBinary();
    if (!agyBin) {
      throw new Error(
        'agy CLI not found. Install with: curl -fsSL https://antigravity.google/cli/install.sh | bash'
      );
    }

    const pinned = this.pinnedPromptOpts(channelName);
    // No MCP bridge to the workspace: the commands are curl calls in a file in
    // the working folder, named by its path. When the file cannot be written
    // the commands go into the prompt instead.
    const skillPath = syncWorkspaceSkillFile(this);
    let systemPrompt = '\n' + buildClaudeSystemPrompt({
      agentName: this.agentName,
      workspaceId: this.workspaceId,
      channelName,
      mode: this._mode,
      model: this.modelLabel(),
      toolMode: 'skills',
      skillPath,
      inlineCommands: !skillPath,
      glossary: pinned.glossary ? { ...pinned.glossary, writeAccess: false } : null,
    });
    if (!skillPath) {
      systemPrompt += '\n' + buildApiSkillsPrompt({
        endpoint: this.endpoint, workspaceId: this.workspaceId, token: this.token, agentName: this.agentName,
        channelName, disabledModules: this.disabledModules, mode: this._mode,
      });
    }

    // No system-prompt flag in agy's print mode either — prepend it.
    const fullPrompt = `${systemPrompt}\n\n---\n\nUser message:\n${prompt}`;

    const env = this.agentEnv || process.env;
    const model = (env.ANTIGRAVITY_MODEL || env.AGY_MODEL || '').trim();

    // Too long for a command line: send it over stdin instead.
    const viaStdin = !agyPromptFitsArgv(fullPrompt);
    const args = buildAgyArgv({
      prompt: fullPrompt,
      model,
      conversationId: this._channelConversations[channelName],
      skipResume,
      viaStdin,
    });
    return { cmd: [agyBin, ...args], stdinPrompt: viaStdin ? fullPrompt : null };
  }

  async _handleMessage(msg) {
    let content = (msg.content || '').trim();
    const attachments = msg.attachments || [];

    const attText = await saveAttachments(this, msg.sessionId || this.channelName, attachments,
      (p) => (isWslBinary(this._findAgyBinary()) ? toWslPath(p) : p));
    if (attText) {
      content = content ? content + attText : attText.trim();
    }

    if (!content) return;

    const msgChannel = msg.sessionId || this.channelName;
    const sender = msg.senderName || msg.senderType || 'user';
    this._log(`Processing message from ${sender} in ${msgChannel}: ${content.slice(0, 80)}...`);

    if (!this._titledSessions.has(msgChannel)) {
      this._titledSessions.add(msgChannel);
      try {
        const info = await this.client.getSession(this.workspaceId, msgChannel, this.token);
        const resumeFrom = info.resumeFrom;
        if (resumeFrom && !this._channelConversations[msgChannel]) {
          const sourceConversation = this._channelConversations[resumeFrom];
          if (sourceConversation) {
            this._channelConversations[msgChannel] = sourceConversation;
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

    let cmd;
    let stdinPrompt = null;
    const cleanEnv = { ...(this.agentEnv || process.env) };

    let _shouldRetry = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const built = this._buildAgyCmd(content, msgChannel, { skipResume: attempt > 0 });
        cmd = built.cmd;
        stdinPrompt = built.stdinPrompt;
      } catch (e) {
        await this.sendError(msgChannel, e.message);
        return;
      }

      // Stopped while this turn was being prepared: start nothing (no tokens).
      if (this._stoppedBeforeStart(msgChannel)) return;
      // What this attempt resumes, before init overwrites it with the id agy
      // reports for the run.
      const resumed = attempt === 0 && !!this._channelConversations[msgChannel];

      try {
        const proc = spawn(cmd[0], cmd.slice(1), {
          stdio: [stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          env: cleanEnv,
          cwd: this.workingDir,
          detached: !IS_WINDOWS,
          windowsHide: true,
        });
        this._channelProcesses[msgChannel] = proc;
        // One turn, then EOF. Streaming input is a multi-turn mode; should
        // agy keep running after its result anyway, the run is over then and
        // it is stopped (see processLine), which is not a failure.
        let stoppedAfterResult = false;
        if (stdinPrompt && proc.stdin) {
          proc.stdin.on('error', () => {});
          proc.stdin.end(agyStdinMessage(stdinPrompt));
        }

        // By value only: the shape rules would mask ordinary paths and words.
        const mask = (text) => maskSecretValues(text, this._knownSecrets());
        const run = new AgyRunState({ mask });
        let stderrBuf = '';
        let stderrAtStop = null; // what agy had said when we stopped it
        let lineBuffer = '';
        let _pendingLines = Promise.resolve();

        if (proc.stderr) {
          proc.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf-8'); });
        }

        _shouldRetry = await new Promise((resolve, reject) => {
          let consecutiveTimeouts = 0;
          let lastDataTime = Date.now();
          let timeoutTimer = null;
          let idleKilled = false;
          let idleSeconds = 0;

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
                  try { await this.sendStatus(msgChannel, 'Processing...'); } catch {}
                }
                // 5 minutes of silence, or 30 while a tool step is still
                // running: a build or a test suite prints nothing to agy's
                // stdout until it is done (#1294).
                const limit = run.toolRunning() ? TOOL_IDLE_TICKS : IDLE_TICKS;
                if (consecutiveTimeouts >= limit) {
                  idleKilled = true;
                  idleSeconds = consecutiveTimeouts * 15;
                  this._log(`Process idle for ${idleSeconds}s, killing...`);
                  await this._stopProcess(proc);
                }
              }
            }, 15000);
          };
          startTimeoutMonitor();

          const processLine = async (line) => {
            const event = parseAgyEvent(line);
            if (!event) return;
            resetTimeout();
            for (const action of run.consume(event)) {
              if (action.type === 'conversation') {
                this._channelConversations[msgChannel] = action.id;
                this._saveSessions();
              } else if (action.type === 'thinking') {
                try { await this.sendThinking(msgChannel, action.text); } catch {}
              } else if (action.type === 'tool') {
                try { await this.sendStatus(msgChannel, mask(`${action.name} › ${action.preview}`)); } catch {}
              }
              // 'result' is read from `run` after exit.
              if (action.type === 'result' && stdinPrompt) {
                setTimeout(() => {
                  if (proc.exitCode !== null || proc.signalCode !== null) return;
                  stoppedAfterResult = true;
                  stderrAtStop = stderrBuf;
                  this._stopProcess(proc).catch(() => {});
                }, 5000).unref();
              }
            }
          };

          proc.on('exit', async (exitCode) => {
            if (timeoutTimer) clearInterval(timeoutTimer);
            const code = stoppedAfterResult ? 0 : exitCode;

            try { await _pendingLines; } catch {}

            const lines = lineBuffer.split('\n');
            for (const line of lines) {
              try { await processLine(line); } catch {}
            }

            delete this._channelProcesses[msgChannel];

            if (code !== 0) {
              this._log(`CLI exited with code ${code}`);
              if (stderrBuf.trim()) {
                this._log(`stderr: ${stderrBuf.trim().slice(0, 500)}`);
              }
            }

            const response = run.finalResponse();
            const failed = code !== 0 || run.status === 'ERROR';
            const producedOutput = run.producedOutput();
            // The conversation works: it answered, or at least got going.
            if (!failed || producedOutput) delete this._resumeFailures[msgChannel];
            // Stopped by the user (or the adapter is shutting down): the exit
            // says nothing about the conversation.
            const stopped = this._stopRequested === true || this._stoppingChannels.has(msgChannel);

            if (response && !failed) {
              try { await this.sendResponse(msgChannel, response); } catch {}
              resolve(false);
            } else if (!stopped && agyShouldRetryStaleConversation({
              failed, attempt, resumed, idleKilled, producedOutput,
              code, stderr: stderrBuf, error: run.error,
            })) {
              // A stored conversation id the CLI no longer knows fails the
              // whole run before anything happens — clear it and retry once
              // from scratch.
              this._log(`Stale conversation for ${msgChannel}, clearing and retrying without resume`);
              delete this._channelConversations[msgChannel];
              delete this._resumeFailures[msgChannel];
              this._saveSessions();
              resolve(true);
            } else if (failed) {
              // Surface the real reason (auth, provider config, bad model)
              // instead of a generic retry prompt — the gemini adapter's
              // silent-stderr dead end is what this branch fixes.
              const { kind, message } = classifyAgyFailure({
                code, stderr: stderrBuf, error: run.error, secrets: this._knownSecrets(),
                idleKilled, idleSeconds,
              });
              this._log(`run failed (${kind})`, 'error');
              // A dead conversation whose failure has a name (a timeout, a
              // dropped connection, a resume that hangs) is not caught by the
              // retry above and was resumed on every later message. Twice in
              // a row with nothing produced: the next message starts a fresh
              // one. This prompt is not replayed.
              if (agyCountsAsDeadResume({
                failed, resumed, producedOutput, idleKilled, stopped,
                code, stderr: stderrBuf, error: run.error,
              })) {
                const failures = (this._resumeFailures[msgChannel] || 0) + 1;
                this._resumeFailures[msgChannel] = failures;
                if (failures >= AGY_DEAD_RESUME_LIMIT) {
                  this._log(`Conversation for ${msgChannel} failed ${failures} resumed runs in a row before any output (${kind}); dropping it so the next message starts a fresh one`);
                  delete this._channelConversations[msgChannel];
                  delete this._resumeFailures[msgChannel];
                  this._saveSessions();
                }
              }
              try { await this.sendError(msgChannel, message); } catch {}
              resolve(false);
            } else {
              if (!run.sawText()) {
                // Not its "error: interrupted" about our own stop.
                const why = quietAgyMessage({ stderr: stderrAtStop ?? stderrBuf, secrets: this._knownSecrets() });
                this._log(`Run ended without a reply (status ${run.status || 'none'}): ${this._redact(stderrBuf.trim()).slice(-500) || 'nothing on stderr'}`, 'error');
                if (why) {
                  try { await this.sendError(msgChannel, why); } catch {}
                } else {
                  try { await this.sendResponse(msgChannel, 'No response generated. Please try again.'); } catch {}
                }
              }
              resolve(false);
            }
          });

          proc.on('error', (err) => {
            if (timeoutTimer) clearInterval(timeoutTimer);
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
        await this.sendError(msgChannel, this._spawnFailureMessage(e, cmd && cmd[0]));
        break;
      }
      if (!_shouldRetry) break;
    }
  }
}

module.exports = AntigravityAdapter;
