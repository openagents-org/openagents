'use strict';

/**
 * The agent a command runs inside of. `agn join` is meant to be run BY an
 * agent (Claude Code, Codex, ...) that a person already has open: it reads
 * which one from the variables that agent sets for the commands it runs, so
 * the workspace agent it creates is the same kind, signed in the same way,
 * and (for Claude Code) starts from the same conversation.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createHash, randomUUID } = require('crypto');
const { rememberWorkspaceSessions } = require('./session-origins');

// `match` reads the variables a host sets for the commands it runs; `session`
// is the one holding its own session id, when it exports one. `exe` is the
// host's program name, as its process shows it.
const HOSTS = [
  { type: 'claude', label: 'Claude Code', match: (e) => has(e.CLAUDE_CODE_SESSION_ID) || has(e.CLAUDECODE), session: 'CLAUDE_CODE_SESSION_ID', exe: /^claude$/i },
  { type: 'codex', label: 'Codex', match: (e) => has(e.CODEX_SESSION_ID) || has(e.CODEX_THREAD_ID), session: 'CODEX_SESSION_ID', exe: /^codex$/i },
  { type: 'codebuddy', label: 'CodeBuddy', match: (e) => has(e.CODEBUDDY_SESSION_ID), session: 'CODEBUDDY_SESSION_ID', exe: /^codebuddy$/i },
  { type: 'gemini', label: 'Gemini CLI', match: (e) => has(e.GEMINI_CLI), session: 'GEMINI_CLI_SESSION_ID', exe: /^gemini$/i },
  { type: 'opencode', label: 'OpenCode', match: (e) => has(e.OPENCODE) || has(e.OPENCODE_SESSION_ID), session: 'OPENCODE_SESSION_ID', exe: /^opencode(?:-cli)?$/i },
  // Grok Build (formerly Cursor): grok sets both CURSOR_AGENT and GROK_AGENT
  // for its commands; its process is grok (agent-host underneath), or the
  // legacy cursor-agent.
  { type: 'cursor', label: 'Grok Build', match: (e) => has(e.GROK_AGENT) || has(e.CURSOR_AGENT), session: null, exe: /^(?:grok|agent-host|cursor-agent)$/i },
  // Hermes sets nothing its commands could be told apart by in every mode,
  // so it is only ever recognised by its process (`processOnly`).
  { type: 'hermes', label: 'Hermes Agent', match: () => false, session: null, exe: /^hermes(?:_cli)?$/i, processOnly: true },
];

function has(v) { return typeof v === 'string' && v.trim() !== ''; }

// Interpreters a host CLI may run under ("node …/bin/opencode", "python …/hermes").
const INTERPRETER_RE = /^(?:node|nodejs|bun|deno|python[\d.]*)$/i;
const isAbsolute = (p) => path.posix.isAbsolute(p) || path.win32.isAbsolute(p);
const programBase = (p) => path.win32.basename(String(p || '')).replace(/\.(?:exe|cmd)$/i, '');

/**
 * The program names a process command line runs: its executable, and the
 * script (or `-m` module) an interpreter runs, past the interpreter's flags.
 * A path may hold spaces ("/Users/John Smith/.local/bin/hermes"): the longest
 * run of words that names a file on disk is taken as one. Words in the
 * arguments are never read ("zsh -c cd ~/opencode" runs zsh).
 */
function programNames(command, { exists = fs.existsSync } = {}) {
  const words = String(command || '').trim().split(/\s+/);
  const pathAt = (i) => {
    for (let k = Math.min(words.length, i + 8); k > i + 1; k--) {
      const candidate = words.slice(i, k).join(' ');
      try { if (isAbsolute(candidate) && exists(candidate)) return [programBase(candidate), k]; } catch {}
    }
    return [programBase(words[i]), i + 1];
  };
  const [exe, next] = pathAt(0);
  const names = [exe];
  if (!INTERPRETER_RE.test(exe)) return names;
  for (let i = next; i < words.length; i++) {
    if (words[i] === '-m' && words[i + 1]) return [...names, words[i + 1].split('.')[0]];
    if (words[i].startsWith('-')) continue;
    return [...names, pathAt(i)[0]];
  }
  return names;
}

