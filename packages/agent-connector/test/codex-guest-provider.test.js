'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const CodexAdapter = require('../src/adapters/codex');

const { guestModelArgs } = CodexAdapter;

/**
 * A guest's turn runs with --ignore-user-config, which also dropped the
 * owner's own model provider: every guest request then went to api.openai.com
 * with the other endpoint's key and came back 401.
 */
describe('Codex guest turn — keeps the owner\'s model provider', () => {
  const config = [
    '# set by hand',
    'model = "gpt-test"',
    'model_reasoning_effort = "low"   # comment',
    'model_provider = "relay"',
    '',
    '[mcp_servers.files]',
    'command = "npx"',
    '',
    '[model_providers.relay]',
    'name = "Relay"',
    'base_url = "https://relay.example/v1"',
    'wire_api = "responses"',
    'env_key = "RELAY_KEY"',
    'requires_openai_auth = true',
    'experimental_bearer_token = "sk-secret"',
    '',
    '[model_providers.other]',
    'base_url = "https://other.example/v1"',
  ].join('\n');

  it('passes the model, its effort and the one provider table', () => {
    const args = guestModelArgs(config);
    const set = args.filter((a) => a !== '-c');
    assert.deepEqual(set, [
      'model="gpt-test"',
      'model_reasoning_effort="low"',
      'model_provider="relay"',
      'model_providers.relay.name="Relay"',
      'model_providers.relay.base_url="https://relay.example/v1"',
      'model_providers.relay.wire_api="responses"',
      'model_providers.relay.env_key="RELAY_KEY"',
      'model_providers.relay.requires_openai_auth=true',
    ]);
    assert.equal(args.length, set.length * 2, 'each one behind its own -c');
  });

  it('never puts a secret from the file on the command line', () => {
    assert.ok(!guestModelArgs(config).join(' ').includes('sk-secret'));
  });

  it('carries nothing else from the file', () => {
    const joined = guestModelArgs(config).join(' ');
    assert.ok(!joined.includes('mcp_servers') && !joined.includes('other.example'));
  });

  it('leaves a built-in provider and an empty file to Codex', () => {
    assert.deepEqual(guestModelArgs(''), []);
    assert.deepEqual(guestModelArgs('model_provider = "openai"\n'), []);
    assert.deepEqual(guestModelArgs('model = "gpt-test"\n'), ['-c', 'model="gpt-test"']);
  });
});
