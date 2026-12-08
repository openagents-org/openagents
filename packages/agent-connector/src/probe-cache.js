/**
 * Answers to slow probes, kept on disk and shared by every OpenAgents process
 * on the device.
 *
 * A probe's in-memory cache dies with its process, and most of our processes
 * are short: the daemon re-detects the installed agent runtimes every two
 * minutes in a handful of `agn runtimes` children, and each child used to ask
 * the same questions again — start a login shell, run `npm config get prefix`,
 * run `--version` on every CLI. Around the clock that is hundreds of shell
 * launches an hour for answers that had not changed, and endpoint-security
 * tools read a background app spawning login shells on a timer as an attack
 * (CrowdStrike Falcon blocked it and alerted every two minutes).
 *
 * One small JSON file per answer under ~/.openagents/cache/probes, written
 * atomically. Best-effort throughout: an unreadable or unwritable cache only
 * means the probe runs again.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function cacheDir() {
  if (process.env.OPENAGENTS_PROBE_CACHE_DIR) return process.env.OPENAGENTS_PROBE_CACHE_DIR;
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  return path.join(home, '.openagents', 'cache', 'probes');
}

function fileFor(kind, key) {
  const digest = crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 16);
  return path.join(cacheDir(), `${kind}-${digest}.json`);
}

/**
 * The stored answer for (kind, key), or undefined when there is none, it is
 * older than maxAgeMs, or it was stored for a different `sig`.
 */
function readProbe(kind, key, { maxAgeMs, sig } = {}) {
  try {
    const entry = JSON.parse(fs.readFileSync(fileFor(kind, key), 'utf-8'));
    if (!entry || entry.key !== String(key)) return undefined;
    const age = Date.now() - entry.at;
    if (!(age >= 0) || (maxAgeMs && age > maxAgeMs)) return undefined;
    if (sig !== undefined && entry.sig !== sig) return undefined;
    return entry.value;
  } catch {
    return undefined;
  }
}

function writeProbe(kind, key, value, { sig } = {}) {
  try {
    const file = fileFor(kind, key);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ key: String(key), sig, at: Date.now(), value }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}

/** Forget every stored answer of a kind (all kinds when omitted). */
function clearProbes(kind) {
  try {
    for (const name of fs.readdirSync(cacheDir())) {
      if (kind && !name.startsWith(`${kind}-`)) continue;
      try { fs.unlinkSync(path.join(cacheDir(), name)); } catch {}
    }
  } catch {}
}

module.exports = { readProbe, writeProbe, clearProbes };
