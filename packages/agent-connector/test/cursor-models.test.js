'use strict';

/**
 * Testing a Grok Build (formerly Cursor) key and listing its models through
 * its CLI — grok, or the legacy cursor-agent (src/cursor-models.js). The key
 * belongs to Grok Build's service; sent to a model API it was always
 * "HTTP 401 … platform.openai.com".
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { listCursorModels, parseCursorModels } = require('../src/cursor-models');

const MODELS_OUTPUT = [
  '\u001b[1mAvailable models\u001b[0m',
  '',
  'auto - Auto (current, default)',
  'composer-2.5 - Composer 2.5  (current)',
  'sonnet-5-thinking - Claude Sonnet 5 Thinking',
  'gpt-5.6-sol-high - GPT-5.6 Sol (High)',
  'auto - Auto',
  '',
  'Tip: use --model <id> (or /model <id> in interactive mode) to switch.',
].join('\n');

/** A stand-in for probe.js runCommand that records how it was called. */
function fakeRun(result) {
  const calls = [];
  const run = async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { code: 0, stdout: '', stderr: '', ...result }; };
  return { run, calls };
}

describe('parseCursorModels', () => {
  it('reads `id - label` lines, drops the markers, headings, tips and repeats', () => {
    assert.deepEqual(parseCursorModels(MODELS_OUTPUT), [
      { id: 'auto', label: 'Auto' },
      { id: 'composer-2.5', label: 'Composer 2.5' },
      { id: 'sonnet-5-thinking', label: 'Claude Sonnet 5 Thinking' },
      { id: 'gpt-5.6-sol-high', label: 'GPT-5.6 Sol (High)' },
    ]);
  });

  it('reads only under the heading and stops at the tip', () => {
    const out = 'Update - a newer cursor-agent is available\nAvailable models\nauto - Auto\nTip: run x - y\nlater - Not a model';
    assert.deepEqual(parseCursorModels(out), [{ id: 'auto', label: 'Auto' }]);
  });

  it("reads grok's bulleted list, default starred (grok 2.0.21)", () => {
    const out = 'You are logged in with cursor.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n'
      + '  - default\n  * grok-4.7 (default)\n  - claude-opus-5-5\n  - gpt-6.2-sol\n  - grok-4.7\n';
    assert.deepEqual(parseCursorModels(out), [
      { id: 'default', label: 'default' },
      { id: 'grok-4.7', label: 'grok-4.7' },
      { id: 'claude-opus-5-5', label: 'claude-opus-5-5' },
      { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol' },
    ]);
  });

  it('finds nothing in output that lists no models', () => {
    assert.deepEqual(parseCursorModels('No models available for this account.'), []);
    assert.deepEqual(parseCursorModels(''), []);
  });
});

describe('listCursorModels', () => {
  it('runs --list-models with the key in CURSOR_API_KEY, never on the command line', async () => {
    const { run, calls } = fakeRun({ stdout: MODELS_OUTPUT });
    const res = await listCursorModels({
      binary: '/home/u/.local/bin/cursor-agent', apiKey: 'crsr_abc123', run,
      env: { PATH: '/usr/bin', CURSOR_AUTH_TOKEN: 'device-token' },
    });
    assert.equal(res.models.length, 4);
    assert.equal(res.error, undefined);
    assert.deepEqual(calls[0].args, ['--list-models']);
    assert.ok(!JSON.stringify(calls[0].args).includes('crsr_abc123'));
    assert.equal(calls[0].opts.env.CURSOR_API_KEY, 'crsr_abc123');
    // The key under test, not a token the device carries.
    assert.equal(calls[0].opts.env.CURSOR_AUTH_TOKEN, undefined);
  });

  it('says Grok Build rejected the key, and that other providers\' keys do not work', async () => {
    const { run } = fakeRun({ code: 1, stdout: '\u001b[33m⚠ Warning: The provided API key is invalid.\u001b[0m\nPlease check you have the right key, create a new one, or authenticate without it.' });
    const res = await listCursorModels({ binary: 'cursor-agent', apiKey: 'sk-openai-xyz', run });
    assert.deepEqual(res.models, []);
    assert.match(res.error, /Grok Build rejected this API key/);
    assert.match(res.error, /do not work with Grok Build/);
    assert.ok(!res.error.includes('platform.openai.com'));
  });

  it('with a key, a sign-in refusal is the key\'s too', async () => {
    const { run } = fakeRun({ code: 1, stderr: "Error: Authentication required. Run 'agent login', pass --api-key/--auth-token, or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN." });
    const res = await listCursorModels({ binary: 'cursor-agent', apiKey: 'crsr_expired', run });
    assert.match(res.error, /Grok Build rejected this API key/);
  });

  // grok exits 0 and lists a placeholder `default` both signed out and for a
  // key it refused (grok 2.0.21) — that is not a model list.
  const GROK_SIGNED_OUT = 'You are not authenticated.\n\nDefault model: default\n\nAvailable models:\n  * default (default)\n';

  it('grok: a refused key is not a one-model list', async () => {
    const { run } = fakeRun({ code: 0, stdout: GROK_SIGNED_OUT });
    const res = await listCursorModels({ binary: '/home/u/.grok/bin/grok', apiKey: 'key_bad', run });
    assert.deepEqual(res.models, []);
    assert.match(res.error, /Grok Build rejected this API key/);
  });

  it('grok: signed out, without a key, says so', async () => {
    const { run } = fakeRun({ code: 0, stdout: GROK_SIGNED_OUT });
    const res = await listCursorModels({ binary: '/home/u/.grok/bin/grok', run });
    assert.deepEqual(res.models, []);
    assert.match(res.error, /not signed in/);
    assert.match(res.error, /grok login/);
  });

  it('without a key, uses the CLI\'s sign-in and says when there is none', async () => {
    const { run, calls } = fakeRun({ code: 1, stderr: "Error: Authentication required. Run 'agent login', pass --api-key/--auth-token, or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN." });
    const res = await listCursorModels({ binary: 'cursor-agent', run, env: { CURSOR_AUTH_TOKEN: 'device-token' } });
    assert.equal(calls[0].opts.env.CURSOR_AUTH_TOKEN, 'device-token');
    assert.equal(calls[0].opts.env.CURSOR_API_KEY, undefined);
    assert.match(res.error, /not signed in/);
  });

  it('reports a missing CLI, a timeout and a spawn failure in words', async () => {
    assert.match((await listCursorModels({ binary: null, apiKey: 'k', run: fakeRun({}).run })).error, /not installed/);
    assert.match((await listCursorModels({ binary: 'cursor-agent', apiKey: 'k', run: fakeRun({ code: 1, timedOut: true }).run })).error, /did not answer in time/);
    assert.match((await listCursorModels({ binary: 'cursor-agent', apiKey: 'k', run: fakeRun({ code: 1, spawnError: 'spawn EACCES' }).run })).error, /Could not start/);
  });

  it('quotes a Windows shim path that runs through the shell', async () => {
    const { run, calls } = fakeRun({ stdout: 'auto - Auto' });
    await listCursorModels({ binary: 'C:\\Users\\A B\\.local\\bin\\cursor-agent.cmd', apiKey: 'k', run, shell: true });
    assert.equal(calls[0].cmd, '"C:\\Users\\A B\\.local\\bin\\cursor-agent.cmd"');
    assert.equal(calls[0].opts.shell, true);
  });
});
