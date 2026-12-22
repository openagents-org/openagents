'use strict';

/**
 * Settings an agent type renamed. A value saved under an old name — in
 * ~/.openagents/env/<type>.env, an agent's env in daemon.yaml, or sent by a
 * workspace whose registry still has the old field — reads as the new one,
 * and the next save writes it under the new name only.
 *
 * Grok Build (formerly Cursor; type `cursor`): GROK_BUILD_API_KEY and
 * GROK_BUILD_MODEL replaced CURSOR_API_KEY and CURSOR_MODEL. The grok CLI
 * itself still reads its account key from CURSOR_API_KEY, so the adapter hands
 * GROK_BUILD_API_KEY to the CLI under that name (adapters/cursor.js).
 */
const RENAMED_ENV = {
  cursor: {
    CURSOR_API_KEY: 'GROK_BUILD_API_KEY',
    CURSOR_MODEL: 'GROK_BUILD_MODEL',
  },
};

/**
 * `env` with every old name of `agentType`'s settings moved to its new name.
 * A value already under the new name wins; the old name is dropped either way.
 * Returns `env` itself when there is nothing to move.
 */
function renamedEnv(agentType, env) {
  const renames = RENAMED_ENV[agentType];
  if (!renames || !env || typeof env !== 'object') return env;
  let out = null;
  for (const [from, to] of Object.entries(renames)) {
    if (!Object.prototype.hasOwnProperty.call(env, from)) continue;
    out = out || { ...env };
    if (out[to] === undefined || out[to] === null || out[to] === '') out[to] = out[from];
    delete out[from];
  }
  return out || env;
}

/** The old names of `agentType`'s settings, e.g. to strip them as well as the new. */
function legacyEnvNames(agentType) {
  return Object.keys(RENAMED_ENV[agentType] || {});
}

module.exports = { RENAMED_ENV, renamedEnv, legacyEnvNames };
