'use strict';

/**
 * The user's own past sessions in local coding-agent CLIs, read so they can
 * be imported into a workspace (each picked session becomes a thread).
 *
 *   Claude Code  <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<cwd-slug>/<id>.jsonl
 *   Codex        <CODEX_HOME or ~/.codex>/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl
 *   OpenCode     through its CLI: `opencode db`, `opencode export <id>`
 *   Hermes       <HERMES_HOME or ~/.hermes>/state.db (and profiles/<p>/state.db),
 *                SQLite: sessions + messages tables
 *
 * Each type is one reader ({list, read}) in READERS below; adding a tool is
 * adding a reader.
 *
 * listLocalSessions(type) is cheap enough to show a picker: id, title (the
 * first real prompt), working folder, last activity and message count.
 * readLocalSession(type, id) turns one session into a plain conversation:
 * what the person asked, what the agent answered, and a one-line note per
 * tool call ("Ran: npm test") — never tool output or file contents. Secrets
 * are masked in everything returned (the same rules adapters use). Files are only ever read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const childProcess = require('child_process');
const { redactSecrets } = require('./adapters/utils');
const { claudeTranscripts } = require('./host-agent');
const { openAgentsHomes, workspaceSessionIds } = require('./session-origins');

const TYPES = ['claude', 'codex', 'opencode', 'hermes'];
const MAX_TEXT = 8000;          // per message, after masking
const TITLE_LEN = 120;
const DEFAULT_LIMIT = 200;      // sessions listed, newest first

// ── secrets ────────────────────────────────────────────────────────────────

// OpenCode's bounded prompt preview can end before the PEM footer.
const PRIVATE_KEY = /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;

/** Text with credentials masked: the same rules as everything adapters post
 *  (adapters/utils.js redactSecrets), plus whole private-key blocks. */
function maskSecrets(text) {
  return redactSecrets(String(text || '').replace(PRIVATE_KEY, '[REDACTED_PRIVATE_KEY]'), []);
}

function clip(text, n = MAX_TEXT) {
  const s = String(text || '').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function oneLine(text, n = TITLE_LEN) {
  return clip(String(text || '').replace(/\s+/g, ' '), n);
}

// ── locations ──────────────────────────────────────────────────────────────

function claudeHome(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function codexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function walk(dir, match, out = [], depth = 0) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 4) walk(p, match, out, depth + 1);
    else if (e.isFile() && match(e.name)) out.push(p);
  }
  return out;
}

function sessionFiles(type, env, id) {
  if (type === 'claude') return claudeTranscripts(claudeHome(env), id);
  if (type === 'codex') return walk(path.join(codexHome(env), 'sessions'), (n) => /^rollout-.*\.jsonl$/.test(n));
  return [];
}

function* readLines(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder('utf8');
    let pending = '';
    for (;;) {
      const size = fs.readSync(fd, chunk, 0, chunk.length, null);
      // Flush the last record even when it has no trailing newline.
      const text = size ? decoder.write(chunk.subarray(0, size)) : decoder.end() + '\n';
      const lines = text.split('\n');
      lines[0] = pending + lines[0];
      pending = lines.pop();
      for (const line of lines) {
        const record = line.trim();
        if (!record) continue;
        try { yield JSON.parse(record); } catch { /* a partial record while the CLI writes */ }
      }
      if (!size) break;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ── Claude Code ────────────────────────────────────────────────────────────

// Text the CLI injects into the user's turn that the person didn't type.
const CLAUDE_INJECTED = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|user-memory-input|bash-input|bash-stdout|bash-stderr)\b/;
// Whole blocks of it, including what a `!command` printed: never imported.
const CLAUDE_INJECTED_BLOCK = /<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|user-memory-input|bash-input|bash-stdout|bash-stderr)\b[^>]*>[\s\S]*?<\/\1>/g;

function claudeText(content, { forTitle = false } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .filter((t) => !(forTitle && CLAUDE_INJECTED.test(t)))
    .join('\n');
}

function toolNote(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const target = i.command || i.cmd || i.file_path || i.path || i.pattern || i.url || i.query || i.description || '';
  const verb = /^(bash|shell|exec|local_shell|terminal|run_command|execute_command)$/i.test(name) ? 'Ran' : `Used ${name}`;
  return oneLine(target ? `${verb}: ${Array.isArray(target) ? target.join(' ') : target}` : verb, 200);
}

