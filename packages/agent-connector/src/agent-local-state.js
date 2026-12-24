'use strict';

/**
 * What a local agent leaves on disk under its NAME, and forgetting it when the
 * agent is removed.
 *
 * Adapters keep their per-thread session map in
 * `~/.openagents/sessions/<workspace>_<name>[_<type>].json` (Claude without the
 * type, Codex also a `.usage.json` next to it) and the poll cursor in
 * `~/.openagents/cursors/<workspace>__<name>.json`. Nothing in those names is
 * specific to one agent instance, so an agent removed and later added again
 * under the same name picked all of it up: its threads resumed the deleted
 * agent's CLI sessions (a Codex signed in to another account then failed to
 * read them on every message) and its first poll resumed the old cursor.
 *
 * Removing the agent removes those files too. A file that an agent still
 * configured writes itself is left alone: removing `foo` while a Claude agent
 * `foo_bar` exists keeps `<ws>_foo_bar.json`, which is foo_bar's map and not
 * foo's "bar" one. Which files a kept agent writes follows from its type, so a
 * Codex `foo_bar` (writing `<ws>_foo_bar_codex.json`) does not shield foo's
 * leftovers.
 *
 * The files it was sent (`~/.openagents/attachments/<workspace>/<name>/`, see
 * adapters/attachment-files.js) go the same way.
 *
 * Windows and macOS file systems ignore case, and so do the adapters' reads
 * there: names are compared the same way.
 *
 * Only what the adapters write is deleted: plain session and cursor files, and
 * the folders Aider and mini-swe-agent keep, and the attachments folder. Anything else under a matching
 * name (a folder where a file belongs, a link) is left alone and reported. A
 * file another program holds open for a moment is retried for a short while;
 * what still cannot be deleted, and folders that cannot be read, are reported
 * too, so the caller never claims a clean removal it did not make.
 *
 * The connector's daemon runs it again once it has stopped the removed agent,
 * since a run still in flight at removal can write its session map or cursor
 * back (daemon.js, _reloadUnsafe).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { localFileName } = require('./adapters/utils');

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Workspace ids are UUIDs; the cursor file sanitises both parts (base.js).
const WORKSPACE = '[0-9A-Za-z-]+';
const safeCursorPart = (v) => String(v || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
// Adapters whose session map carries no type suffix.
const UNSUFFIXED_TYPES = new Set(['claude']);
// Adapters that keep a folder per agent instead of one file; the folder under
// sessions/ is named after the adapter type.
const SESSION_DIRS = ['aider', 'mini-swe-agent'];
// Errors a file held open elsewhere gives for a moment (Windows: EBUSY for a
// sharing violation, EPERM/EACCES while a scanner or indexer has it).
const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
// How long one call waits in all for such files to come free.
const RETRY_FOR_MS = 1500;

function caseInsensitive(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin';
}

function matcher(source, ci) {
  return new RegExp(`^${source}$`, ci ? 'i' : '');
}

/** Every session file a `name` could leave, of whatever type it once was. */
function sessionFileRe(name, ci) {
  return matcher(`${WORKSPACE}_${escapeRe(name)}(?:_[0-9A-Za-z-]+)?(?:\\.usage)?\\.json`, ci);
}

/** Only the session files an agent of this type writes. */
function ownSessionFileRe(name, type, ci) {
  const suffix = UNSUFFIXED_TYPES.has(type) ? '' : `_${escapeRe(type)}`;
  return matcher(`${WORKSPACE}_${escapeRe(name)}${suffix}(?:\\.usage)?\\.json`, ci);
}

function sessionDirRe(name, ci) {
  return matcher(`${WORKSPACE}_${escapeRe(name)}`, ci);
}

