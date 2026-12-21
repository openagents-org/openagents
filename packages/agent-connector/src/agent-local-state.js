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
 * Windows and macOS file systems ignore case, and so do the adapters' reads
 * there: names are compared the same way.
 *
 * The connector's daemon runs it again once it has stopped the removed agent,
 * since a run still in flight at removal can write its session map or cursor
 * back (daemon.js, _reloadUnsafe).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Workspace ids are UUIDs; the cursor file sanitises both parts (base.js).
const WORKSPACE = '[0-9A-Za-z-]+';
const safeCursorPart = (v) => String(v || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
// Adapters whose session map carries no type suffix.
const UNSUFFIXED_TYPES = new Set(['claude']);
// Adapters that keep a folder per agent instead of one file.
const SESSION_DIRS = ['aider', 'mini-swe-agent'];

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

function entries(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

/**
 * Delete what `name` left in the sessions and cursors folders, in every
 * workspace. `root` is the connector's config folder, `~/.openagents` unless a
 * caller chose another; adapters write under `~/.openagents`, so a connector
 * run with another config folder leaves the real files alone. `keep` lists the
 * agents still configured, as `{ name, type }` (a bare name keeps every file
 * that name could have written).
 *
 * Never throws. Returns `{ removed, failed }`: the paths deleted, and those
 * that could not be (held open by another program, no permission), after a
 * few retries.
 */
function forgetAgentLocalState(name, {
  keep = [],
  root = path.join(os.homedir(), '.openagents'),
  platform = process.platform,
} = {}) {
  const result = { removed: [], failed: [] };
  if (!name) return result;
  const ci = caseInsensitive(platform);
  // Exact: where case is ignored, a kept `writer` shares its files with a
  // removed `Writer`, and must keep them.
  const others = keep
    .map((agent) => (typeof agent === 'string' ? { name: agent } : agent || {}))
    .filter((agent) => agent.name && agent.name !== name);

  const remove = (target) => {
    try {
      // `recursive` also enables the retries on EBUSY/EPERM (Windows: a file
      // another process holds open for a moment).
      fs.rmSync(target, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
      if (fs.existsSync(target)) throw new Error('still there');
      result.removed.push(target);
    } catch {
      result.failed.push(target);
    }
  };
  const keptSessionFile = (file) => others.some((agent) => (agent.type
    ? ownSessionFileRe(agent.name, agent.type, ci)
    : sessionFileRe(agent.name, ci)).test(file));
  const kept = (entry, reFor) => others.some((agent) => reFor(agent.name, ci).test(entry));

  const sessions = path.join(root, 'sessions');
  const mine = sessionFileRe(name, ci);
  for (const file of entries(sessions)) {
    if (mine.test(file) && !keptSessionFile(file)) remove(path.join(sessions, file));
  }
  const myDir = sessionDirRe(name, ci);
  for (const sub of SESSION_DIRS) {
    const dir = path.join(sessions, sub);
    for (const entry of entries(dir)) {
      if (myDir.test(entry) && !kept(entry, sessionDirRe)) remove(path.join(dir, entry));
    }
  }
  const cursors = path.join(root, 'cursors');
  const myCursor = cursorFileRe(name, ci);
  for (const file of entries(cursors)) {
    if (myCursor.test(file) && !kept(file, cursorFileRe)) remove(path.join(cursors, file));
  }
  return result;
}

module.exports = { forgetAgentLocalState };
