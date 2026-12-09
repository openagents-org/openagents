'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  signInVerdict, proofIsCurrent, withSignInProof, needsSignInProof, DEAD_RECHECK_MS, UNKNOWN_RECHECK_MS,
} = require('../src/sign-in-proof');

const signedIn = { type: 'claude', installed: true, signedIn: true, ready: true, auth: { mode: 'subscription', keyMasked: null } };

describe('sign-in proof', () => {
  it('reads a probe: ok works, an auth failure is dead, anything else proves nothing', () => {
    assert.equal(signInVerdict({ ok: true, code: 'ok' }), 'valid');
    for (const code of ['session_expired', 'not_logged_in', 'invalid_api_key']) assert.equal(signInVerdict({ ok: false, code }), 'invalid');
    for (const code of ['rate_limited', 'out_of_credit', 'network', 'timeout', 'cli_error']) assert.equal(signInVerdict({ ok: false, code }), 'unknown');
    assert.equal(signInVerdict(null), 'unknown');
  });

  it('keeps a verdict for the same credentials file; rechecks dead and inconclusive ones later', () => {
    const now = 1_000_000_000;
    assert.equal(proofIsCurrent({ fingerprint: 'a', verdict: 'valid', at: 0 }, 'a', now), true);
    assert.equal(proofIsCurrent({ fingerprint: 'a', verdict: 'valid', at: now }, 'b', now), false);
    assert.equal(proofIsCurrent({ fingerprint: 'a', verdict: 'invalid', at: now - DEAD_RECHECK_MS + 1 }, 'a', now), true);
    assert.equal(proofIsCurrent({ fingerprint: 'a', verdict: 'invalid', at: now - DEAD_RECHECK_MS }, 'a', now), false);
    assert.equal(proofIsCurrent({ fingerprint: 'a', verdict: 'unknown', at: now - UNKNOWN_RECHECK_MS }, 'a', now), false);
  });

  it('turns a dead sign-in into "not signed in", and marks one being checked', () => {
    const dead = withSignInProof(signedIn, { fingerprint: 'f', verdict: 'invalid' }, 'f', false);
    assert.equal(dead.signedIn, false);
    assert.equal(dead.ready, false);
    assert.deepEqual(dead.auth, { mode: 'none', keyMasked: null });
    assert.equal(withSignInProof(signedIn, { fingerprint: 'old', verdict: 'invalid' }, 'f', false), signedIn);
    assert.equal(withSignInProof(signedIn, null, 'f', true).signInChecking, true);
    assert.equal(withSignInProof(signedIn, { fingerprint: 'f', verdict: 'valid' }, 'f', true).signInChecking, undefined);
    assert.equal(withSignInProof({ ...signedIn, type: 'gemini' }, { fingerprint: 'f', verdict: 'invalid' }, 'f', false).signedIn, true);
  });

  it('checks only a device sign-in, not a saved key or a missing CLI', () => {
    assert.equal(needsSignInProof(signedIn), true);
    assert.equal(needsSignInProof({ ...signedIn, auth: { mode: 'api_key' } }), false);
    assert.equal(needsSignInProof({ ...signedIn, installed: false }), false);
    assert.equal(needsSignInProof({ ...signedIn, signedIn: false }), false);
    assert.equal(needsSignInProof({ ...signedIn, type: 'opencode' }), false);
  });
});
