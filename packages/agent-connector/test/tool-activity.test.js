'use strict';

/**
 * Tool-activity privacy (issue #1349) — what an agent's tool calls post to the
 * thread.
 *
 *   - default (no mode): shell tools post their name only, other tools keep
 *     the "name › preview" line
 *   - names-only: every tool posts just its name
 *   - hidden: nothing is posted
 *   - full: today's line for every tool
 *   - an invalid per-agent config value falls back to the default
 *
 * Run: node --test test/tool-activity.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const BaseAdapter = require('../src/adapters/base');

function makeAdapter(opts = {}) {
  const posted = [];
  const a = new BaseAdapter({
    workspaceId: 'w',
    channelName: 'general',
    token: 't',
    agentName: 'a',
    endpoint: 'http://127.0.0.1:0',
    ...opts,
  });
  a._log = () => {};
  a.sendStatus = async (_channel, text) => { posted.push(text); };
  return { a, posted };
}

describe('formatToolActivity with no mode (built-in default)', () => {
  it('holds back a shell tool\'s arguments, keeps the name', () => {
    const { a } = makeAdapter();
    assert.equal(a.formatToolActivity('Bash', 'npm test'), 'Bash');
    assert.equal(a.formatToolActivity('shell', 'rm -rf /tmp/x'), 'shell');
    assert.equal(a.formatToolActivity('run_shell_command', 'ls -la'), 'run_shell_command');
  });

  it('keeps the preview for tools that are not a shell', () => {
    const { a } = makeAdapter();
    assert.equal(a.formatToolActivity('Read', '/tmp/notes.md'), 'Read › /tmp/notes.md');
    assert.equal(a.formatToolActivity('WebSearch', 'openagents privacy'), 'WebSearch › openagents privacy');
  });

  it('treats a command-line preview as shell when the adapter says so', () => {
    const { a } = makeAdapter();
    assert.equal(a.formatToolActivity('custom_tool', 'npm publish', { shell: true }), 'custom_tool');
    assert.equal(a.formatToolActivity('Read', 'npm test', { shell: false }), 'Read › npm test');
  });

  it('posts just the name when there is no preview', () => {
    const { a } = makeAdapter();
    assert.equal(a.formatToolActivity('Read', ''), 'Read');
    assert.equal(a.formatToolActivity('Read', null), 'Read');
  });

  it('uses the adapter render only in full mode', () => {
    const { a } = makeAdapter();
    const render = (n, p) => `**${n}:** \`${p}\``;
    assert.equal(a.formatToolActivity('Editing', 'a.js', { render }), '**Editing:** `a.js`');
    assert.equal(a.formatToolActivity('Bash', 'npm test', { render }), 'Bash');
  });

  it('renderName replaces the bare name when the arguments are held back', () => {
    const { a } = makeAdapter();
    const renderName = (n) => `running ${n.toLowerCase()}`;
    // default: shell holds the preview back, so the friendly label posts
    assert.equal(a.formatToolActivity('run_shell', 'npm test', { renderName }), 'running run_shell');
    // full keeps the preview render
    const f = makeAdapter({ toolActivity: 'full' }).a;
    assert.equal(f.formatToolActivity('run_shell', 'npm test', { render: (n, p) => `${n}: ${p}`, renderName }), 'run_shell: npm test');
    // names-only uses it too
    const b = makeAdapter({ toolActivity: 'names-only' }).a;
    assert.equal(b.formatToolActivity('Read', '/tmp/x', { renderName }), 'running read');
  });
});

describe('formatToolActivity with a per-agent mode', () => {
  it('names-only posts the tool name for every tool', () => {
    const { a } = makeAdapter({ toolActivity: 'names-only' });
    assert.equal(a.formatToolActivity('Bash', 'npm test'), 'Bash');
    assert.equal(a.formatToolActivity('Read', '/tmp/notes.md'), 'Read');
  });

  it('hidden posts nothing', () => {
    const { a } = makeAdapter({ toolActivity: 'hidden' });
    assert.equal(a.formatToolActivity('Bash', 'npm test'), null);
    assert.equal(a.formatToolActivity('Read', '/tmp/notes.md'), null);
  });

  it('full keeps today\'s line for shell tools too', () => {
    const { a } = makeAdapter({ toolActivity: 'full' });
    assert.equal(a.formatToolActivity('Bash', 'npm test'), 'Bash › npm test');
    assert.equal(a.formatToolActivity('Read', '/tmp/notes.md'), 'Read › /tmp/notes.md');
  });

  it('an invalid mode from the config falls back to the default', () => {
    const { a } = makeAdapter({ toolActivity: 'sometimes' });
    assert.equal(a.formatToolActivity('Bash', 'npm test'), 'Bash');
    assert.equal(a.formatToolActivity('Read', '/tmp/notes.md'), 'Read › /tmp/notes.md');
  });
});

describe('sendToolActivity', () => {
  it('posts the formatted line through sendStatus', async () => {
    const { a, posted } = makeAdapter();
    await a.sendToolActivity('general', 'Read', '/tmp/notes.md');
    assert.deepEqual(posted, ['Read › /tmp/notes.md']);
  });

  it('posts nothing in hidden mode', async () => {
    const { a, posted } = makeAdapter({ toolActivity: 'hidden' });
    await a.sendToolActivity('general', 'Read', '/tmp/notes.md');
    assert.deepEqual(posted, []);
  });

  it('posts the name alone for a shell tool by default', async () => {
    const { a, posted } = makeAdapter();
    await a.sendToolActivity('general', 'Bash', 'npm test');
    assert.deepEqual(posted, ['Bash']);
  });
});

describe('_isShellToolName', () => {
  it('matches the shell tool names adapters report', () => {
    const { a } = makeAdapter();
    for (const n of ['Bash', 'bash', 'shell', 'run_shell_command', 'PowerShell', 'execute_command', 'run_command', 'Cmd', 'terminal', 'exec', 'execute']) {
      assert.ok(a._isShellToolName(n), n);
    }
  });

  it('does not match regular tools', () => {
    const { a } = makeAdapter();
    for (const n of ['Read', 'Edit', 'Write', 'Grep', 'WebSearch', 'TodoWrite']) {
      assert.ok(!a._isShellToolName(n), n);
    }
  });
});
