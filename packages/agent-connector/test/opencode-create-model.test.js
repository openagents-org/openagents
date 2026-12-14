'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'agent-connector.js');
const { opencodeModelForNewAgent } = require('../src/join');

/** A stand-in `opencode` run function: one chat in `dir`, on `model`. */
function fakeOpencode(dir, model) {
  return (args) => {
    if (args[0] === 'session' && args[1] === 'list') {
      return { status: 0, stdout: JSON.stringify([{ id: 'ses_1', updated: 5, directory: dir }]) };
    }
    if (args[0] === 'export') {
      const [providerID, id] = model.split('/');
      return { status: 0, stdout: `Exporting\n${JSON.stringify({ info: { model: { providerID, id } }, messages: [] })}` };
    }
    return { status: 1, stdout: '' };
  };
}

describe('OpenCode — a new agent starts on the model the person\'s OpenCode uses', () => {
  it('takes the model of the chat in this folder', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-create-'));
    const model = opencodeModelForNewAgent({ env: { HOME: home }, cwd: home, run: fakeOpencode(home, 'opencode/big-pickle'), binaries: ['opencode'] });
    assert.strictEqual(model, 'opencode/big-pickle');
  });

  it('takes the newest chat anywhere when this folder has none', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-create-'));
    const model = opencodeModelForNewAgent({ env: { HOME: home }, cwd: home, run: fakeOpencode('/elsewhere', 'anthropic/claude-sonnet-4-5'), binaries: ['opencode'] });
    assert.strictEqual(model, 'anthropic/claude-sonnet-4-5');
  });

  it('gives null when OpenCode has no chats and no config', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-create-'));
    assert.strictEqual(opencodeModelForNewAgent({ env: { HOME: home }, cwd: home, run: () => ({ status: 1, stdout: '' }), binaries: ['opencode'] }), null);
  });

  it('`agn create --type opencode` keeps it for the agent, and the adapter runs on it', { skip: process.platform === 'win32' }, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-create-'));
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    const work = fs.realpathSync(home);
    fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh
if [ "$1" = session ]; then echo '[{"id":"ses_1","updated":5,"directory":"${work}"}]'; exit 0; fi
if [ "$1" = export ]; then echo '{"info":{"model":{"providerID":"opencode","id":"big-pickle"}},"messages":[]}'; exit 0; fi
exit 1
`, { mode: 0o755 });
    const config = path.join(home, 'cfg');
    const res = spawnSync(process.execPath, [CLI, 'create', 'tea-builder', '--type', 'opencode', '--config', config], {
      cwd: work, encoding: 'utf-8', env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: '', XDG_STATE_HOME: '' },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    const saved = fs.readFileSync(path.join(config, 'daemon.yaml'), 'utf-8');
    assert.match(saved, /OPENCODE_DEFAULT_MODEL"?:\s*['"]?opencode\/big-pickle/);

    const OpenCodeAdapter = require('../src/adapters/opencode');
    const Adapter = OpenCodeAdapter.OpenCodeAdapter || OpenCodeAdapter;
    const resolve = (agentEnv) => Adapter.prototype._resolveModel.call({
      agentEnv, _cliLabel: () => 'OpenCode', _ownModel: Adapter.prototype._ownModel, _customBaseUrl: () => '', _resolveCwd: () => work,
    });
    assert.strictEqual(resolve({ OPENCODE_DEFAULT_MODEL: 'opencode/big-pickle' }), 'opencode/big-pickle');
    assert.strictEqual(resolve({ OPENCODE_DEFAULT_MODEL: 'opencode/big-pickle', OPENCODE_MODEL: 'openai/gpt-5' }), 'openai/gpt-5', 'a model set for the agent wins');
  });
});