/**
 * The command lines of this process's ancestors, nearest first; [] where they
 * cannot be read (Windows, or no `ps`). One `ps` call for the whole table;
 * `-ww` so a COLUMNS in the environment does not cut the lines short.
 */
function ancestorCommands({ pid = process.pid, exec = execFileSync, platform = process.platform } = {}) {
  if (platform === 'win32') return [];
  let table;
  try {
    table = exec('ps', ['-ww', '-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return [];
  }
  const procs = new Map();
  for (const line of String(table).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), command: m[3] });
  }
  const chain = [];
  let current = procs.get(pid);
  for (let depth = 0; current && depth < 32; depth++) {
    const parent = procs.get(current.ppid);
    if (!parent || current.ppid === pid) break;
    chain.push(parent.command);
    if (current.ppid <= 1) break;
    current = parent;
  }
  return chain;
}

/**
 * `{ type, label, sessionId }` for the agent running this process, or null.
 *
 * The candidates are the hosts whose variables are set, plus those that set
 * none (Hermes). The nearest of them among this process's ancestors is the
 * one running the command: OpenCode opened from a Codex session carries
 * Codex's thread id as well, and Hermes opened from one carries Codex's only.
 * Without a process table (Windows), or when no ancestor is a candidate, the
 * first host whose variables are set — the order before the tree was read.
 * A program that sets variables (a desktop app's Codex) is never taken for a
 * host on its process alone.
 *
 * `opts.ancestors` (nearest first) stands in for the process table in tests;
 * it is read only for the process's own environment.
 */
function detectHostAgent(env = process.env, opts = {}) {
  const matched = HOSTS.filter((host) => host.match(env));
  const candidates = [...matched, ...HOSTS.filter((host) => host.processOnly)];
  const chain = opts.ancestors !== undefined ? opts.ancestors
    : env === process.env ? ancestorCommands() : [];
  let host = null;
  for (const command of chain) {
    const names = programNames(command, opts);
    host = candidates.find((h) => names.some((n) => h.exe.test(n))) || null;
    if (host) break;
  }
  if (!host) host = matched[0] || null;
  if (!host) return null;
  const sessionId = host.session && has(env[host.session]) ? env[host.session].trim() : null;
  return { type: host.type, label: host.label, sessionId };
}

/** Whether this process runs inside a sandbox that a background daemon would inherit. */
function sandboxedHost(env = process.env) {
  return has(env.CODEX_SANDBOX) || has(env.CODEX_SANDBOX_NETWORK_DISABLED);
}

// Variables a host sets for the commands it runs that describe ITS session.
// Handed on to a daemon (and from it to the agents it spawns), they make a
// spawned CLI believe it runs inside the host's session.
const HOST_SESSION_KEYS = new Set([
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_SESSION_ID', 'CLAUDE_AGENT_SDK_VERSION', 'AI_AGENT',
  'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_CI', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_VERSION',
  'CODEBUDDY_SESSION_ID', 'CODEBUDDY_TOOL_CALL_ID', 'CODEBUDDY_CONVERSATION_REQUEST_ID',
  'CODEBUDDY_SESSION_KIND', 'CODEBUDDY_SESSION_NAME', 'CODEBUDDY_SESSION_LOG',
  'GEMINI_CLI', 'GEMINI_CLI_SESSION_ID', 'OPENCODE_SESSION_ID', 'CURSOR_AGENT', 'CURSOR_TRACE_ID', 'GROK_AGENT',
]);
// CLAUDE_CODE_* is mostly the host session's own wiring; these say how it signs in.
const KEPT_CLAUDE_CODE_KEYS = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']);

