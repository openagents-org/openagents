'use strict';

/**
 * Finding an OpenCode 2.x CLI on this machine, for the OpenCode adapter (which
 * runs a 2.x CLI over ACP when there is one — adapters/opencode-acp.js) and for
 * `agn join` (which then need not ask for a key the 2.x CLI already has).
 *
 * Where a 2.x CLI can be:
 *   - the OpenCode desktop app's own `opencode-cli`, not on PATH
 *     (host-agent.js opencodeDesktopCli);
 *   - npm `@opencode/cli`, whose bins are `opencode` and `opencode2`;
 *   - its Homebrew formula and curl installer, as `opencode`.
 * `opencode` on PATH may just as well be the 1.x CLI (`opencode-ai`, what the
 * launcher installs), so every candidate's `--version` is read.
 *
 * OPENAGENTS_OPENCODE_RUNTIME in the agent's environment overrides the choice:
 * `v1` always runs the 1.x CLI, `v2` refuses to fall back to it, anything else
 * (or unset) runs 2.x when there is one.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { opencodeDesktopCli } = require('./host-agent');
const { whichBinary, getEnhancedEnv } = require('./paths');

const RUNTIME_ENV = 'OPENAGENTS_OPENCODE_RUNTIME';

/** 'v1' | 'v2' | 'auto', from the agent's environment. */
function opencodeRuntimePreference(env = process.env) {
  const raw = String((env && env[RUNTIME_ENV]) || '').trim().toLowerCase();
  if (raw === 'v1' || raw === '1') return 'v1';
  if (raw === 'v2' || raw === '2') return 'v2';
  return 'auto';
}

/** "opencode v2.4.4" → '2.4.4'; null when there is no version in it. */
function parseOpencodeVersion(text) {
  const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

function isV2Version(version) {
  const major = Number(String(version || '').split('.')[0]);
  return Number.isFinite(major) && major >= 2;
}

/** `--version` of a CLI, or null. */
function readOpencodeVersion(bin) {
  try {
    const out = execFileSync(bin, ['--version'], {
      encoding: 'utf-8', timeout: 15000, windowsHide: true, env: getEnhancedEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseOpencodeVersion(out);
  } catch (e) {
    return parseOpencodeVersion(e && (e.stdout || e.stderr));
  }
}

/**
 * The executable behind an npm shim on Windows. `npm install -g @opencode/cli`
 * puts `opencode.cmd` / `opencode2.cmd` in the prefix; Node can't execFile a
 * .cmd without a shell, and the package's own bin is a native exe
 * (`bin/opencode.exe`, its `bin` for both names). Anything else is returned
 * as it is — including a 1.x shim, whose version then reads as unknown.
 */
function nativeOpencodeBinary(bin, { platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform !== 'win32' || !/\.(cmd|bat|ps1)$/i.test(String(bin || ''))) return bin;
  const exe = path.join(path.dirname(bin), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  return exists(exe) ? exe : bin;
}

/** Every place a 2.x CLI may be, most specific first, without duplicates. */
function opencodeV2Candidates(env = process.env, { which = whichBinary, desktopCli = opencodeDesktopCli, native = nativeOpencodeBinary } = {}) {
  const found = [desktopCli(env), which('opencode2'), which('opencode-cli'), which('opencode')]
    .filter(Boolean)
    .map((bin) => native(bin));
  return [...new Set(found)];
}

/**
 * The first OpenCode 2.x CLI found, as `{ bin, version }`, or null.
 *
 * The desktop app's CLI comes first: it is the one holding the keys and
 * models the user set up in the app.
 */
function findOpencodeV2Cli(env = process.env, deps = {}) {
  const versionOf = deps.versionOf || readOpencodeVersion;
  for (const bin of opencodeV2Candidates(env, deps)) {
    const version = versionOf(bin);
    if (isV2Version(version)) return { bin, version };
  }
  return null;
}

module.exports = {
  RUNTIME_ENV,
  opencodeRuntimePreference,
  parseOpencodeVersion,
  isV2Version,
  readOpencodeVersion,
  nativeOpencodeBinary,
  opencodeV2Candidates,
  findOpencodeV2Cli,
};