function parseClaude(lines, onMessage) {
  let cwd = null;
  for (const o of lines) {
    if (!o || typeof o !== 'object') continue;
    if (o.cwd && !cwd) cwd = o.cwd;
    if (o.isSidechain) continue; // sub-agent chatter
    if (o.isMeta || o.isCompactSummary) continue; // CLI-written, not the person's
    const m = o.message;
    if (!m || (o.type !== 'user' && o.type !== 'assistant')) continue;
    const at = o.timestamp || null;
    if (o.type === 'user') {
      if (Array.isArray(m.content) && m.content.every((b) => b && b.type === 'tool_result')) continue;
      const text = claudeText(m.content).replace(CLAUDE_INJECTED_BLOCK, '').split('\n').filter((l) => !CLAUDE_INJECTED.test(l)).join('\n');
      if (text.trim() && !CLAUDE_INJECTED.test(text)) onMessage({ role: 'user', text, at });
    } else {
      const text = claudeText(m.content);
      if (text.trim()) onMessage({ role: 'assistant', text, at });
      if (Array.isArray(m.content)) {
        for (const b of m.content) if (b && b.type === 'tool_use') onMessage({ role: 'tool', text: toolNote(b.name || 'tool', b.input), at });
      }
    }
  }
  return cwd;
}

// ── Codex ──────────────────────────────────────────────────────────────────

// Codex puts AGENTS.md and environment details in user-role messages.
const CODEX_INJECTED = /^\s*<(environment_context|user_instructions|permissions|turn_aborted|recommended_plugins|user_shell_command)\b|^\s*# AGENTS\.md instructions|^\s*The following is the Codex agent history\b/;
// A user-role message that is nothing but <snake_case>…</snake_case> blocks
// is context the CLI added (newer versions add new kinds), not typing.
const ONLY_TAG_BLOCKS = /^(?:\s*<([a-z][a-z0-9_]*)\b[^>]*>[\s\S]*?<\/\1>\s*)+$/;