/** `env` without the host session's own variables. */
function hostFreeEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || HOST_SESSION_KEYS.has(key)) continue;
    if (key.startsWith('CLAUDE_CODE_') && !KEPT_CLAUDE_CODE_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

// How each type signs in and where it keeps its state, beyond the keys the
// registry lists. Copied onto the new agent so it runs the way the host does.
const AUTH_SETTINGS = {
  claude: [
    'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'AWS_REGION', 'AWS_PROFILE',
  ],
  codex: ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  codebuddy: ['CODEBUDDY_CONFIG_DIR', 'CODEBUDDY_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_GENAI_USE_VERTEXAI'],
  opencode: [
    'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME',
    'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY',
    'DEEPSEEK_API_KEY', 'XAI_API_KEY', 'AZURE_API_KEY', 'AZURE_OPENAI_API_KEY',
    'GOOGLE_CLOUD_PROJECT', 'VERTEX_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS',
    'AWS_REGION', 'AWS_PROFILE',
  ],
  // CURSOR_API_KEY is what grok reads; saved, it becomes GROK_BUILD_API_KEY (env-renames.js).
  cursor: ['GROK_BUILD_API_KEY', 'CURSOR_API_KEY', 'XAI_API_KEY'],
};
const SECRET_RE = /(KEY|TOKEN|SECRET)$/;

/**
 * The host's sign-in settings for `type`: `{ env, secrets }`, where `secrets`
 * lists the names (never the values) of credentials among them.
 */
function hostAuthEnv(type, env = process.env) {
  const out = {};
  const secrets = [];
  for (const key of AUTH_SETTINGS[type] || []) {
    if (!has(env[key])) continue;
    out[key] = env[key];
    if (SECRET_RE.test(key)) secrets.push(key);
  }
  return { env: out, secrets };
}

// ---------------------------------------------------------------------------
// Claude Code transcripts
// ---------------------------------------------------------------------------

function claudeConfigDir(env = process.env) {
  return has(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : path.join(os.homedir(), '.claude');
}

/** Claude Code keeps a cwd's sessions in projects/<cwd with every non-alphanumeric as '-'>. */
function claudeProjectDir(configDir, cwd) {
  return path.join(configDir, 'projects', String(cwd).replace(/[^A-Za-z0-9]/g, '-'));
}

const snapshotMarker = (file) => `${file}.openagents-snapshot`;

// Bind a marker to the file we created and to its last contents. A replaced
// file can contain identical bytes, and an in-place rewrite can keep the
// same file ID. Older empty markers carry no ownership evidence.
function snapshotRecord(stat, bytes) {
  if (!stat.isFile() || !stat.ino || !stat.birthtimeNs) return null;
  const digest = createHash('sha256').update(bytes).digest('hex');
  return `v1 ${stat.dev} ${stat.ino} ${stat.birthtimeNs} ${stat.mtimeNs} ${digest}\n`;
}

function isClaudeSnapshot(file) {
  let fd;
  try {
    const record = fs.readFileSync(snapshotMarker(file), 'utf8');
    if (!record.startsWith('v1 ')) return false;
    fd = fs.openSync(file, 'r');
    return record === snapshotRecord(fs.fstatSync(fd, { bigint: true }), fs.readFileSync(fd));
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function completeTranscript(file) {
  const data = fs.readFileSync(file);
  return data.subarray(0, data.lastIndexOf(0x0a) + 1);
}

function completeTranscriptSize(fd, buffer) {
  let end = fs.fstatSync(fd).size;
  while (end > 0) {
    const start = Math.max(0, end - buffer.length);
    const bytes = fs.readSync(fd, buffer, 0, end - start, start);
    const newline = buffer.subarray(0, bytes).lastIndexOf(0x0a);
    if (newline >= 0) return start + newline + 1;
    end = start;
  }
  return 0;
}

// A cross-project continuation and an old, unmarked snapshot can both start
// with the original cwd. Only complete JSONL records establish which extends which.
function preferClaudeOriginal(file, other, sessionId) {
  let leftFd, rightFd;
  try {
    try { leftFd = fs.openSync(file, 'r'); } catch { return other; }
    try { rightFd = fs.openSync(other, 'r'); } catch { return file; }
    const left = Buffer.allocUnsafe(64 * 1024);
    const right = Buffer.allocUnsafe(left.length);
    const leftSize = completeTranscriptSize(leftFd, left);
    const rightSize = completeTranscriptSize(rightFd, right);
    const common = Math.min(leftSize, rightSize);
    for (let offset = 0; offset < common; offset += left.length) {
      const size = Math.min(left.length, common - offset);
      const a = fs.readSync(leftFd, left, 0, size, offset);
      const b = fs.readSync(rightFd, right, 0, size, offset);
      if (a === size && b === size && left.subarray(0, size).equals(right.subarray(0, size))) continue;
      // The picker can show this ID, but a direct read must not guess a branch.
      if (sessionId) throw new Error(`Two Claude transcripts for ${sessionId} have different histories in different projects`);
      return file;
    }
    return rightSize > leftSize ? other : file;
  } finally {
    if (leftFd !== undefined) fs.closeSync(leftFd);
    if (rightFd !== undefined) fs.closeSync(rightFd);
  }
}

function originalClaudeNames(dir, sessionId) {
  try {
    if (sessionId) {
      const name = `${sessionId}.jsonl`;
      const file = path.join(dir, name);
      return fs.statSync(file).isFile() && !isClaudeSnapshot(file) ? [name] : [];
    }
    const names = new Set(fs.readdirSync(dir));
    return [...names].filter((name) => /^[0-9a-f-]{36}\.jsonl$/i.test(name)
      && (!names.has(snapshotMarker(name)) || !isClaudeSnapshot(path.join(dir, name))));
  } catch { return []; }
}

function claudeTranscripts(configDir, sessionId, source) {
  const projects = path.join(configDir, 'projects');
  const originals = new Map();
  if (source && path.basename(source) === `${sessionId}.jsonl` && fs.existsSync(source) && !isClaudeSnapshot(source)) {
    originals.set(path.basename(source), source);
  }
  let dirs = [];
  try { dirs = fs.readdirSync(projects, { withFileTypes: true }); } catch { /* no local projects */ }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const project = path.join(projects, dir.name);
    for (const name of originalClaudeNames(project, sessionId)) {
      const file = path.join(project, name);
      const previous = originals.get(name);
      originals.set(name, previous && path.relative(file, previous) ? preferClaudeOriginal(previous, file, sessionId) : file);
    }
  }
  return [...originals.values()];
}

/** The original transcript, including a seed supplied from a different config directory. */
function findClaudeTranscript(sessionId, configDir, source) {
  if (!/^[A-Za-z0-9-]+$/.test(String(sessionId || ''))) return null;
  return claudeTranscripts(configDir, sessionId, source)[0] || null;
}

const PERSONAL_TRANSCRIPT = 'PERSONAL_TRANSCRIPT';
const personalTranscriptError = () => Object.assign(
  new Error('A personal Claude transcript already exists in the agent working directory'), { code: PERSONAL_TRANSCRIPT });

/**
 * Copy a transcript into `destDir`, by default under its own session id, keeping only
 * complete lines: the source may be a chat that is still writing to it.
 */
function snapshotTranscript(src, destDir, id = path.basename(src, '.jsonl')) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const dest = path.join(destDir, `${id}.jsonl`);
  if (fs.existsSync(dest) && !path.relative(fs.realpathSync(src), fs.realpathSync(dest))) return src;
  const data = completeTranscript(src);
  const marker = snapshotMarker(dest);
  const temp = `${dest}.${randomUUID()}.tmp`;
  const claim = `${temp}.marker`;
  let record;
  try {
    if (fs.existsSync(marker) && fs.existsSync(dest)) {
      // Append through a verified open handle. Replacing the pathname while
      // this runs cannot redirect the write to the replacement.
      const fd = fs.openSync(dest, fs.constants.O_RDWR | fs.constants.O_APPEND);
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        const previous = fs.readFileSync(fd);
        if (data.equals(previous)) return dest;
        const expected = snapshotRecord(stat, previous);
        if (!expected || fs.readFileSync(marker, 'utf8') !== expected) {
          throw personalTranscriptError();
        }
        if (!data.subarray(0, previous.length).equals(previous)) throw new Error('The staged Claude transcript has different history');
        // Only one writer can claim this revision. If interrupted, an
        // unmarked transcript is treated as personal on the next attempt.
        fs.renameSync(marker, claim);
        const current = fs.fstatSync(fd, { bigint: true });
        if (fs.readFileSync(claim, 'utf8') !== expected || current.size !== stat.size || current.mtimeNs !== stat.mtimeNs) {
          throw new Error('The staged Claude transcript changed during refresh');
        }
        fs.unlinkSync(claim);
        fs.writeFileSync(fd, data.subarray(previous.length));
        record = snapshotRecord(fs.fstatSync(fd, { bigint: true }), data);
      } finally { fs.closeSync(fd); }
    } else {
      // Publish exclusively. A personal transcript may appear after the scan.
      try {
        fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
        record = snapshotRecord(fs.statSync(temp, { bigint: true }), data);
        try { fs.linkSync(temp, dest); } catch (e) {
          if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes(e.code)) throw e;
          const fd = fs.openSync(dest, 'wx', 0o600);
          try {
            fs.writeFileSync(fd, data);
            record = snapshotRecord(fs.fstatSync(fd, { bigint: true }), data);
          } finally { fs.closeSync(fd); }
        }
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (fs.readFileSync(dest).equals(data)) return dest;
        throw personalTranscriptError();
      }
    }
    if (record) {
      // The record comes from the created/opened file, never from a later
      // lookup of dest. An orphaned sidecar is harmless to a new file there.
      fs.writeFileSync(claim, record, { mode: 0o600, flag: 'wx' });
      fs.renameSync(claim, marker);
      if (!isClaudeSnapshot(dest)) throw new Error('The staged Claude transcript changed before use');
    }
  } finally {
    fs.rmSync(claim, { force: true });
    fs.rmSync(temp, { force: true });
  }
  return dest;
}