function cursorFileRe(name, ci) {
  return matcher(`${WORKSPACE}__${escapeRe(safeCursorPart(name))}\\.json`, ci);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Delete what `name` left in the sessions, cursors and attachments folders, in every
 * workspace. `root` is the connector's config folder, `~/.openagents` unless a
 * caller chose another; adapters write under `~/.openagents`, so a connector
 * run with another config folder leaves the real files alone. `keep` lists the
 * agents still configured, as `{ name, type }` (a bare name keeps every file
 * that name could have written).
 *
 * Never throws. Returns:
 *   removed     paths deleted
 *   failed      `{ path, code }` it could not delete (held open by another
 *               program, no permission), after retrying for up to `retryForMs`
 *   leftAlone   paths named like the agent's files that are not what an
 *               adapter writes (a folder where a file belongs, a link)
 *   unreadable  `{ path, code }` folders it could not list, so files there
 *               may be left behind
 */
function forgetAgentLocalState(name, {
  keep = [],
  root = path.join(os.homedir(), '.openagents'),
  platform = process.platform,
  retryForMs = RETRY_FOR_MS,
} = {}) {
  const result = { removed: [], failed: [], leftAlone: [], unreadable: [] };
  if (!name) return result;
  const ci = caseInsensitive(platform);
  // Exact: where case is ignored, a kept `writer` shares its files with a
  // removed `Writer`, and must keep them.
  const others = keep
    .map((agent) => (typeof agent === 'string' ? { name: agent } : agent || {}))
    .filter((agent) => agent.name && agent.name !== name);

  const list = (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch (err) {
      const code = (err && err.code) || 'ERROR';
      // Nothing there to forget. Any other error means we could not look.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') result.unreadable.push({ path: dir, code });
      return [];
    }
  };

  // One budget for the whole call: the first busy file starts the clock.
  let retryUntil = null;
  const attempt = (fn) => {
    let delay = 25;
    for (;;) {
      try {
        fn();
        return null;
      } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        if (!err || !RETRY_CODES.has(err.code)) return err || new Error('failed');
        if (retryUntil === null) retryUntil = Date.now() + retryForMs;
        const left = retryUntil - Date.now();
        if (left <= 0) return err;
        sleep(Math.min(delay, left));
        delay = Math.min(delay * 2, 200);
      }
    }
  };
  // `folder`: the entry must be a real folder (Aider, mini-swe-agent), deleted
  // with its contents; otherwise a plain file, deleted on its own.
  const remove = (target, { folder = false } = {}) => {
    let stat;
    const statErr = attempt(() => { stat = fs.lstatSync(target); });
    if (!stat) {
      if (statErr) result.failed.push({ path: target, code: statErr.code || 'ERROR' });
      return; // gone already
    }
    if (folder ? !stat.isDirectory() : !stat.isFile()) {
      result.leftAlone.push(target);
      return;
    }
    const err = attempt(folder
      ? () => fs.rmSync(target, { recursive: true, force: true })
      : () => fs.unlinkSync(target));
    if (err) result.failed.push({ path: target, code: err.code || 'ERROR' });
    else result.removed.push(target);
  };
  const keptSessionFile = (file) => others.some((agent) => (agent.type
    ? ownSessionFileRe(agent.name, agent.type, ci)
    : sessionFileRe(agent.name, ci)).test(file));
  // A folder under sessions/<type>/ is only that adapter's: a kept agent of
  // another type does not use it, whatever its name.
  const keptSessionDir = (sub, entry) => others.some((agent) => (!agent.type || agent.type === sub)
    && sessionDirRe(agent.name, ci).test(entry));
  const keptCursor = (file) => others.some((agent) => cursorFileRe(agent.name, ci).test(file));

  const sessions = path.join(root, 'sessions');
  const mine = sessionFileRe(name, ci);
  for (const file of list(sessions)) {
    if (mine.test(file) && !keptSessionFile(file)) remove(path.join(sessions, file));
  }
  const myDir = sessionDirRe(name, ci);
  for (const sub of SESSION_DIRS) {
    const dir = path.join(sessions, sub);
    for (const entry of list(dir)) {
      if (myDir.test(entry) && !keptSessionDir(sub, entry)) remove(path.join(dir, entry), { folder: true });
    }
  }
  const cursors = path.join(root, 'cursors');
  const myCursor = cursorFileRe(name, ci);
  for (const file of list(cursors)) {
    if (myCursor.test(file) && !keptCursor(file)) remove(path.join(cursors, file));
  }
  const attachments = path.join(root, 'attachments');
  const folderOf = (agentName) => {
    const folder = localFileName(agentName);
    return ci ? folder.toLowerCase() : folder;
  };
  if (!others.some((agent) => folderOf(agent.name) === folderOf(name))) {
    for (const workspace of list(attachments)) {
      for (const entry of list(path.join(attachments, workspace))) {
        if ((ci ? entry.toLowerCase() : entry) === folderOf(name)) {
          remove(path.join(attachments, workspace, entry), { folder: true });
        }
      }
    }
  }
  return result;
}

module.exports = { forgetAgentLocalState };