function codexText(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content
    .filter((c) => c && (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

function parseCodex(lines, onMessage) {
  let cwd = null;
  for (const o of lines) {
    if (!o || typeof o !== 'object') continue;
    const p = o.payload && typeof o.payload === 'object' ? o.payload : {};
    if (o.type === 'session_meta' && !cwd) cwd = p.cwd || null;
    if (o.type === 'turn_context' && !cwd && p.cwd) cwd = p.cwd;
    if (o.type !== 'response_item') continue;
    const at = o.timestamp || null;
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const text = codexText(p.content);
      if (!text.trim() || (p.role === 'user' && (CODEX_INJECTED.test(text) || ONLY_TAG_BLOCKS.test(text)))) continue;
      onMessage({ role: p.role, text, at });
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
      let input = p.arguments || p.input || p.action || {};
      if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
      onMessage({ role: 'tool', text: toolNote(p.name || 'shell', input), at });
    }
  }
  return cwd;
}

// ── public ─────────────────────────────────────────────────────────────────

function readTranscript(type, file, includeMessages) {
  const messages = includeMessages ? [] : undefined;
  let first;
  let userTurns = 0;
  let messageCount = 0;
  const parse = type === 'claude' ? parseClaude : parseCodex;
  const cwd = parse(readLines(file), (message) => {
    messages?.push(message);
    if (message.role === 'tool') return;
    messageCount++;
    if (message.role === 'user') {
      first ??= message.text;
      userTurns++;
    }
  });
  return { cwd, first, userTurns, messageCount, messages };
}

function idFromFile(type, file) {
  const base = path.basename(file, '.jsonl');
  if (type === 'claude') return base;
  const m = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return m ? m[1] : base;
}

// Sessions an OpenAgents agent ran (a workspace thread), not the person's
// own: they carry the workspace briefing or run in the launcher's data directory.
const OPENAGENTS_RUN = /connected to an OpenAgents workspace|^You previously worked in this channel|^You are agent '[^']+'|^OWNER-REVIEWED SHARED INSTRUCTIONS/;

function ranByOpenAgents(firstPrompt, cwd, env) {
  if (OPENAGENTS_RUN.test(firstPrompt || '')) return true;
  return !!cwd && openAgentsHomes(env).some((home) => {
    const relative = path.relative(home, cwd);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
}

// A Codex rollout can have a different UUID in its filename than in its header.
function codexSessionId(file) {
  for (const row of readLines(file)) {
    if (row?.type === 'session_meta') {
      const id = row.payload?.id || row.payload?.session_id;
      if (id) return id;
    }
  }
  return idFromFile('codex', file);
}

// Resolve each ID to its newest eligible file. Listing keeps only the summary.
function* fileSessions(type, { env, skip }, requestedId) {
  const files = sessionFiles(type, env, requestedId)
    .filter((file) => !skip.has(idFromFile(type, file)))
    .map((file) => { try { return { file, mtime: fs.statSync(file).mtimeMs }; } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
  const seen = new Set();
  let unlisted;
  for (const { file, mtime } of files) {
    let id;
    let transcript;
    try {
      id = type === 'codex' ? codexSessionId(file) : idFromFile(type, file);
      if ((requestedId && requestedId !== id) || seen.has(id) || skip.has(id)) continue;
      transcript = readTranscript(type, file, !!requestedId);
    } catch (err) {
      if (err.syscall === 'read' && (!requestedId || requestedId !== id)) continue;
      throw err;
    }
    const { first, cwd, userTurns } = transcript;
    if (ranByOpenAgents(first, cwd, env)) continue;
    const session = { id, file, mtime, ...transcript };
    // A newly opened rollout or a "hi" readiness check can share an older
    // personal rollout's ID. Keep looking before reserving a picker row.
    if (!first || (userTurns === 1 && first.trim().toLowerCase() === 'hi')) {
      if (requestedId) unlisted ??= session;
      continue;
    }
    seen.add(id);
    yield session;
    if (requestedId) return;
  }
  // A direct read of a now-empty file still lets the importer explain why.
  if (unlisted) yield unlisted;
}

function listFileSessions(type, options) {
  const out = [];
  for (const { id, first, cwd, mtime, messageCount } of fileSessions(type, options)) {
    out.push({
      id, type, title: oneLine(maskSecrets(first)), cwd,
      updatedAt: new Date(mtime).toISOString(), messageCount,
    });
    if (out.length === options.limit) break;
  }
  return out;
}

function readFileSession(type, id, options) {
  if (!/^[0-9a-zA-Z-]{8,64}$/.test(String(id || ''))) return null;
  for (const { file, cwd, messages } of fileSessions(type, options, id)) {
    return { id, cwd, file, messages };
  }
  return null;
}

// ── OpenCode ───────────────────────────────────────────────────────────────

const OPENCODE_TIMEOUT = 'Reading OpenCode sessions timed out. Try again after other OpenCode activity has finished.';
const OPENCODE_MIGRATED = 'This OpenCode session database uses a newer format. Session import currently reads the OpenCode 1.x format.';

function remainingTime(deadline, cap) {
  const remaining = Math.min(cap, deadline - Date.now());
  if (remaining <= 0) throw new Error(OPENCODE_TIMEOUT);
  return remaining;
}

function checkOpenCodeExit(result) {
  if (result.error?.code === 'ETIMEDOUT') throw new Error(OPENCODE_TIMEOUT);
  if (result.signal) throw new Error('Reading OpenCode sessions was interrupted.');
}

function runOpencode(args, env, deadline = Infinity) {
  const { findOpencodeBinary, SHARED_DB_MIGRATED_RE } = require('./adapters/opencode');
  let bin = findOpencodeBinary();
  if (!bin) return null; // not installed: nothing to import
  if (process.platform === 'win32' && /\.cmd$/i.test(bin)) {
    const { cmdShimTargets } = require('./postinstall-stub');
    bin = cmdShimTargets(bin).find((file) => path.basename(file).toLowerCase() === 'opencode.exe' && fs.existsSync(file)) || bin;
  }
  const cmdShim = process.platform === 'win32' && /\.cmd$/i.test(bin);
  // A custom batch wrapper may expand a percent expression or reparse a
  // literal quote. Use the read-only database fallback for such arguments.
  if (cmdShim && args.some((arg) => /["%\r\n!]/.test(arg))) return '';
  const command = cmdShim ? (process.env.ComSpec || 'cmd.exe') : bin;
  const childEnv = { ...process.env, ...env };
  let commandArgs = args;
  if (cmdShim) {
    childEnv.OA_SESSION_IMPORT_CLI = bin;
    const quotedArgs = args.map((arg) => `"${arg}"`).join(' ');
    commandArgs = ['/d', '/v:off', '/s', '/c', `""%OA_SESSION_IMPORT_CLI%" ${quotedArgs}"`];
  }
  const cap = args[0] === 'export' ? 30000 : args[1] === 'path' ? 8000 : 20000;
  const r = childProcess.spawnSync(command, commandArgs, {
    env: childEnv, encoding: 'utf-8', timeout: remainingTime(deadline, cap), killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024, windowsHide: true, windowsVerbatimArguments: cmdShim,
  });
  checkOpenCodeExit(r);
  if (r.status !== 0 && (SHARED_DB_MIGRATED_RE.test(r.stderr) || SHARED_DB_MIGRATED_RE.test(r.stdout))) {
    throw new Error('OpenCode could not find the 1.x session table. This can happen after OpenCode 2.x or the desktop app migrates the database.');
  }
  if (r.status !== 0 || !r.stdout) return '';
  return r.stdout;
}

function jsonFrom(text) {
  if (!text) return null;
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  try { return JSON.parse(text.slice(start)); } catch { return null; }
}

const msIso = (v) => (Number(v) > 0 ? new Date(Number(v) > 1e12 ? Number(v) : Number(v) * 1000).toISOString() : null);

function opencodePageSql(pageSize, cursor) {
  // SQLite's default trim only removes ASCII spaces. Match JS String.trim()
  // for both the first real prompt and the number of importable text parts.
  const spaces = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';
  const text = `trim(json_extract(p.data, '$.text'), ${spaces})`;
  const textParts = `FROM message m JOIN part p ON p.message_id = m.id
    WHERE m.session_id = s.id AND json_extract(p.data, '$.type') = 'text'
      AND COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0 AND json_type(p.data, '$.text') = 'text'
      AND ${text} <> ''`;
  // Hex keeps an ID in a single SQLite literal, also through a Windows .cmd shim.
  const after = cursor ? `AND (time_updated < ${cursor.updated} OR
    (time_updated = ${cursor.updated} AND id > CAST(X'${Buffer.from(cursor.id).toString('hex')}' AS TEXT)))` : '';
  return `SELECT s.id, s.directory, s.time_updated AS updated,
      (SELECT COUNT(*) ${textParts} AND json_extract(m.data, '$.role') IN ('user', 'assistant')) AS message_count,
      (SELECT substr(${text}, 1, 2048)
        ${textParts} AND json_extract(m.data, '$.role') = 'user'
        ORDER BY m.time_created, m.id, p.time_created, p.id LIMIT 1) AS first_prompt
    FROM (SELECT id, directory, time_updated FROM session WHERE parent_id IS NULL ${after}
      ORDER BY time_updated DESC, id LIMIT ${pageSize}) s
    ORDER BY s.time_updated DESC, s.id`.replace(/\s+/g, ' ');
}

function opencodeDatabase(env, run, deadline) {
  return path.isAbsolute(env.OPENCODE_DB || '') ? env.OPENCODE_DB : (run(['db', 'path'], env, deadline) || '').trim();
}

function opencodeRows(database, sql, deadline) {
  if (path.isAbsolute(database)) {
    const rows = querySqlite(database, sql, deadline);
    if (rows) return rows;
    const migrated = "SELECT name FROM sqlite_master WHERE type='table' AND name='session_v2' AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='session')";
    if (querySqlite(database, migrated, deadline)?.length) throw new Error(OPENCODE_MIGRATED);
  }
  throw new Error('Could not read the OpenCode session database. Check the database path and read access.');
}

function listOpencode({ env, limit, run, skip }) {
  const deadline = Date.now() + 35000; // leave room for the device command's 40s deadline
  let pageSize = Math.max(200, limit);
  const sessions = [];
  let cursor, database;
  do {
    const sql = opencodePageSql(pageSize, cursor);
    let rows;
    if (!database) {
      const output = run(['db', '--format', 'json', sql], env, deadline);
      if (output === null && !path.isAbsolute(env.OPENCODE_DB || '')) return [];
      rows = jsonFrom(output);
    }
    if (!Array.isArray(rows)) {
      database ||= opencodeDatabase(env, run, deadline);
      rows = opencodeRows(database, sql, deadline);
    }
    for (const row of rows) {
      if (!row.id || skip.has(row.id) || !row.first_prompt?.trim() || ranByOpenAgents(row.first_prompt, row.directory, env)) continue;
      sessions.push({
        id: row.id, type: 'opencode', title: oneLine(maskSecrets(row.first_prompt)), cwd: row.directory || null,
        updatedAt: msIso(row.updated), messageCount: row.message_count,
      });
      skip.add(row.id);
      if (sessions.length === limit) return sessions;
    }
    if (rows.length < pageSize) break;
    const last = rows[rows.length - 1];
    if (!Number.isSafeInteger(last.updated) || typeof last.id !== 'string') throw new Error('Invalid OpenCode session cursor');
    cursor = last;
    // A long run of exclusions should not start a new CLI for every 200 rows.
    pageSize = Math.min(1000, pageSize * 2);
    remainingTime(deadline, Infinity);
  } while (true);
  return sessions;
}

function readOpencode(id, { env, run }) {
  // Never something the CLI would take for an option.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,79}$/.test(String(id || ''))) return null;
  const deadline = Date.now() + 60000; // shared by export, path lookup and the targeted read
  let exported, exportError;
  try { exported = jsonFrom(run(['export', id], env, deadline)); } catch (e) { exportError = e; }
  const messages = [];
  function addPart(role, at, part) {
    if (!part || (role !== 'user' && role !== 'assistant')) return;
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim() && !part.synthetic) messages.push({ role, text: part.text, at });
    else if (part.type === 'tool' && part.tool) messages.push({ role: 'tool', text: toolNote(part.tool, part.state && part.state.input), at });
  }
  if (Array.isArray(exported?.messages)) {
    for (const msg of exported.messages) {
      const info = msg?.info;
      for (const part of msg?.parts || []) addPart(info?.role, msIso(info?.time?.created), part);
    }
    return { id: exported.info?.id || id, cwd: exported.info?.directory || null, messages };
  }

  // LEFT JOIN keeps an existing empty session distinct from a missing ID.
  // Read one session in a single SQLite snapshot, in the same order as the picker.
  const sql = `SELECT s.directory, json_extract(m.data, '$.role') AS role,
      COALESCE(json_extract(m.data, '$.time.created'), m.time_created) AS created,
      json_remove(p.data, '$.state.output', '$.state.attachments', '$.state.metadata', '$.metadata') AS part
    FROM session s
    LEFT JOIN message m ON m.session_id = s.id AND json_extract(m.data, '$.role') IN ('user','assistant')
    LEFT JOIN part p ON p.message_id = m.id AND json_extract(p.data, '$.type') IN ('text','tool')
    WHERE s.id = '${id}' AND s.parent_id IS NULL ORDER BY m.time_created, m.id, p.time_created, p.id`.replace(/\s+/g, ' ');
  let rows;
  if (!exportError && !path.isAbsolute(env.OPENCODE_DB || '')) {
    rows = jsonFrom(run(['db', '--format', 'json', sql], env, deadline));
  }
  if (!Array.isArray(rows)) {
    const database = opencodeDatabase(env, run, deadline);
    if (!path.isAbsolute(database)) throw exportError || new Error('OpenCode could not export this session or locate its database. Check the database path and read access.');
    rows = opencodeRows(database, sql, deadline);
  }
  if (!rows.length) return null;
  for (const row of rows) {
    if (row.part) addPart(row.role, msIso(row.created), JSON.parse(row.part));
  }
  return { id, cwd: rows[0].directory || null, messages };
}

// ── Hermes ─────────────────────────────────────────────────────────────────

function hermesDbs(env) {
  const home = String(env.HERMES_HOME || '').trim() || path.join(os.homedir(), '.hermes');
  const dbs = [path.join(home, 'state.db')];
  try {
    for (const d of fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
      if (d.isDirectory()) dbs.push(path.join(home, 'profiles', d.name, 'state.db'));
    }
  } catch { /* no profiles */ }
  return dbs.filter((f) => fs.existsSync(f));
}

/** Rows of a read-only query: node's built-in SQLite (Node 22.5+), else the
 *  sqlite3 CLI, else nothing. `sql` takes no user text but a checked id. */
function querySqlite(file, sql, deadline) {
  let native;
  try {
    native = require('./sqlite-readonly');
  } catch { /* older Node versions use the sqlite3 executable */ }
  if (native && deadline === undefined) {
    try { return native(file, sql); } catch { return null; }
  }
  // A worker-thread timeout cannot interrupt a synchronous SQLite call in C.
  const r = childProcess.spawnSync(native ? process.execPath : 'sqlite3',
    native ? [require.resolve('./sqlite-readonly'), file] : ['-readonly', '-json', file, sql], {
      encoding: 'utf-8', input: native ? sql : undefined, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: remainingTime(deadline ?? Infinity, 20000), killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    });
  if (deadline !== undefined) checkOpenCodeExit(r);
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout || '[]'); } catch { return null; }
}

// The workspace's own Hermes runs are started with `--source tool`
// (adapters/hermes.js); the person's own sessions come from the CLI or apps.
const HERMES_LIST_SQL = `
  SELECT s.id, s.title, s.cwd, s.source, s.message_count AS count,
    COALESCE((SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id), s.started_at) AS updated,
    (SELECT m.content FROM messages m WHERE m.session_id = s.id AND m.role = 'user' ORDER BY m.id LIMIT 1) AS first
  FROM sessions s
  WHERE s.source <> 'tool'
  ORDER BY updated DESC
  LIMIT 1000`;

function listHermes({ env, limit }) {
  const rows = [];
  for (const db of hermesDbs(env)) rows.push(...(querySqlite(db, HERMES_LIST_SQL) || []));
  return rows
    .filter((r) => r && r.id && (r.first || r.title) && !ranByOpenAgents(r.first, r.cwd, env))
    .sort((a, b) => Number(b.updated) - Number(a.updated))
    .slice(0, limit)
    .map((r) => ({
      id: r.id, type: 'hermes', title: oneLine(maskSecrets(r.title || r.first)), cwd: r.cwd || null,
      updatedAt: msIso(r.updated), messageCount: r.count == null ? null : Number(r.count),
    }));
}

function readHermes(id, { env }) {
  if (!/^[A-Za-z0-9_.:-]{4,120}$/.test(String(id || ''))) return null;
  const q = String(id).replace(/'/g, "''");
  for (const db of hermesDbs(env)) {
    const head = querySqlite(db, `SELECT id, title, cwd FROM sessions WHERE id = '${q}' AND source <> 'tool'`);
    if (!head?.length) continue;
    const rows = querySqlite(db, `SELECT role, content, tool_calls, tool_name, timestamp FROM messages
      WHERE session_id = '${q}' AND COALESCE(active, 1) = 1 ORDER BY id`);
    const messages = [];
    for (const r of rows || []) {
      const at = msIso(r.timestamp);
      if ((r.role === 'user' || r.role === 'assistant') && r.content && String(r.content).trim()) {
        messages.push({ role: r.role, text: String(r.content), at });
      }
      if (r.role === 'assistant' && r.tool_calls) {
        let calls = [];
        try { calls = JSON.parse(r.tool_calls); } catch { /* not JSON */ }
        for (const c of Array.isArray(calls) ? calls : []) {
          const fn = (c && c.function) || c || {};
          let args = fn.arguments || {};
          if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { command: args }; } }
          messages.push({ role: 'tool', text: toolNote(fn.name || 'tool', args), at });
        }
      }
      // role 'tool' is a tool's output and 'system' the prompt: never imported.
    }
    return { id: head[0].id, cwd: head[0].cwd || null, title: head[0].title || null, messages };
  }
  return null;
}

// ── public ─────────────────────────────────────────────────────────────────

const READERS = {
  claude: { list: (o) => listFileSessions('claude', o), read: (id, o) => readFileSession('claude', id, o) },
  codex: { list: (o) => listFileSessions('codex', o), read: (id, o) => readFileSession('codex', id, o) },
  opencode: { list: listOpencode, read: readOpencode },
  hermes: { list: listHermes, read: readHermes },
};

function reader(type) {
  if (!TYPES.includes(type)) throw new Error(`Importing ${type} sessions is not supported`);
  return READERS[type];
}

/** Newest first: [{id, type, title, cwd, updatedAt, messageCount}] (count null
 *  when the tool can't say cheaply). Sessions an OpenAgents agent ran are left
 *  out: they are already threads. `run` replaces the opencode CLI in tests. */
function listLocalSessions(type, { env = process.env, limit = DEFAULT_LIMIT, run = runOpencode, excludeIds = [] } = {}) {
  const max = Math.max(1, Math.min(Math.trunc(limit), 1000));
  const sessions = reader(type);
  // A project can contain both workspace runs and personal CLI sessions.
  const skip = workspaceSessionIds(type, env);
  for (const id of excludeIds) skip.add(id);
  if (type !== 'hermes') return sessions.list({ env, limit: max, run, skip });
  return sessions.list({ env, limit: Math.min(max * 10, 5000), run, skip })
    .filter((s) => !skip.has(s.id))
    .slice(0, max);
}

/**
 * OpenCode 2.x sessions the OpenCode reader above can't list, by count.
 *
 * The reader reads OpenCode 1.x's `session` table. OpenCode 2.x (the desktop
 * app, `@opencode/cli`) keeps its sessions in `session_v2` in the same
 * database — next to the 1.x table, which it leaves in place — so a chat
 * started in 2.x was simply missing from the picker, with nothing to say why
 * (an install with only the desktop app read as "no OpenCode sessions").
 * This counts them so the picker can say so. Ids a workspace agent ran are
 * left out: they are threads already. Read-only; the database is 2.x's own,
 * <XDG_DATA_HOME or ~/.local/share>/opencode/opencode.db, or OPENCODE_DB.
 */
function opencodeV2OnlyCount(env, skip) {
  const dataHome = String(env.XDG_DATA_HOME || '').trim() || path.join(os.homedir(), '.local', 'share');
  const files = [...new Set([env.OPENCODE_DB, path.join(dataHome, 'opencode', 'opencode.db')]
    .filter((f) => f && path.isAbsolute(f) && fs.existsSync(f)))];
  const ids = new Set();
  for (const file of files) {
    const tables = querySqlite(file, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session', 'session_v2')");
    const names = new Set((tables || []).map((t) => t.name));
    if (!names.has('session_v2')) continue;
    const sql = `SELECT id FROM session_v2 WHERE parent_id IS NULL${names.has('session') ? ' AND id NOT IN (SELECT id FROM session)' : ''}`;
    for (const row of querySqlite(file, sql) || []) {
      if (row && row.id && !skip.has(row.id)) ids.add(row.id);
    }
  }
  return ids.size;
}

/**
 * What the picker should say beside the list: `{ opencodeV2Sessions: n }`
 * when there are OpenCode 2.x sessions import can't read yet, else `{}`.
 * Never throws: a note that can't be worked out is left out.
 */
function localSessionNotices(type, { env = process.env } = {}) {
  if (type !== 'opencode') return {};
  try {
    const n = opencodeV2OnlyCount(env, workspaceSessionIds('opencode', env));
    return n > 0 ? { opencodeV2Sessions: n } : {};
  } catch {
    return {};
  }
}

/** One session as a conversation, or null if it isn't there:
 *  {id, type, title, cwd, file, truncated, total, messages: [{role: user|assistant|tool, text, at}]}
 *  `file` is set for file-based tools (claude, codex). */
function readLocalSession(type, id, { env = process.env, maxMessages = 400, run = runOpencode } = {}) {
  const source = reader(type);
  const skip = workspaceSessionIds(type, env);
  if (skip.has(id)) return null;
  const s = source.read(id, { env, run, skip });
  if (!s) return null;
  const first = s.messages.find((m) => m.role === 'user');
  if (ranByOpenAgents(first?.text, s.cwd, env)) return null;
  if (type === 'opencode' && !first) throw new Error('This OpenCode session has no user messages to import');
  // A long session keeps its most recent part; the caller can attach the rest.
  const messages = s.messages.slice(-maxMessages).map((m) => ({ ...m, text: clip(maskSecrets(m.text)) }));
  return {
    id: s.id || id,
    type,
    title: oneLine(maskSecrets(s.title || (first && first.text) || id)),
    cwd: s.cwd || null,
    file: s.file || null,
    truncated: s.messages.length > messages.length,
    total: s.messages.length,
    messages,
  };
}

module.exports = { TYPES, listLocalSessions, localSessionNotices, readLocalSession, maskSecrets, claudeHome, codexHome };