/**
 * Stage a transcript for `--resume` in `destDir` and return the id it has there.
 *
 * Releases before ownership markers staged a bare copy under the session's own
 * id, and refreshed it for every new channel. Nothing tells that copy from a
 * personal file, so it is never written to. When all it holds is the start of
 * this conversation, stage beside it under an id of our own. The id is stable
 * per folder, so later channels refresh one copy. Claude Code resumes by file
 * name, whatever session id the records carry.
 */
function stageTranscript(src, destDir) {
  const id = path.basename(src, '.jsonl');
  try {
    snapshotTranscript(src, destDir);
    return id;
  } catch (e) {
    if (e.code !== PERSONAL_TRANSCRIPT) throw e;
    const existing = fs.readFileSync(path.join(destDir, `${id}.jsonl`));
    const data = completeTranscript(src);
    if (!existing.length || !data.subarray(0, existing.length).equals(existing)) throw e;
  }
  const h = createHash('sha256').update(`${id}\0${path.resolve(destDir)}`).digest('hex');
  const staged = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  rememberWorkspaceSessions('claude', [staged]); // before the picker can see the file
  snapshotTranscript(src, destDir, staged);
  return staged;
}

// ---------------------------------------------------------------------------
// OpenCode sessions
// ---------------------------------------------------------------------------
//
// OpenCode sets OPENCODE=1 for the commands it runs but no session id, so the
// session is found by where it runs: the most recently updated one in the
// directory the command was run from is the chat running it.

