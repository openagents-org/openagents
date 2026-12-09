'use strict';

/**
 * Whether a CLI's sign-in on this device actually works.
 *
 * Detection reads the credentials file: `~/.claude/.credentials.json` or
 * `~/.codex/auth.json` being there is "signed in", and `claude auth status` /
 * `codex login status` agree — even for a sign-in that expired long ago and
 * can no longer be renewed. A home directory that used Claude Code or Codex
 * once and lost the CLI keeps such a file, and the workspace then said
 * "Already signed in", created the agent, and the agent could not answer.
 *
 * The only reliable answer is a request. `agn probe <type> --sign-in` sends a
 * tiny prompt on the CLI's own sign-in; a dead one fails at authentication,
 * before any model runs, so checking costs nothing then. The verdict is kept
 * per credentials file (its mtime and size), so a new sign-in is checked
 * again and a working one is not checked twice.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Where each provable CLI keeps the sign-in it reads. */
const CREDENTIAL_FILES = {
  claude: (env) => path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), '.credentials.json'),
  codex: (env) => path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json'),
};
const PROVABLE_SIGN_INS = Object.keys(CREDENTIAL_FILES);

// Probe codes that mean "no working sign-in". Anything else that is not ok —
// a rate limit, a used-up plan, no network, a timeout — says nothing against
// the sign-in, and is left as detection reported it.
const DEAD_CODES = new Set(['not_logged_in', 'session_expired', 'invalid_api_key', 'not_ready', 'missing_api_key']);

/** A dead verdict is checked again after this long (a terminal sign-in may have fixed it). */
const DEAD_RECHECK_MS = 5 * 60 * 1000;
/** An inconclusive one (network, rate limit) after this long. */
const UNKNOWN_RECHECK_MS = 10 * 60 * 1000;
/** The probe's own clock is 60 s; a little more for the child process. */
const SIGN_IN_PROOF_TIMEOUT_MS = 90 * 1000;

function signInFingerprint(type, env = process.env) {
  const file = CREDENTIAL_FILES[type];
  if (!file) return null;
  try {
    const st = fs.statSync(file(env));
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    // macOS keeps Claude Code's sign-in in the keychain: no file to follow,
    // so a dead verdict there lapses only on its recheck timer or a sign-in.
    return 'none';
  }
}

/** 'valid' | 'invalid' | 'unknown' from an `agn probe --json` result. */
function signInVerdict(probe) {
  if (!probe || typeof probe !== 'object') return 'unknown';
  if (probe.ok === true) return 'valid';
  if (DEAD_CODES.has(probe.code)) return 'invalid';
  return 'unknown';
}

/** Whether a stored proof still answers for the sign-in on disk now. */
function proofIsCurrent(proof, fingerprint, now = Date.now()) {
  if (!proof || proof.fingerprint !== fingerprint) return false;
  if (proof.verdict === 'invalid') return now - proof.at < DEAD_RECHECK_MS;
  if (proof.verdict === 'unknown') return now - proof.at < UNKNOWN_RECHECK_MS;
  return true;
}

/**
 * What the workspace is told about one runtime. A sign-in proven dead reads
 * "not signed in" (the page then offers the sign-in, instead of "Already
 * signed in"); one still being checked says so, so the page waits.
 */
function withSignInProof(rt, proof, fingerprint, checking) {
  if (!rt || !CREDENTIAL_FILES[rt.type] || !rt.installed || rt.signedIn !== true) return rt;
  if (proof && proof.fingerprint === fingerprint && proof.verdict === 'invalid') {
    return {
      ...rt,
      signedIn: false,
      ready: false,
      typeReady: false,
      reason: 'session_expired',
      authStatus: 'expired',
      message: 'The sign-in on this device no longer works. Sign in again.',
      auth: { mode: 'none', keyMasked: null },
    };
  }
  if (checking && !(proof && proof.fingerprint === fingerprint && proof.verdict === 'valid')) {
    return { ...rt, signInChecking: true };
  }
  return rt;
}

/** Detection says signed in on the device's own login, not on a saved key. */
function needsSignInProof(rt) {
  return !!rt && !!CREDENTIAL_FILES[rt.type] && rt.installed === true && rt.signedIn === true
    && !(rt.auth && rt.auth.mode === 'api_key');
}

module.exports = {
  PROVABLE_SIGN_INS,
  DEAD_RECHECK_MS,
  UNKNOWN_RECHECK_MS,
  SIGN_IN_PROOF_TIMEOUT_MS,
  signInFingerprint,
  signInVerdict,
  proofIsCurrent,
  withSignInProof,
  needsSignInProof,
};
