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
const { createHash, randomUUID } = require('crypto');
const { rememberWorkspaceSessions } = require('./session-origins');

// Checked in order; the first match wins. `session` is the env var holding
// the host's own session id, when the host exports one.
const HOSTS = [
  { type: 'claude', label: 'Claude Code', match: (e) => has(e.CLAUDE_CODE_SESSION_ID) || has(e.CLAUDECODE), session: 'CLAUDE_CODE_SESSION_ID' },
  { type: 'codex', label: 'Codex', match: (e) => has(e.CODEX_SESSION_ID) || has(e.CODEX_THREAD_ID), session: 'CODEX_SESSION_ID' },
  { type: 'codebuddy', label: 'CodeBuddy', match: (e) => has(e.CODEBUDDY_SESSION_ID), session: 'CODEBUDDY_SESSION_ID' },
  { type: 'gemini', label: 'Gemini CLI', match: (e) => has(e.GEMINI_CLI), session: 'GEMINI_CLI_SESSION_ID' },
  { type: 'opencode', label: 'OpenCode', match: (e) => has(e.OPENCODE) || has(e.OPENCODE_SESSION_ID), session: 'OPENCODE_SESSION_ID' },
  { type: 'cursor', label: 'Cursor', match: (e) => has(e.CURSOR_AGENT), session: null },
];

function has(v) { return typeof v === 'string' && v.trim() !== ''; }

/** `{ type, label, sessionId }` for the agent running this process, or null. */
function detectHostAgent(env = process.env) {
  for (const host of HOSTS) {
    if (!host.match(env)) continue;
    const sessionId = host.session && has(env[host.session]) ? env[host.session].trim() : null;
    return { type: host.type, label: host.label, sessionId };
  }
  return null;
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
  'GEMINI_CLI', 'GEMINI_CLI_SESSION_ID', 'OPENCODE_SESSION_ID', 'CURSOR_AGENT', 'CURSOR_TRACE_ID',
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
  cursor: ['CURSOR_API_KEY'],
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

/** `provider/model` the session runs on, from `opencode export <id>` output. */
function opencodeSessionModel(exported) {
  const m = exported && exported.info && exported.info.model;
  if (m && m.providerID && m.id) return `${m.providerID}/${m.id}`;
  const msgs = (exported && exported.messages) || [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const info = msgs[i] && msgs[i].info;
    if (info && info.role === 'assistant' && info.providerID && info.modelID) return `${info.providerID}/${info.modelID}`;
  }
  return null;
}

/**
 * A plain-text transcript of an exported OpenCode session: what each side
 * said and which tools ran, newest part kept when it is longer than
 * `maxChars`. Reasoning is left out.
 */
function opencodeTranscript(exported, maxChars = 30000) {
  const lines = [];
  for (const msg of (exported && exported.messages) || []) {
    const role = msg && msg.info && msg.info.role === 'assistant' ? 'You' : 'User';
    for (const part of (msg && msg.parts) || []) {
      if (part.type === 'text' && part.text && !part.synthetic) {
        lines.push(`${role}: ${part.text.trim()}`);
      } else if (part.type === 'tool' && part.tool) {
        const state = part.state || {};
        const input = state.input ? JSON.stringify(state.input) : '';
        const output = typeof state.output === 'string' ? state.output.trim() : '';
        lines.push(`[You ran ${part.tool}${input ? ` ${input.slice(0, 500)}` : ''}${output ? ` → ${output.slice(0, 500)}` : ''}]`);
      }
    }
  }
  const text = lines.join('\n\n');
  if (text.length <= maxChars) return text;
  return `[…earlier part omitted…]\n\n${text.slice(text.length - maxChars)}`;
}

module.exports = {
  detectHostAgent, sandboxedHost, hostFreeEnv, hostAuthEnv,
  claudeConfigDir, claudeProjectDir, claudeTranscripts, findClaudeTranscript, snapshotTranscript, stageTranscript,
  pickOpencodeSession, opencodeSessionModel, opencodeTranscript,
  HOST_SESSION_KEYS,
};
