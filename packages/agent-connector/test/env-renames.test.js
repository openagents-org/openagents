'use strict';

/**
 * Grok Build (formerly Cursor; type `cursor`) renamed its settings:
 * CURSOR_API_KEY → GROK_BUILD_API_KEY, CURSOR_MODEL → GROK_BUILD_MODEL.
 * What was saved under the old names must keep working, and the next save
 * writes the new names only.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { renamedEnv } = require('../src/env-renames');
const { EnvManager, credentialKeys, modelKeys } = require('../src/env');
const { Config } = require('../src/config');
const { configuredModel } = require('../src/agent-model');
const { cliEnv, agentModel } = require('../src/adapters/cursor');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-renames-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('renamedEnv', () => {
  it('moves the old names to the new ones', () => {
    assert.deepEqual(renamedEnv('cursor', { CURSOR_API_KEY: 'k', CURSOR_MODEL: 'grok-4.7', X: '1' }),
      { GROK_BUILD_API_KEY: 'k', GROK_BUILD_MODEL: 'grok-4.7', X: '1' });
  });

  it('keeps a value already under the new name, and drops the old one', () => {
    assert.deepEqual(renamedEnv('cursor', { CURSOR_API_KEY: 'old', GROK_BUILD_API_KEY: 'new' }), { GROK_BUILD_API_KEY: 'new' });
  });

  it('a cleared old name clears the new one', () => {
    assert.deepEqual(renamedEnv('cursor', { CURSOR_MODEL: '' }), { GROK_BUILD_MODEL: '' });
  });

  it('leaves other types, and an env with nothing to move, as they are', () => {
    const env = { CURSOR_API_KEY: 'k' };
    assert.equal(renamedEnv('claude', env), env);
    const clean = { GROK_BUILD_API_KEY: 'k' };
    assert.equal(renamedEnv('cursor', clean), clean);
    assert.equal(renamedEnv('cursor', null), null);
  });
});

describe('saved settings', () => {
  it('<type>.env: read under the new names, rewritten without the old ones', () => {
    fs.mkdirSync(path.join(dir, 'env'));
    fs.writeFileSync(path.join(dir, 'env', 'cursor.env'), 'CURSOR_API_KEY=k1\nCURSOR_MODEL=grok-4.7\n');
    const env = new EnvManager(dir);
    assert.deepEqual(env.load('cursor'), { GROK_BUILD_API_KEY: 'k1', GROK_BUILD_MODEL: 'grok-4.7' });
    env.save('cursor', { CURSOR_MODEL: 'composer-2.5' }); // a caller still on the old name
    const text = fs.readFileSync(path.join(dir, 'env', 'cursor.env'), 'utf-8');
    assert.doesNotMatch(text, /CURSOR_/);
    assert.match(text, /GROK_BUILD_API_KEY=k1/);
    assert.match(text, /GROK_BUILD_MODEL=composer-2\.5/);
  });

  it('daemon.yaml: an agent saved before the rename reads, and saves, under the new names', () => {
    const config = new Config(dir);
    config.addAgent({ name: 'g', type: 'cursor', env: { CURSOR_MODEL: 'auto' } });
    assert.deepEqual(config.getAgent('g').env, { GROK_BUILD_MODEL: 'auto' });
    // Cleared through the old name (an older workspace form), it stays cleared.
    config.updateAgentEnv('g', { CURSOR_MODEL: '', CURSOR_API_KEY: 'k2' });
    assert.deepEqual(config.getAgent('g').env, { GROK_BUILD_API_KEY: 'k2' });
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'daemon.yaml'), 'utf-8'), /CURSOR_/);
  });

  it('another type\'s CURSOR_* is not touched', () => {
    const config = new Config(dir);
    config.addAgent({ name: 'c', type: 'claude', env: { CURSOR_API_KEY: 'x' } });
    assert.deepEqual(config.getAgent('c').env, { CURSOR_API_KEY: 'x' });
  });
});

describe('who reads them', () => {
  it('the old key is still a key (stripped for a signed-in agent), the old model still a model', () => {
    assert.ok(credentialKeys('cursor', null).has('CURSOR_API_KEY'));
    assert.ok(modelKeys('cursor', null).has('CURSOR_MODEL'));
  });

  it('the model is read from the new name first', () => {
    assert.equal(configuredModel('cursor', { GROK_BUILD_MODEL: 'grok-4.7', CURSOR_MODEL: 'old' }), 'grok-4.7');
    assert.equal(agentModel({ GROK_BUILD_MODEL: 'grok-4.7' }), 'grok-4.7');
    assert.equal(agentModel({ CURSOR_MODEL: 'auto' }), 'auto');
  });

  it('the CLI gets the agent\'s key as CURSOR_API_KEY, the name grok reads', () => {
    const env = cliEnv({ GROK_BUILD_API_KEY: 'mine', CURSOR_API_KEY: 'device', GROK_BUILD_MODEL: 'm', PATH: '/bin' });
    assert.deepEqual(env, { CURSOR_API_KEY: 'mine', PATH: '/bin' });
    assert.deepEqual(cliEnv({ CURSOR_API_KEY: 'device' }), { CURSOR_API_KEY: 'device' });
  });
});
