'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { opencodeOwnModel } = require('../src/host-agent');

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-own-model-'));
  return { dir, env: { HOME: dir } };
}

describe('OpenCode — the model the person\'s own OpenCode would use', () => {
  it('reads the model from the global config', () => {
    const { dir, env } = home();
    fs.mkdirSync(path.join(dir, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: 'anthropic/claude-sonnet-4-5' }));
    assert.strictEqual(opencodeOwnModel(env, null), 'anthropic/claude-sonnet-4-5');
  });

  it('reads a config with comments, and a project file wins over the global one', () => {
    const { dir, env } = home();
    fs.mkdirSync(path.join(dir, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.config', 'opencode', 'opencode.jsonc'), '{\n  // mine\n  "model": "openai/gpt-5",\n}\n');
    assert.strictEqual(opencodeOwnModel(env, null), 'openai/gpt-5');
    const project = path.join(dir, 'work', 'site');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(dir, 'work', 'opencode.json'), JSON.stringify({ model: 'opencode/big-pickle' }));
    assert.strictEqual(opencodeOwnModel(env, project), 'opencode/big-pickle');
  });

  it('falls back to the model picked last in OpenCode', () => {
    const { dir, env } = home();
    fs.mkdirSync(path.join(dir, '.local', 'state', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.local', 'state', 'opencode', 'model.json'),
      JSON.stringify({ recent: [{ providerID: 'opencode', modelID: 'big-pickle' }, { providerID: 'openai', modelID: 'gpt-5' }] }));
    assert.strictEqual(opencodeOwnModel(env, null), 'opencode/big-pickle');
  });

  it('gives null when nothing names a model, or the name has no provider', () => {
    const { dir, env } = home();
    assert.strictEqual(opencodeOwnModel(env, null), null);
    fs.mkdirSync(path.join(dir, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: 'gpt-5' }));
    assert.strictEqual(opencodeOwnModel(env, null), null);
  });
});