/** Pick the chat's session from `opencode session list --format json` output. */
function pickOpencodeSession(sessions, cwd) {
  const want = realpath(cwd);
  const here = (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s && s.id && s.directory && realpath(s.directory) === want)
    .sort((a, b) => (Number(b.updated) || 0) - (Number(a.updated) || 0));
  return here[0] || null;
}

function realpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p || '')); }
}

/**
 * The CLI the OpenCode desktop app ships, or null. The app runs OpenCode 2.x
 * through its own `opencode-cli`, which is not on PATH, so a chat in the app
 * can't be looked up by running `opencode`. The app keeps the CLI in its
 * resources and copies it to a folder per version under its data directory.
 */
function opencodeDesktopCli(env = process.env, platform = process.platform) {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  const exe = platform === 'win32' ? 'opencode-cli.exe' : 'opencode-cli';
  const appId = 'ai.opencode.desktop';
  let resources = [];
  let dataDir;
  if (platform === 'win32') {
    resources = [path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', appId, 'resources')];
    dataDir = path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), appId);
  } else if (platform === 'darwin') {
    resources = ['/Applications', path.join(home, 'Applications')].map((d) => path.join(d, 'OpenCode.app', 'Contents', 'Resources'));
    dataDir = path.join(home, 'Library', 'Application Support', appId);
  } else {
    dataDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), appId);
  }
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const found = resources.map((d) => path.join(d, exe)).find(isFile);
  if (found) return found;
  const cliDir = path.join(dataDir, 'cli');
  let versions = [];
  try { versions = fs.readdirSync(cliDir).map((v) => path.join(cliDir, v, exe)).filter(isFile); } catch { /* none */ }
  versions.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return versions[0] || null;
}

