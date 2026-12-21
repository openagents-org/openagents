'use strict';

/**
 * What a local agent leaves on disk under its NAME, and forgetting it when the
 * agent is removed.
 *
 * Adapters keep their per-thread session map in
 * `~/.openagents/sessions/<workspace>_<name>[_<type>].json` (Codex also a
 * `.usage.json` next to it) and the poll cursor in
 * `~/.openagents/cursors/<workspace>__<name>.json`. Nothing in those names is
 * specific to one agent instance, so an agent removed and later added again
 * under the same name picked all of it up: its threads resumed the deleted
 * agent's CLI sessions (a Codex signed in to another account then failed to
 * read them on every message) and its first poll resumed the old cursor.
 *
 * Removing the agent removes those files too. A file whose name could also
 * belong to an agent that is still configured (removing `foo` while `foo_bar`
 * exists: `<ws>_foo_bar.json` is foo_bar's Claude map, not foo's "bar" one) is
 * left alone.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Workspace ids are UUIDs; the cursor file sanitises both parts (base.js).
const WORKSPACE = '[0-9A-Za-z-]+';
const safeCursorPart = (v) => String(v || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);

function sessionFileRe(name) {
  return new RegExp(`^${WORKSPACE}_${escapeRe(name)}(?:_[0-9A-Za-z-]+)?(?:\\.usage)?\\.json$`);
}

function sessionDirRe(name) {
  return new RegExp(`^${WORKSPACE}_${escapeRe(name)}$`);
}

function cursorFileRe(name) {
  return new RegExp(`^${WORKSPACE}__${escapeRe(safeCursorPart(name))}\\.json$`);
}

function entries(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

/**
 * Delete what `name` left in the sessions and cursors folders, in every
 * workspace. `root` is the connector's config folder, `~/.openagents` unless a
 * caller (a test) chose another; adapters write under `~/.openagents`, so a
 * connector run elsewhere leaves the real files alone. `keep` lists the agents
 * still configured. Never throws; returns the paths removed.
 */
function forgetAgentLocalState(name, { keep = [], root = path.join(os.homedir(), '.openagents') } = {}) {
  if (!name) return [];
  const others = keep.filter((other) => other && other !== name);
  const removed = [];
  const remove = (target, recursive = false) => {
    try {
      fs.rmSync(target, { force: true, recursive });
      removed.push(target);
    } catch {}
  };
  const owned = (file, re, reFor) => re.test(file) && !others.some((other) => reFor(other).test(file));

  const sessions = path.join(root, 'sessions');
  const mine = sessionFileRe(name);
  for (const file of entries(sessions)) {
    if (owned(file, mine, sessionFileRe)) remove(path.join(sessions, file));
  }
  // Adapters that keep a folder per agent instead of one file.
  for (const sub of ['aider', 'mini-swe-agent']) {
    const dir = path.join(sessions, sub);
    const re = sessionDirRe(name);
    for (const entry of entries(dir)) {
      if (owned(entry, re, sessionDirRe)) remove(path.join(dir, entry), true);
    }
  }
  const cursors = path.join(root, 'cursors');
  const cursor = cursorFileRe(name);
  for (const file of entries(cursors)) {
    if (owned(file, cursor, cursorFileRe)) remove(path.join(cursors, file));
  }
  return removed;
}

module.exports = { forgetAgentLocalState };