/**
 * Whether an export is OpenCode 2.x's: its messages carry a `type` (user,
 * assistant, idle) and their content inline, where 1.x has `info` and `parts`.
 */
function isOpencodeV2Export(exported) {
  const msgs = (exported && exported.messages) || [];
  return msgs.some((m) => m && typeof m.type === 'string' && !m.info);
}

/** `provider/model` the session runs on, from an `opencode export` (1.x) or `session export` (2.x). */
function opencodeSessionModel(exported) {
  const m = exported && exported.info && exported.info.model;
  if (m && m.providerID && m.id) return `${m.providerID}/${m.id}`;
  const msgs = (exported && exported.messages) || [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i] || {};
    const info = msg.info;
    if (info && info.role === 'assistant' && info.providerID && info.modelID) return `${info.providerID}/${info.modelID}`;
    if (msg.type === 'assistant' && msg.model && msg.model.providerID && msg.model.id) return `${msg.model.providerID}/${msg.model.id}`;
  }
  return null;
}

/**
 * The model OpenCode itself would use here, as `provider/model`, or null: the
 * `model` in the person's OpenCode config (the project's files from `cwd` up,
 * then the global ones), else the model they picked last in OpenCode. For an
 * agent whose chat could not be found when it joined, so no model came with it.
 */
function opencodeOwnModel(env = process.env, cwd = null) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const read = (file) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return ''; } };
  const qualified = (m) => (typeof m === 'string' && /^[^\s/]+\/\S+$/.test(m.trim()) ? m.trim() : null);
  const fromConfig = (text) => {
    if (!text) return null;
    try { return qualified(JSON.parse(text).model); } catch {}
    // .jsonc, or a file with a trailing comma: the first "model" line is the top-level one.
    const m = /^\s*"model"\s*:\s*"([^"]+)"/m.exec(text);
    return m ? qualified(m[1]) : null;
  };
  const names = ['opencode.json', 'opencode.jsonc'];
  const files = [];
  for (let dir = cwd ? path.resolve(cwd) : ''; dir; ) {
    files.push(...names.map((f) => path.join(dir, f)), ...names.map((f) => path.join(dir, '.opencode', f)));
    const up = path.dirname(dir);
    dir = up === dir ? '' : up;
  }
  if (env.OPENCODE_CONFIG) files.push(env.OPENCODE_CONFIG);
  if (env.OPENCODE_CONFIG_DIR) files.push(...names.map((f) => path.join(env.OPENCODE_CONFIG_DIR, f)));
  const globalDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  files.push(...[...names, 'config.json'].map((f) => path.join(globalDir, f)));
  for (const file of files) {
    const model = fromConfig(read(file));
    if (model) return model;
  }
  try {
    const state = JSON.parse(read(path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'opencode', 'model.json')));
    const last = Array.isArray(state.recent) ? state.recent[0] : null;
    if (last && last.providerID && last.modelID) return `${last.providerID}/${last.modelID}`;
  } catch {}
  return null;
}

/** The text of a 2.x tool result: a list of content parts, or a plain string. */
function opencodeToolOutput(state) {
  if (typeof state.output === 'string') return state.output.trim();
  if (Array.isArray(state.content)) {
    return state.content.filter((c) => c && c.type === 'text' && c.text).map((c) => c.text).join('\n').trim();
  }
  return '';
}

/**
 * A plain-text transcript of an exported OpenCode session: what each side
 * said and which tools ran, newest part kept when it is longer than
 * `maxChars`. Reasoning is left out. Reads both the 1.x export (`info` and
 * `parts` per message) and the 2.x one (`type`, with the user's `text` or the
 * assistant's `content`).
 */
function opencodeTranscript(exported, maxChars = 30000) {
  const lines = [];
  const tool = (name, input, output) => {
    const args = input ? (typeof input === 'string' ? input : JSON.stringify(input)) : '';
    lines.push(`[You ran ${name}${args ? ` ${args.slice(0, 500)}` : ''}${output ? ` → ${output.slice(0, 500)}` : ''}]`);
  };
  for (const msg of (exported && exported.messages) || []) {
    if (!msg) continue;
    if (!msg.info && msg.type === 'user') {
      if (typeof msg.text === 'string' && msg.text.trim()) lines.push(`User: ${msg.text.trim()}`);
      continue;
    }
    if (!msg.info && msg.type === 'assistant') {
      for (const part of msg.content || []) {
        if (part && part.type === 'text' && part.text && part.text.trim()) lines.push(`You: ${part.text.trim()}`);
        else if (part && part.type === 'tool' && part.name) tool(part.name, (part.state || {}).input, opencodeToolOutput(part.state || {}));
      }
      continue;
    }
    const role = msg.info && msg.info.role === 'assistant' ? 'You' : 'User';
    for (const part of msg.parts || []) {
      if (part.type === 'text' && part.text && !part.synthetic) {
        lines.push(`${role}: ${part.text.trim()}`);
      } else if (part.type === 'tool' && part.tool) {
        tool(part.tool, (part.state || {}).input, opencodeToolOutput(part.state || {}));
      }
    }
  }
  const text = lines.join('\n\n');
  if (text.length <= maxChars) return text;
  return `[…earlier part omitted…]\n\n${text.slice(text.length - maxChars)}`;
}

// The variable OpenCode reads each built-in provider's key from.
const OPENCODE_PROVIDER_KEYS = {
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  google: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  xai: ['XAI_API_KEY'],
  azure: ['AZURE_API_KEY'],
};

/**
 * Whether the OpenCode 1.x CLI an agent runs on can find a key for `model`'s
 * provider: in the agent's environment, in its `auth.json`, or named in its
 * config. OpenCode 2.x (the desktop app) keeps the keys it is given in its
 * database instead, which 1.x does not read. OpenCode Zen (`opencode/…`)
 * needs no key of its own.
 */
function opencodeProviderReachable(model, env = process.env) {
  const provider = String(model || '').split('/')[0].trim().toLowerCase();
  if (!provider || provider === 'opencode') return true;
  if ((OPENCODE_PROVIDER_KEYS[provider] || []).some((k) => has(env[k]))) return true;
  const home = os.homedir();
  const dataDir = has(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(dataDir, 'opencode', 'auth.json'), 'utf8'));
    if (auth && auth[provider]) return true;
  } catch { /* no auth.json */ }
  const configDir = has(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, '.config');
  const configs = ['opencode.json', 'opencode.jsonc', 'config.json'].map((f) => path.join(configDir, 'opencode', f));
  if (has(env.OPENCODE_CONFIG)) configs.push(env.OPENCODE_CONFIG);
  return configs.some((f) => {
    try { return fs.readFileSync(f, 'utf8').includes(`"${provider}"`); } catch { return false; }
  });
}

module.exports = {
  detectHostAgent, ancestorCommands, programNames, sandboxedHost, hostFreeEnv, hostAuthEnv,
  claudeConfigDir, claudeProjectDir, claudeTranscripts, findClaudeTranscript, snapshotTranscript, stageTranscript,
  pickOpencodeSession, opencodeSessionModel, opencodeOwnModel, opencodeTranscript,
  opencodeDesktopCli, isOpencodeV2Export, opencodeProviderReachable,
  HOST_SESSION_KEYS,
};
