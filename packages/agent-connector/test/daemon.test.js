'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Daemon, filesystemRoots } = require('../src/daemon');
const { Config } = require('../src/config');
const { EnvManager } = require('../src/env');
const { Registry } = require('../src/registry');

let tmpDir;
let scrubbedEnv;

// The roster and agent env read the daemon's own process.env, so a model or
// key set in the shell running the tests would leak into what they assert.
const AMBIENT_CREDENTIAL = /^(MODEL|.*_(MODEL|API_KEY|BASE_URL|AUTH_TOKEN))$/;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-daemon-'));
  scrubbedEnv = {};
  for (const k of Object.keys(process.env)) {
    if (AMBIENT_CREDENTIAL.test(k)) { scrubbedEnv[k] = process.env[k]; delete process.env[k]; }
  }
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  Object.assign(process.env, scrubbedEnv);
});

/** Run body with process.env overridden (undefined deletes a var), then restore it. */
function withProcessEnv(vars, body) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return body();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** withProcessEnv for an async body: the override holds until it settles. */
async function withProcessEnvAsync(vars, body) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await body();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// A key or endpoint exported on this machine would put every agent "on a key".
const NO_CREDENTIALS = {
  LLM_API_KEY: undefined, LLM_BASE_URL: undefined,
  OPENAI_API_KEY: undefined, OPENAI_BASE_URL: undefined,
  ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: undefined,
};

describe('Daemon', () => {
  it('creates with correct initial state', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    assert.deepEqual(daemon.getStatus(), {});
    assert.equal(daemon._shuttingDown, false);
  });

  it('getStatus returns empty when no agents', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    assert.deepEqual(daemon.getStatus(), {});
  });

  it('_buildAgentEnv merges saved + resolved env', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    // Save some env vars
    env.save('openclaw', { LLM_API_KEY: 'sk-test', LLM_BASE_URL: 'https://api.openai.com/v1' });

    const result = daemon._buildAgentEnv({ name: 'test', type: 'openclaw' });
    assert.equal(result.LLM_API_KEY, 'sk-test');
    // Should have resolved vars too
    assert.equal(result.OPENAI_API_KEY, 'sk-test');
  });

  it('_buildAgentEnv lets per-agent env override type defaults', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    env.save('opencode', {
      LLM_BASE_URL: 'https://openrouter.ai/api/v1',
      LLM_MODEL: 'default-model',
    });

    const result = daemon._buildAgentEnv({
      name: 'agent-a',
      type: 'opencode',
      env: { LLM_MODEL: 'custom-model' },
    });

    assert.equal(result.LLM_BASE_URL, 'https://openrouter.ai/api/v1');
    assert.equal(result.LLM_MODEL, 'custom-model');
    assert.equal(result.OPENCODE_MODEL, 'custom-model');
  });

  it('_buildAgentEnv hands a signed-in codex agent no key from any source', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    env.save('codex', { OPENAI_API_KEY: 'sk-saved', LLM_BASE_URL: 'https://relay.example/v1' });
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-from-system';
    try {
      const signedIn = daemon._buildAgentEnv({
        name: 'codex', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login', CODEX_MODEL: 'gpt-5.5' },
      });
      assert.equal(signedIn.OPENAI_API_KEY, undefined);
      assert.equal(signedIn.OPENAI_BASE_URL, undefined);
      assert.equal(signedIn.CODEX_MODEL, 'gpt-5.5');

      const keyed = daemon._buildAgentEnv({ name: 'codex-key', type: 'codex' });
      assert.equal(keyed.OPENAI_API_KEY, 'sk-saved');
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  it('_buildAgentEnv gives a signed-in agent its own model, never the one saved with the type key', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    env.save('codex', { LLM_API_KEY: 'sk-saved', LLM_MODEL: 'openai-gpt-oss-20b', CODEX_MODEL: 'openai-gpt-oss-20b' });

    const noModel = daemon._buildAgentEnv({ name: 'a', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    assert.equal(noModel.CODEX_MODEL, undefined);
    assert.equal(noModel.LLM_MODEL, undefined);

    const own = daemon._buildAgentEnv({ name: 'b', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login', CODEX_MODEL: 'gpt-5.5' } });
    assert.equal(own.CODEX_MODEL, 'gpt-5.5');

    const keyed = daemon._buildAgentEnv({ name: 'c', type: 'codex' });
    assert.equal(keyed.CODEX_MODEL, 'openai-gpt-oss-20b');
  });

  it('_buildRoster shows a signed-in agent with neither the type key nor its model', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    env.save('codex', { LLM_API_KEY: 'sk-saved-123456', LLM_MODEL: 'openai-gpt-oss-20b' });
    config.addAgent({ name: 'signed', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    config.addAgent({ name: 'keyed', type: 'codex' });
    daemon._agentOnNodeWorkspace = () => true;
    const rows = Object.fromEntries(daemon._buildRoster({}).map((r) => [r.name, r]));
    assert.equal(rows.signed.model, null);
    assert.equal(rows.signed.apiKeyMasked, null);
    assert.equal(rows.keyed.model, 'openai-gpt-oss-20b');
    assert.ok(rows.keyed.apiKeyMasked);
  });

  for (const type of ['gemini', 'antigravity']) {
    it(`_buildAgentEnv hands a signed-in ${type} agent none of the keys or endpoints it reads`, () => {
      const config = new Config(tmpDir);
      const env = new EnvManager(tmpDir);
      const daemon = new Daemon(config, env, new Registry(tmpDir));
      env.save(type, { GEMINI_API_KEY: 'g-saved', GOOGLE_API_KEY: 'g-saved', GOOGLE_GEMINI_BASE_URL: 'https://relay.example' });
      const previous = process.env.WORKSPACE_API_BASE_URL;
      process.env.WORKSPACE_API_BASE_URL = 'https://workspace.example';
      try {
        const built = daemon._buildAgentEnv({ name: type, type, env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
        assert.equal(built.GEMINI_API_KEY, undefined);
        // Antigravity reads GEMINI_API_KEY alone; GOOGLE_API_KEY is Gemini's.
        if (type === 'gemini') assert.equal(built.GOOGLE_API_KEY, undefined);
        assert.equal(built.GOOGLE_GEMINI_BASE_URL, undefined);
        // Not the model's endpoint: stays.
        assert.equal(built.WORKSPACE_API_BASE_URL, 'https://workspace.example');
        const keyed = daemon._buildAgentEnv({ name: `${type}-key`, type });
        assert.equal(keyed.GOOGLE_GEMINI_BASE_URL, 'https://relay.example');
      } finally {
        if (previous === undefined) delete process.env.WORKSPACE_API_BASE_URL;
        else process.env.WORKSPACE_API_BASE_URL = previous;
      }
    });
  }

  it('_buildAgentEnv ignores a sign-in marker the type env hands every agent', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    env.save('codex', { OPENAGENTS_AUTH_MODE: 'cli_login' });
    const keyed = daemon._buildAgentEnv({ name: 'codex', type: 'codex', env: { OPENAI_API_KEY: 'sk-own' } });
    assert.equal(keyed.OPENAI_API_KEY, 'sk-own');
  });

  it('a signed-in agent has no configured endpoint to list models from', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    env.save('codex', { OPENAI_API_KEY: 'sk-saved', LLM_BASE_URL: 'https://relay.example/v1' });
    const endpoint = daemon._agentEndpoint({ name: 'codex', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    assert.equal(endpoint.baseUrl, null);
    assert.equal(daemon._agentEndpoint({ name: 'codex-key', type: 'codex' }).baseUrl, 'https://relay.example/v1');
  });

  it('lists a DeepSeek Harness agent\'s models where its endpoint keeps them', () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    const official = daemon._agentEndpoint({ name: 'ds', type: 'deepseek', env: { DEEPSEEK_API_KEY: 'sk-ds' } });
    assert.deepEqual(official, { baseUrl: 'https://api.deepseek.com/v1', protocol: 'openai', apiKey: 'sk-ds' });
    const anthropic = daemon._agentEndpoint({
      name: 'ds2', type: 'deepseek', env: { DEEPSEEK_API_KEY: 'sk-ds', DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic' },
    });
    assert.equal(anthropic.baseUrl, 'https://api.deepseek.com/v1');
    const gateway = daemon._agentEndpoint({
      name: 'ds3', type: 'deepseek', env: { LLM_API_KEY: 'sk-oa', LLM_BASE_URL: 'https://api-gateway.openagents.org/v1' },
    });
    assert.deepEqual(gateway, { baseUrl: 'https://api-gateway.openagents.org/v1', protocol: 'openai', apiKey: 'sk-oa' });
  });

  it('a key sent by the workspace switches a signed-in agent back to that key', () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    config.addAgent({ name: 'codex', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    daemon._saveNodeAgentEnv('codex', 'codex', { apiKey: 'sk-new' });
    assert.deepEqual(config.getAgent('codex').env, { LLM_API_KEY: 'sk-new' });
  });

  it('a blank key is no key: the agent stays signed in', () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    config.addAgent({ name: 'codex', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    daemon._saveNodeAgentEnv('codex', 'codex', { apiKey: '   ', model: 'gpt-5.5' });
    const env = config.getAgent('codex').env;
    assert.equal(env.OPENAGENTS_AUTH_MODE, 'cli_login');
    assert.equal(env.LLM_API_KEY, undefined);
  });

  // ── Which credential an agent runs on (sign-in vs key) ──

  /** Run create_agent for real, with only agn create/connect stood in for. */
  async function createFromWorkspace(config, daemon, args) {
    const calls = [];
    daemon._runAgn = async (a) => {
      calls.push(a);
      if (a[0] === 'create') config.addAgent({ name: a[1], type: a[3] });
      return { code: 0, stdout: '', stderr: '' };
    };
    daemon._probeAgent = async () => null;
    daemon._askCliModels = () => {};
    let result = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (_id, _tok, res) => { result = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', workspace_slug: 'ws', token: 'tok', endpoint: 'https://ws' },
      { commandId: 'c1', action: 'create_agent', args: { workingDir: path.join(tmpDir, 'wd'), ...args } },
    );
    assert.equal(result && result.ok, true, result && result.message);
    return calls;
  }

  it('create_agent marks an agent added on the device sign-in, so no saved key reaches it', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    // Left there by an earlier version, which wrote workspace keys to codex.env.
    env.save('codex', { LLM_API_KEY: 'sk-relay-123456', LLM_BASE_URL: 'https://relay.example/v1', LLM_MODEL: 'relay-model' });
    await createFromWorkspace(config, daemon, { name: 'codex-oauth', type: 'codex', authMode: 'cli_login' });
    assert.deepEqual(config.getAgent('codex-oauth').env, { OPENAGENTS_AUTH_MODE: 'cli_login' });
    const built = withProcessEnv(NO_CREDENTIALS, () => daemon._buildAgentEnv(config.getAgent('codex-oauth')));
    assert.equal(built.OPENAI_API_KEY, undefined);
    assert.equal(built.OPENAI_BASE_URL, undefined);
    assert.equal(built.CODEX_MODEL, undefined);
  });

  it('create_agent keeps a codex key on its agent: other codex agents stay on the sign-in', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    config.addAgent({ name: 'codex-before', type: 'codex' }); // keyless, unmarked
    const calls = await createFromWorkspace(config, daemon, {
      name: 'codex-key', type: 'codex', apiKey: 'sk-relay-123456', baseUrl: 'https://relay.example/v1', model: 'relay-model',
    });
    assert.equal(calls.some((c) => c[0] === 'env'), false);
    assert.deepEqual(env.load('codex'), {});
    withProcessEnv(NO_CREDENTIALS, () => {
      const keyed = daemon._buildAgentEnv(config.getAgent('codex-key'));
      assert.equal(keyed.OPENAI_API_KEY, 'sk-relay-123456');
      assert.equal(keyed.CODEX_MODEL, 'relay-model');
      const before = daemon._buildAgentEnv(config.getAgent('codex-before'));
      assert.equal(before.OPENAI_API_KEY, undefined);
      assert.equal(before.CODEX_MODEL, undefined);
    });
  });

  for (const [type, launcherEnv, own] of [
    ['deepseek', { DEEPSEEK_API_KEY: 'sk-A-own-1', DEEPSEEK_MODEL: 'deepseek-chat' }, ['DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'DEEPSEEK_BASE_URL']],
    ['opencode', { LLM_API_KEY: 'sk-A-own-1', LLM_BASE_URL: 'https://relay-a.example/v1', LLM_MODEL: 'model-A' }, ['OPENAI_API_KEY', 'OPENCODE_MODEL', 'OPENAI_BASE_URL']],
    ['openworker', { OPENWORKER_API_KEY: 'sk-A-own-1', OPENWORKER_MODEL: 'model-A' }, ['OPENWORKER_API_KEY', 'OPENWORKER_MODEL', 'OPENWORKER_BASE_URL']],
  ]) {
    it(`create_agent (${type}) keeps a key, endpoint and model on its agent: one set up before keeps its own`, async () => {
      const config = new Config(tmpDir);
      const env = new EnvManager(tmpDir);
      const daemon = new Daemon(config, env, new Registry(tmpDir));
      // Agent A was configured in the launcher, which saves to the type env.
      env.save(type, launcherEnv);
      config.addAgent({ name: 'a', type });
      const pick = (built) => Object.fromEntries(own.map((k) => [k, built[k]]));
      const before = withProcessEnv(NO_CREDENTIALS, () => pick(daemon._buildAgentEnv(config.getAgent('a'))));
      const calls = await createFromWorkspace(config, daemon, {
        name: 'b', type, apiKey: 'sk-B-relay-1', baseUrl: 'https://relay-b.example/v1', model: 'model-B',
      });
      assert.equal(calls.some((c) => c[0] === 'env'), false);
      assert.deepEqual(env.load(type), launcherEnv);
      withProcessEnv(NO_CREDENTIALS, () => {
        assert.deepEqual(pick(daemon._buildAgentEnv(config.getAgent('a'))), before);
        const b = daemon._buildAgentEnv(config.getAgent('b'));
        assert.equal(b[own[0]], 'sk-B-relay-1');
        assert.equal(b[own[1]], 'model-B');
        assert.equal(b[own[2]], 'https://relay-b.example/v1');
      });
    });
  }

  it('create_agent keeps CodeArts AK/SK on its agent: a second one does not replace the first one\'s', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    await createFromWorkspace(config, daemon, { name: 'ca1', type: 'codearts', config: { CODEARTS_CLI_AK: 'ak-1', CODEARTS_CLI_SK: 'sk-1' } });
    await createFromWorkspace(config, daemon, { name: 'ca2', type: 'codearts', config: { CODEARTS_CLI_AK: 'ak-2', CODEARTS_CLI_SK: 'sk-2' } });
    assert.deepEqual(env.load('codearts'), {});
    withProcessEnv(NO_CREDENTIALS, () => {
      assert.equal(daemon._buildAgentEnv(config.getAgent('ca1')).CODEARTS_CLI_AK, 'ak-1');
      assert.equal(daemon._buildAgentEnv(config.getAgent('ca2')).CODEARTS_CLI_AK, 'ak-2');
    });
  });

  it('create_agent keeps a Hermes endpoint on its agent: a second one does not replace the first one\'s', async () => {
    // Each keyed Hermes agent runs on a provider of its own, so one saved for
    // the type would move every other Hermes agent onto it.
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    await createFromWorkspace(config, daemon, { name: 'h1', type: 'hermes', config: { LLM_API_KEY: 'sk-one-123456', LLM_BASE_URL: 'https://one.example/v1' } });
    await createFromWorkspace(config, daemon, { name: 'h2', type: 'hermes', config: { LLM_API_KEY: 'sk-two-123456', LLM_BASE_URL: 'https://two.example/v1' } });
    assert.deepEqual(env.load('hermes'), {});
    withProcessEnv(NO_CREDENTIALS, () => {
      assert.equal(daemon._buildAgentEnv(config.getAgent('h1')).LLM_BASE_URL, 'https://one.example/v1');
      assert.equal(daemon._buildAgentEnv(config.getAgent('h2')).LLM_BASE_URL, 'https://two.example/v1');
    });
  });

  it('a sign-in sent by the workspace takes an agent off its key, endpoint and the key\'s model', () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    config.addAgent({ name: 'codex', type: 'codex', env: {
      OPENAI_API_KEY: 'sk-relay-123456', OPENAI_BASE_URL: 'https://relay.example/v1', CODEX_MODEL: 'relay-model', CODEX_WIRE_API: 'responses',
    } });
    withProcessEnv(NO_CREDENTIALS, () => daemon._saveNodeAgentEnv('codex', 'codex', { authMode: 'cli_login' }));
    assert.deepEqual(config.getAgent('codex').env, { OPENAGENTS_AUTH_MODE: 'cli_login', CODEX_WIRE_API: 'responses' });
  });

  it('a sign-in sent again leaves a signed-in agent its own model', () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    config.addAgent({ name: 'codex', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login', CODEX_MODEL: 'gpt-5.5' } });
    daemon._saveNodeAgentEnv('codex', 'codex', { authMode: 'cli_login' });
    assert.deepEqual(config.getAgent('codex').env, { OPENAGENTS_AUTH_MODE: 'cli_login', CODEX_MODEL: 'gpt-5.5' });
  });

  it('a sign-in is ignored for a type without one, and a key sent with it wins', () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    config.addAgent({ name: 'oc', type: 'opencode', env: { LLM_API_KEY: 'sk-oc-123456' } });
    daemon._saveNodeAgentEnv('oc', 'opencode', { authMode: 'cli_login' });
    assert.deepEqual(config.getAgent('oc').env, { LLM_API_KEY: 'sk-oc-123456' });
    config.addAgent({ name: 'codex', type: 'codex' });
    daemon._saveNodeAgentEnv('codex', 'codex', { authMode: 'cli_login', apiKey: 'sk-new-123456' });
    assert.deepEqual(config.getAgent('codex').env, { LLM_API_KEY: 'sk-new-123456' });
  });

  it('_buildRoster reports a launcher-made key agent\'s model, key and auth the way it runs', () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    // The launcher saves the type's own variables, never LLM_*.
    config.addAgent({ name: 'launcher-key', type: 'codex', env: {
      OPENAI_API_KEY: 'sk-launcher-123456', OPENAI_BASE_URL: 'https://api-gateway.example/v1', CODEX_MODEL: 'openai-gpt-oss-20b',
    } });
    config.addAgent({ name: 'signed', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    config.addAgent({ name: 'keyless', type: 'codex' });
    config.addAgent({ name: 'oc', type: 'opencode' });
    daemon._agentOnNodeWorkspace = () => true;
    const rows = withProcessEnv(NO_CREDENTIALS, () => Object.fromEntries(daemon._buildRoster({}).map((r) => [r.name, r])));
    assert.equal(rows['launcher-key'].model, 'openai-gpt-oss-20b');
    assert.equal(rows['launcher-key'].authMode, 'api_key');
    assert.ok(rows['launcher-key'].apiKeyMasked);
    assert.ok(!rows['launcher-key'].apiKeyMasked.includes('launcher'));
    assert.equal(rows.signed.authMode, 'cli_login');
    assert.equal(rows.keyless.authMode, 'cli_login');
    assert.equal(rows.oc.authMode, null);
  });

  it('_getLaunchCommand returns command from registry', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    const cmd = daemon._getLaunchCommand({ name: 'test', type: 'claude' });
    assert.ok(cmd);
    assert.equal(cmd[0], 'claude');
    // Claude has launch args
    assert.ok(cmd.length > 1);
    assert.ok(cmd[1].includes('--append-system-prompt'));
  });

  it('_getLaunchCommand substitutes agent_name', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    const cmd = daemon._getLaunchCommand({ name: 'my-bot', type: 'claude' });
    assert.ok(cmd.some((arg) => arg.includes('my-bot')));
  });

  it('_buildRoster lists configured agents with live state', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'claude' });
    config.setAgentNetwork('coder', 'ws1');
    config.addAgent({ name: 'helper', type: 'codex' });
    config.setAgentNetwork('helper', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._probes = {}; // isolate from any probes.json on the dev machine
    // 'coder' is running; 'helper' has no process entry → reported stopped.
    daemon._processes = { coder: { state: 'running', type: 'claude', restarts: 0 } };
    // A provider key or base URL exported on this machine would otherwise show up.
    const roster = withProcessEnv(NO_CREDENTIALS, () => daemon._buildRoster({ workspace_slug: 'ws1' }));
    assert.deepEqual(
      roster.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: 'coder', type: 'claude', status: 'running', model: null, workingDir: null, apiKeyMasked: null, authMode: 'cli_login', baseUrlHost: null, codexWireApi: null, cliModels: null, probe: null },
        { name: 'helper', type: 'codex', status: 'stopped', model: null, workingDir: null, apiKeyMasked: null, authMode: 'cli_login', baseUrlHost: null, codexWireApi: 'chat', cliModels: null, probe: null },
      ],
    );
  });

  it('_buildRoster reports a configured API key masked, never in full', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'deepseek' });
    config.setAgentNetwork('coder', 'ws1');
    const env = new EnvManager(tmpDir);
    env.save('deepseek', { LLM_API_KEY: 'sk-1234567890abcdef' });
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    const roster = daemon._buildRoster({ workspace_slug: 'ws1' });
    assert.equal(roster[0].apiKeyMasked, 'sk-1...cdef');
    assert.ok(!JSON.stringify(roster).includes('sk-1234567890abcdef'));
  });

  it('_buildRoster fully masks short keys — first4+last4 of a 12-char key would expose most of it', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'deepseek' });
    config.setAgentNetwork('coder', 'ws1');
    const env = new EnvManager(tmpDir);
    env.save('deepseek', { LLM_API_KEY: 'shortkey12' });
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    const roster = daemon._buildRoster({ workspace_slug: 'ws1' });
    assert.equal(roster[0].apiKeyMasked, '****');
    assert.ok(!JSON.stringify(roster).includes('shortkey12'));
  });

  it('_buildRoster reports the endpoint as a hostname, never the full base URL', () => {
    const config = new Config(tmpDir);
    config.addAgent({
      name: 'coder',
      type: 'codex',
      env: { LLM_BASE_URL: 'https://user:hunter2@relay.example.com/v1/tok-abc' },
    });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const roster = daemon._buildRoster({ workspace_slug: 'ws1' });
    assert.equal(roster[0].baseUrlHost, 'relay.example.com');
    assert.ok(!JSON.stringify(roster).includes('hunter2'));
    assert.ok(!JSON.stringify(roster).includes('tok-abc'));
  });

  it('_buildRoster finds a base URL saved under the provider variable', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'claude' });
    config.setAgentNetwork('coder', 'ws1');
    const env = new EnvManager(tmpDir);
    env.save('claude', { ANTHROPIC_BASE_URL: 'https://API.Relay.cn/anthropic' });
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    const roster = daemon._buildRoster({ workspace_slug: 'ws1' });
    assert.equal(roster[0].baseUrlHost, 'api.relay.cn');
  });

  it('_buildRoster reads a base URL written without a scheme', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'deepseek', env: { LLM_BASE_URL: 'localhost:4000' } });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const roster = daemon._buildRoster({ workspace_slug: 'ws1' });
    assert.equal(roster[0].baseUrlHost, 'localhost');
  });

  it('_buildRoster sees the provider base URL the CLI inherits from the daemon', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'codex' });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const roster = withProcessEnv(
      { OPENAI_BASE_URL: 'https://gw.example.org/v1' },
      () => daemon._buildRoster({ workspace_slug: 'ws1' }),
    );
    assert.equal(roster[0].baseUrlHost, 'gw.example.org');
  });

  it('_heartbeatRuntimes tells the workspace to sign in with agn login', () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._runtimes = [
      { type: 'codex', installed: true, ready: false },
      { type: 'openclaw', installed: true, ready: false },
      null,
      { type: 'opencode', installed: true, ready: false },
    ];
    const [codex, openclaw, gap, opencode] = daemon._heartbeatRuntimes();
    assert.equal(codex.loginCommand, 'agn login codex');
    // Signs in (ChatGPT, GitHub Copilot) though the registry gives it no login command.
    assert.equal(opencode.loginCommand, 'agn login opencode');
    // No sign-in of its own: only a key works, so there is no command to show.
    assert.equal('loginCommand' in openclaw, false);
    assert.equal(gap, null);
  });

  it('_heartbeatRuntimes looks each type up once, not on every heartbeat', () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    const lookups = [];
    const getEntry = daemon.registry.getEntry.bind(daemon.registry);
    daemon.registry.getEntry = (type) => { lookups.push(type); return getEntry(type); };
    daemon._runtimes = [{ type: 'codex', installed: true, ready: false }, { type: 'openclaw', installed: true, ready: false }];
    for (let i = 0; i < 3; i++) daemon._heartbeatRuntimes();
    assert.deepEqual(lookups.filter((t) => t === 'codex').length, 1);
    assert.deepEqual(lookups.filter((t) => t === 'openclaw').length, 1);
    assert.equal(daemon._heartbeatRuntimes()[0].loginCommand, 'agn login codex');
  });

  const ACCOUNT_MODELS = [
    { id: 'gpt-6-astra', label: 'GPT-6-Astra' },
    { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol' },
  ];
  const listedNow = () => ({ models: ACCOUNT_MODELS, askedAt: Date.now() });
  /** Seed the daemon's cache for the sign-in `name` is on; returns that entry. */
  const seedCliModels = (daemon, name, entry = listedNow()) => {
    daemon._cliModels[daemon._cliModelsKey(daemon.config.getAgent(name))] = entry;
    return entry;
  };
  const cliModelsOf = (daemon, name) => daemon._cliModels[daemon._cliModelsKey(daemon.config.getAgent(name))];

  it('_buildRoster carries the models a signed-in agent CLI listed', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'codex' });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    seedCliModels(daemon, 'coder');
    const roster = withProcessEnv(NO_CREDENTIALS, () => daemon._buildRoster({ workspace_slug: 'ws1' }));
    assert.deepEqual(roster[0].cliModels, ACCOUNT_MODELS);
  });

  it('_buildRoster carries Kiro CLI models for the signed-in account', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'kiro-worker', type: 'kiro', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    config.setAgentNetwork('kiro-worker', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    seedCliModels(daemon, 'kiro-worker');
    const roster = withProcessEnv(NO_CREDENTIALS, () => daemon._buildRoster({ workspace_slug: 'ws1' }));
    assert.equal(roster.length, 1);
    assert.deepEqual(roster[0].cliModels, ACCOUNT_MODELS);
  });

  it('_buildRoster keeps that list from an agent on a key or a relay', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'keyed', type: 'codex', env: { LLM_API_KEY: 'sk-own-key-123456' } });
    config.addAgent({ name: 'relayed', type: 'claude', env: { ANTHROPIC_BASE_URL: 'https://relay.example.com' } });
    config.addAgent({ name: 'inherits', type: 'codex' });
    for (const name of ['keyed', 'relayed', 'inherits']) config.setAgentNetwork(name, 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    for (const name of ['keyed', 'relayed', 'inherits']) seedCliModels(daemon, name);
    // 'inherits' has nothing saved, and still runs on the key the daemon exports.
    const roster = withProcessEnv(
      { ...NO_CREDENTIALS, OPENAI_API_KEY: 'sk-from-the-shell-123456' },
      () => daemon._buildRoster({ workspace_slug: 'ws1' }),
    );
    assert.deepEqual(roster.map((a) => a.cliModels), [null, null, null]);
  });

  it('_buildRoster lists for an agent marked signed in despite a key saved for its type', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    config.setAgentNetwork('coder', 'ws1');
    const env = new EnvManager(tmpDir);
    env.save('codex', { LLM_API_KEY: 'sk-type-level-123456' });
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    seedCliModels(daemon, 'coder');
    const roster = withProcessEnv(NO_CREDENTIALS, () => daemon._buildRoster({ workspace_slug: 'ws1' }));
    assert.deepEqual(roster[0].cliModels, ACCOUNT_MODELS);
  });

  it('_buildRoster lists for a Qoder agent on a token: the token is the account', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'qd', type: 'qoder', env: { LLM_API_KEY: 'pat-qoder-123456' } });
    config.setAgentNetwork('qd', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    seedCliModels(daemon, 'qd');
    const roster = withProcessEnv(NO_CREDENTIALS, () => daemon._buildRoster({ workspace_slug: 'ws1' }));
    assert.deepEqual(roster[0].cliModels, ACCOUNT_MODELS);
  });

  /** A daemon whose `agn models` child is played by `reply`; records who was asked. */
  function daemonListingModels(agents, reply) {
    const config = new Config(tmpDir);
    for (const a of agents) {
      config.addAgent({ name: a.name, type: a.type, env: a.env });
      if (a.network !== false) config.setAgentNetwork(a.name, 'ws1');
    }
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const asked = [];
    daemon._runAgn = async (args) => {
      asked.push(args);
      return reply(args);
    };
    return { daemon, config, asked };
  }

  const agnListed = () => ({
    code: 0, stdout: JSON.stringify({ type: 'codex', ok: true, models: ACCOUNT_MODELS }), stderr: '',
  });
  const agnFailed = () => ({
    code: 1, stdout: JSON.stringify({ type: 'codex', ok: false, models: [], error: 'The CLI listed no models.' }), stderr: '',
  });

  it('_refreshCliModels asks the CLI of each signed-in agent, and only those', async () => {
    const { daemon, asked } = daemonListingModels([
      { name: 'signed', type: 'codex' },
      { name: 'claude-signed', type: 'claude' },
      { name: 'keyed', type: 'codex', env: { LLM_API_KEY: 'sk-own-key-123456' } },
      { name: 'relayed', type: 'claude', env: { ANTHROPIC_BASE_URL: 'https://relay.example.com' } },
      { name: 'other', type: 'gemini' },
      { name: 'local', type: 'codex', network: false },
    ], agnListed);
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.deepEqual(asked, [['models', 'signed', '--json'], ['models', 'claude-signed', '--json']]);
    assert.deepEqual(cliModelsOf(daemon, 'signed').models, ACCOUNT_MODELS);

    // A list that was just read is not asked for again.
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 2);
  });

  it('_refreshCliModels asks again once a list has aged out', async () => {
    const { daemon, asked } = daemonListingModels([{ name: 'signed', type: 'codex' }], agnListed);
    seedCliModels(daemon, 'signed', { models: [{ id: 'old', label: 'old' }], askedAt: Date.now() - 2 * 3600 * 1000 });
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 1);
    assert.deepEqual(cliModelsOf(daemon, 'signed').models, ACCOUNT_MODELS);
  });

  it('_refreshCliModels keeps the last list when the CLI will not answer, and does not ask again at once', async () => {
    const { daemon, asked } = daemonListingModels([{ name: 'signed', type: 'codex' }], agnFailed);
    seedCliModels(daemon, 'signed', { models: ACCOUNT_MODELS, askedAt: Date.now() - 2 * 3600 * 1000 });
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 1);
    assert.deepEqual(cliModelsOf(daemon, 'signed').models, ACCOUNT_MODELS);

    // A CLI too old to answer is not started again on every pass.
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 1);
  });

  it('_refreshCliModels remembers that a CLI never answered', async () => {
    const { daemon, asked } = daemonListingModels([{ name: 'signed', type: 'codex' }], agnFailed);
    const roster = await withProcessEnvAsync(NO_CREDENTIALS, async () => {
      await daemon._refreshCliModels();
      await daemon._refreshCliModels();
      return daemon._buildRoster({ workspace_slug: 'ws1' });
    });
    assert.equal(asked.length, 1);
    assert.equal(roster[0].cliModels, null);
  });

  it('_refreshCliModels retries a CLI that never answered after ten minutes, not an hour', async () => {
    const { daemon, asked } = daemonListingModels([{ name: 'signed', type: 'codex' }], agnListed);
    seedCliModels(daemon, 'signed', { models: null, askedAt: Date.now() - 5 * 60 * 1000 });
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 0);

    seedCliModels(daemon, 'signed', { models: null, askedAt: Date.now() - 10 * 60 * 1000 });
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 1);
    assert.deepEqual(cliModelsOf(daemon, 'signed').models, ACCOUNT_MODELS);

    // A list that was read keeps the hour.
    cliModelsOf(daemon, 'signed').askedAt = Date.now() - 30 * 60 * 1000;
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 1);
  });

  it('_askCliModels heartbeats when the list changed, and not when it did not', async () => {
    const { daemon } = daemonListingModels([{ name: 'signed', type: 'codex' }], agnListed);
    let beats = 0;
    daemon._nodeHeartbeat = async () => { beats += 1; };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    withProcessEnv(NO_CREDENTIALS, () => daemon._askCliModels('signed'));
    await settle();
    assert.equal(beats, 1);
    withProcessEnv(NO_CREDENTIALS, () => daemon._askCliModels('signed'));
    await settle();
    assert.equal(beats, 1);
  });

  it('_askCliModels asks right away for a signed-in agent, and for no other', async () => {
    const { daemon, asked } = daemonListingModels([
      { name: 'signed', type: 'codex' },
      { name: 'keyed', type: 'codex', env: { LLM_API_KEY: 'sk-own-key-123456' } },
    ], agnListed);
    // Fresh or not: a reconfigure may have changed the account.
    seedCliModels(daemon, 'signed', { models: [{ id: 'old', label: 'old' }], askedAt: Date.now() });
    withProcessEnv(NO_CREDENTIALS, () => {
      daemon._askCliModels('signed');
      daemon._askCliModels('keyed');
      daemon._askCliModels('nobody');
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(asked, [['models', 'signed', '--json']]);
    assert.deepEqual(cliModelsOf(daemon, 'signed').models, ACCOUNT_MODELS);
  });

  it('_refreshCliModels asks once for agents that share a sign-in', async () => {
    const { daemon, asked } = daemonListingModels([
      { name: 'one', type: 'claude' },
      { name: 'two', type: 'claude', env: { LLM_MODEL: 'sonnet' } },
      { name: 'three', type: 'claude', env: { ANTHROPIC_MODEL: 'haiku' } },
      // Its own token: possibly another account, so its CLI is asked too.
      { name: 'apart', type: 'claude', env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-of-its-own-123456' } },
    ], agnListed);
    const roster = await withProcessEnvAsync(NO_CREDENTIALS, async () => {
      await daemon._refreshCliModels();
      return daemon._buildRoster({ workspace_slug: 'ws1' });
    });
    assert.deepEqual(asked, [['models', 'one', '--json'], ['models', 'apart', '--json']]);
    assert.deepEqual(roster.map((a) => a.cliModels), [ACCOUNT_MODELS, ACCOUNT_MODELS, ACCOUNT_MODELS, ACCOUNT_MODELS]);
    // The token keys the cache hashed, never as itself.
    assert.ok(!Object.keys(daemon._cliModels).join().includes('tok-of-its-own'));
  });

  it('_refreshCliModels forgets an agent that is gone or moved to a key', async () => {
    const { daemon, config, asked } = daemonListingModels([
      { name: 'signed', type: 'codex' },
      { name: 'leaving', type: 'codex' },
    ], agnListed);
    const kept = seedCliModels(daemon, 'signed');
    daemon._cliModels['a-sign-in-nobody-is-on'] = listedNow();
    config.updateAgent('leaving', { env: { LLM_API_KEY: 'sk-own-key-123456' } });
    seedCliModels(daemon, 'leaving');
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.deepEqual(Object.values(daemon._cliModels), [kept]);
    assert.equal(asked.length, 0);
  });

  // The add form has no agent to read a list from yet: each installed type's
  // device sign-in is asked too, and rides the runtime entry for the type.
  const SIGN_IN_ASK = (type) => ['models', type, '--json', '--sign-in'];
  const signInModelsOf = (daemon, type) => daemon._cliModels[daemon._cliModelsKey(daemon._signInAgent(type))];

  it('_refreshCliModels asks the device sign-in of each installed type whose CLI can list', async () => {
    const { daemon, asked } = daemonListingModels([], agnListed);
    daemon._isPaired = () => true;
    daemon._runtimes = [
      { type: 'codex', installed: true, ready: true },
      { type: 'claude', installed: false, ready: false },
      { type: 'gemini', installed: true, ready: true },
    ];
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.deepEqual(asked, [SIGN_IN_ASK('codex')]);
    assert.deepEqual(signInModelsOf(daemon, 'codex').models, ACCOUNT_MODELS);

    // Fresh, so not asked again on the next pass.
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.equal(asked.length, 1);
  });

  it('_refreshCliModels asks no device sign-in on a device paired to no workspace', async () => {
    const { daemon, asked } = daemonListingModels([], agnListed);
    daemon._isPaired = () => false;
    daemon._runtimes = [{ type: 'codex', installed: true, ready: true }];
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.deepEqual(asked, []);
  });

  it('_refreshCliModels asks once for a type and the agents on its device sign-in', async () => {
    const { daemon, asked } = daemonListingModels([
      // Added from the workspace form on "sign in on the device".
      { name: 'marked', type: 'codex', env: { OPENAGENTS_AUTH_MODE: 'cli_login', LLM_MODEL: 'gpt-6-astra' } },
      // An older one with nothing of its own, on the sign-in all the same.
      { name: 'unmarked', type: 'codex', env: { CODEX_MODEL: 'gpt-6-sol' } },
    ], agnListed);
    daemon._isPaired = () => true;
    daemon._runtimes = [{ type: 'codex', installed: true, ready: true }];
    const roster = await withProcessEnvAsync(NO_CREDENTIALS, async () => {
      await daemon._refreshCliModels();
      return daemon._buildRoster({ workspace_slug: 'ws1' });
    });
    assert.deepEqual(asked, [['models', 'marked', '--json']]);
    assert.deepEqual(signInModelsOf(daemon, 'codex').models, ACCOUNT_MODELS);
    assert.deepEqual(roster.map((a) => a.cliModels), [ACCOUNT_MODELS, ACCOUNT_MODELS]);
  });

  it('_refreshCliModels forgets a type whose CLI is no longer installed', async () => {
    const { daemon, asked } = daemonListingModels([], agnListed);
    daemon._isPaired = () => true;
    daemon._runtimes = [{ type: 'codex', installed: false, ready: false }];
    daemon._cliModels[daemon._cliModelsKey(daemon._signInAgent('codex'))] = listedNow();
    await withProcessEnvAsync(NO_CREDENTIALS, () => daemon._refreshCliModels());
    assert.deepEqual(daemon._cliModels, {});
    assert.equal(asked.length, 0);
  });

  it('_heartbeatRuntimes puts each type sign-in list on its runtime entry', () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._browserLoginSupported = true;
    daemon._runtimes = [
      { type: 'codex', installed: true, ready: true },
      { type: 'claude', installed: true, ready: false },
      { type: 'pi', installed: true, ready: true },
      { type: 'gemini', installed: true, ready: true },
      { type: 'cursor', installed: false, ready: false },
      { type: 'opencode', installed: false, ready: false },
    ];
    daemon._cliModels[daemon._cliModelsKey(daemon._signInAgent('codex'))] = listedNow();
    const piModels = [{ id: 'openai/gpt-6.1-sol', label: 'gpt-6.1-sol (openai)' }];
    daemon._cliModels[daemon._cliModelsKey(daemon._signInAgent('pi'))] = { models: piModels, askedAt: Date.now() };
    assert.deepEqual(daemon._heartbeatRuntimes(), [
      { type: 'codex', installed: true, ready: true, loginCommand: 'agn login codex', ...(['linux', 'darwin', 'win32'].includes(process.platform) ? { browserLogin: true } : {}), cliModels: ACCOUNT_MODELS },
      // Not answered yet: the form keeps the catalog list.
      { type: 'claude', installed: true, ready: false, loginCommand: 'agn login claude', ...(['linux', 'darwin', 'win32'].includes(process.platform) ? { browserLogin: true } : {}), cliModels: null },
      { type: 'pi', installed: true, ready: true, loginCommand: 'agn login pi', cliModels: piModels },
      { type: 'gemini', installed: true, ready: true, loginCommand: 'agn login gemini' },
      { type: 'cursor', installed: false, ready: false, loginCommand: 'agn login cursor', ...(['linux', 'darwin', 'win32'].includes(process.platform) ? { browserLogin: true } : {}) },
      // A choice of accounts is named, so the workspace can ask which one.
      // On Windows only ChatGPT's runs without a terminal, so there is no choice.
      { type: 'opencode', installed: false, ready: false, loginCommand: 'agn login opencode', ...(['linux', 'darwin'].includes(process.platform) ? { browserLogin: true, browserLoginMethods: ['chatgpt', 'copilot'] } : process.platform === 'win32' ? { browserLogin: true } : {}) },
    ]);
    // The detection snapshot itself is left as it was.
    assert.equal(daemon._runtimes[0].cliModels, undefined);
  });

  it('_nodeHeartbeat sends the runtimes with their sign-in lists', async () => {
    await withPairings([P1], async () => {
      const daemon = heartbeatDaemon();
      daemon._browserLoginSupported = false;
      daemon._runtimes = [{ type: 'codex', installed: true, ready: true }];
      daemon._cliModels[daemon._cliModelsKey(daemon._signInAgent('codex'))] = listedNow();
      let sent = null;
      daemon._nodeClients.set('n1', { nodeHeartbeat: async (id, token, body) => { sent = body; return {}; } });
      await daemon._nodeHeartbeat();
      // Windows needs no `script`: its sign-in runs over pipes.
      assert.deepEqual(sent.runtimes, [{ type: 'codex', installed: true, ready: true, loginCommand: 'agn login codex', ...(process.platform === 'win32' ? { browserLogin: true } : {}), cliModels: ACCOUNT_MODELS }]);
    });
  });

  it('_refreshRuntimes asks a type sign-in again once its CLI was upgraded or signed in', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon.registry = { getCatalogSync: () => [{ name: 'codex' }, { name: 'claude' }] };
    daemon._isPaired = () => true;
    let detected = [
      { type: 'codex', installed: true, ready: true, version: '0.154.0', authStatus: 'ready', auth: { mode: 'subscription' } },
      { type: 'claude', installed: true, ready: true, version: '2.1.289', authStatus: 'ready', auth: { mode: 'subscription' } },
    ];
    const asked = [];
    daemon._runAgn = async (args) => {
      if (args[0] === 'runtimes') return { code: 0, stdout: JSON.stringify(detected), stderr: '' };
      asked.push(args);
      return agnListed();
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    await withProcessEnvAsync(NO_CREDENTIALS, async () => {
      // First detection: both are new.
      await daemon._refreshRuntimes();
      await settle();
      assert.deepEqual(asked, [SIGN_IN_ASK('codex'), SIGN_IN_ASK('claude')]);

      // Nothing changed: the hour holds.
      await daemon._refreshRuntimes();
      await settle();
      assert.equal(asked.length, 2);

      // Codex upgraded: asked again now, and its old list kept until then.
      detected = [{ ...detected[0], version: '0.160.0' }, detected[1]];
      daemon._runAgn = async (args) => {
        if (args[0] === 'runtimes') return { code: 0, stdout: JSON.stringify(detected), stderr: '' };
        asked.push(args);
        assert.deepEqual(signInModelsOf(daemon, 'codex').models, ACCOUNT_MODELS);
        return agnListed();
      };
      await daemon._refreshRuntimes();
      await settle();
      assert.deepEqual(asked.slice(2), [SIGN_IN_ASK('codex')]);
    });
  });

  // Stub node-config with a fixed pairing list, so the heartbeat tests don't
  // touch the developer's real ~/.openagents/node.json.
  function withPairings(pairings, body) {
    const ncPath = require.resolve('../src/node-config');
    const realNc = require.cache[ncPath];
    const cleared = [];
    require.cache[ncPath] = {
      id: ncPath,
      filename: ncPath,
      loaded: true,
      exports: {
        listPairings: () => pairings,
        deviceInfo: () => ({ hostname: 'h', os: 'linux', deviceType: 'server', launcherVersion: '0' }),
        clearPairing: (wsId) => { cleared.push(wsId); return {}; },
      },
    };
    return Promise.resolve(body(cleared)).finally(() => {
      if (realNc) require.cache[ncPath] = realNc; else delete require.cache[ncPath];
    });
  }

  const P1 = { node_id: 'n1', token: 't1', endpoint: 'https://ws1', workspace_id: 'w1', workspace_slug: 'ws1' };
  const P2 = { node_id: 'n2', token: 't2', endpoint: 'https://ws2', workspace_id: 'w2', workspace_slug: 'ws2' };

  function heartbeatDaemon() {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._buildFs = () => ({});
    daemon._runtimes = [];
    return daemon;
  }

  // The heartbeat is the only component that continuously learns the node was
  // removed (a 404 every 10s). It must clear node.json so the launcher stops
  // reporting a membership that's gone — but only on that definitive signal,
  // never on a transient blip that would unpair a device whose wifi flickered.
  it('_nodeHeartbeat clears the pairing when the workspace 404s the node', async () => {
    await withPairings([P1], async (cleared) => {
      const daemon = heartbeatDaemon();
      daemon._nodeClients.set('n1', {
        nodeHeartbeat: async () => { const e = new Error('Node not found'); e.status = 404; throw e; },
      });
      await daemon._nodeHeartbeat();
      assert.deepEqual(cleared, ['w1'], 'a 404 should clear that pairing');
      assert.equal(daemon._nodeClients.has('n1'), false, 'the stale client should be dropped');
    });
  });

  it('_nodeHeartbeat keeps the pairing on a transient (non-404) failure', async () => {
    await withPairings([P1], async (cleared) => {
      const daemon = heartbeatDaemon();
      const client = {
        nodeHeartbeat: async () => { const e = new Error('temporary'); e.status = 503; throw e; },
      };
      daemon._nodeClients.set('n1', client);
      await daemon._nodeHeartbeat();
      assert.deepEqual(cleared, [], 'a transient failure must not clear the pairing');
      assert.equal(daemon._nodeClients.get('n1'), client, 'the client is retained for retry');
    });
  });

  // Seen in the field: while the backend was unreachable, the hosting platform
  // answered every request with its own 404, and every pairing was cleared.
  it('_nodeHeartbeat keeps the pairing on a 404 the backend did not write', async () => {
    await withPairings([P1], async (cleared) => {
      const daemon = heartbeatDaemon();
      daemon._nodeClients.set('n1', {
        nodeHeartbeat: async () => { const e = new Error('Application not found'); e.status = 404; throw e; },
      });
      await daemon._nodeHeartbeat();
      assert.deepEqual(cleared, [], 'a platform 404 must not clear the pairing');
    });
  });

  // A device belongs to a node row in EVERY workspace it paired with, so all of
  // them must be reported to — one pairing does not displace another.
  it('_nodeHeartbeat reports to every paired workspace', async () => {
    await withPairings([P1, P2], async () => {
      const daemon = heartbeatDaemon();
      const seen = [];
      for (const [ws, node] of [['w1', 'n1'], ['w2', 'n2']]) {
        daemon._nodeClients.set(ws === 'w1' ? 'n1' : 'n2', {
          nodeHeartbeat: async (nodeId, token) => { seen.push([nodeId, token]); return {}; },
        });
        void node;
      }
      await daemon._nodeHeartbeat();
      assert.deepEqual(seen.sort(), [['n1', 't1'], ['n2', 't2']]);
    });
  });

  // One workspace being unreachable must not stop the others from reporting.
  it('_nodeHeartbeat keeps reporting to the other workspaces when one fails', async () => {
    await withPairings([P1, P2], async (cleared) => {
      const daemon = heartbeatDaemon();
      let reachedW2 = false;
      daemon._nodeClients.set('n1', {
        nodeHeartbeat: async () => { const e = new Error('Node not found'); e.status = 404; throw e; },
      });
      daemon._nodeClients.set('n2', {
        nodeHeartbeat: async () => { reachedW2 = true; return {}; },
      });
      await daemon._nodeHeartbeat();
      assert.equal(reachedW2, true, 'the healthy pairing still heartbeats');
      assert.deepEqual(cleared, ['w1'], 'only the 404ing pairing is cleared');
    });
  });

  // Each workspace only ever sees the agents bound to it (see _buildRoster).
  it('_nodeHeartbeat sends each workspace its own roster', async () => {
    await withPairings([P1, P2], async () => {
      const daemon = heartbeatDaemon();
      daemon._buildRoster = (n) => [{ name: `agent-for-${n.workspace_slug}` }];
      const rosters = {};
      for (const ws of ['w1', 'w2']) {
        daemon._nodeClients.set(ws === 'w1' ? 'n1' : 'n2', {
          nodeHeartbeat: async (_id, _tok, info) => { rosters[ws] = info.agents; return {}; },
        });
      }
      await daemon._nodeHeartbeat();
      assert.deepEqual(rosters.w1, [{ name: 'agent-for-ws1' }]);
      assert.deepEqual(rosters.w2, [{ name: 'agent-for-ws2' }]);
    });
  });

  it('_runNodeCommand publishes only a public key, decrypts locally, and never echoes secrets', async () => {
    const crypto = require('node:crypto');
    const { credentialContext, ALGORITHM } = require('../src/credential-envelope');
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const node = { node_id: 'n1', workspace_id: 'w1', workspace_slug: 'ws-slug', token: 'tok' };
    const reports = [];
    daemon._nodeClients.set('n1', { nodeCommandResult: async (_id, _tok, res) => reports.push(res) });
    daemon._probeAgent = async () => null;
    daemon._askCliModels = () => {};
    daemon._nodeHeartbeat = async () => {};
    daemon._runAgn = async (args) => {
      if (args[0] === 'create') config.addAgent({ name: args[1], type: 'claude' });
      return { code: 0, stdout: '', stderr: '' };
    };
    await daemon._runNodeCommand(node, { commandId: 'key', action: 'credential_key', args: {} });
    const key = reports[0].data;
    assert.equal(reports[0].ok, true);
    assert.equal(key.algorithm, ALGORITHM);
    assert.deepEqual(Object.keys(key).sort(), ['algorithm', 'keyId', 'publicKey']);
    const args = { name: 'sealed-coder', type: 'claude', workingDir: path.join(tmpDir, 'wd') };
    const aes = crypto.randomBytes(32), iv = crypto.randomBytes(12), expiresAt = Date.now() + 60000;
    const cipher = crypto.createCipheriv('aes-256-gcm', aes, iv);
    cipher.setAAD(Buffer.from(`${credentialContext('n1', 'create_agent', args)}\n${expiresAt}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ apiKey: 'sk-local-secret' })), cipher.final(), cipher.getAuthTag()]);
    const wrappedKey = crypto.publicEncrypt({ key: crypto.createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), type: 'spki', format: 'der' }), oaepHash: 'sha256' }, aes);
    const encryptedCredentials = { algorithm: ALGORITHM, keyId: key.keyId, expiresAt, iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), wrappedKey: wrappedKey.toString('base64') };
    await daemon._runNodeCommand(node, { commandId: 'create', action: 'create_agent', args: { ...args, encryptedCredentials } });
    assert.equal(reports[1].ok, true);
    assert.equal(config.getAgent(args.name).env.LLM_API_KEY, 'sk-local-secret');
    assert.equal(JSON.stringify(reports).includes('sk-local-secret'), false);
    await daemon._runNodeCommand(node, { commandId: 'tampered', action: 'create_agent', args: { ...args, name: 'other', encryptedCredentials } });
    assert.equal(reports[2].ok, false);
    assert.ok(!config.getAgent('other'));
    assert.equal(JSON.stringify(reports).includes('sk-local-secret'), false);
  });

  it('_runNodeCommand create_agent runs create+connect and reports ok', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const calls = [];
    daemon._runAgn = async (args) => {
      calls.push(args);
      if (args[0] === 'create') config.addAgent({ name: args[1], type: 'claude', env: { OPENAI_MODEL: 'gpt-old' } });
      return { code: 0, stdout: '', stderr: '' };
    };
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = { id, res }; } });
    const wd = path.join(tmpDir, 'wd');
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', workspace_slug: 'ws-slug', token: 'tok', endpoint: 'https://ws' },
      { commandId: 'c1', action: 'create_agent', args: { name: 'coder', type: 'claude', apiKey: 'sk-x', baseUrl: 'https://relay.example/v1', model: 'relay-model', workingDir: wd } },
    );

    assert.deepEqual(calls[0], ['create', 'coder', '--type', 'claude', '--install', '--path', wd]);
    // Claude signs in on its own, so the key stays on this agent: written to
    // claude.env it became the key of every signed-in claude agent too.
    assert.equal(calls.some((c) => c[0] === 'env'), false);
    // Bind by SLUG: the daemon knows which workspace the command came from,
    // so there is no token to pass and no /v1/token/resolve to fail.
    assert.deepEqual(calls[1], ['connect', 'coder', '--workspace', 'ws-slug', '--connection', 'n1']);
    assert.deepEqual(config.getAgent('coder').env, {
      LLM_API_KEY: 'sk-x',
      LLM_BASE_URL: 'https://relay.example/v1',
      LLM_MODEL: 'relay-model',
      ANTHROPIC_MODEL: 'relay-model',
    });
    assert.equal(reported.id, 'c1');
    assert.equal(reported.res.ok, true);
  });

  it('_runNodeCommand create_agent removes the agent it made when a later step fails', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const calls = [];
    daemon._runAgn = async (args) => {
      calls.push(args);
      if (args[0] === 'create') config.addAgent({ name: args[1], type: 'claude' });
      if (args[0] === 'remove') config.removeAgent(args[1]);
      if (args[0] === 'connect') return { code: 1, stdout: '', stderr: 'connect boom' };
      return { code: 0, stdout: '', stderr: '' };
    };
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', workspace_slug: 'ws-slug', token: 'tok', endpoint: 'https://ws' },
      { commandId: 'c5', action: 'create_agent', args: { name: 'coder', type: 'claude', workingDir: path.join(tmpDir, 'wd') } },
    );
    assert.equal(reported.ok, false);
    assert.match(reported.message, /connect boom/);
    assert.deepEqual(calls[calls.length - 1], ['remove', 'coder']);
    // A retry under the same name is no longer refused as "already exists".
    assert.equal(config.getAgent('coder'), null);
  });

  it('_runNodeCommand create_agent leaves an existing agent alone when the name is taken', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'deepseek', type: 'deepseek' });
    config.setAgentNetwork('deepseek', 'other-ws');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const calls = [];
    daemon._runAgn = async (args) => {
      calls.push(args);
      if (args[0] === 'create') return { code: 1, stdout: "Error: Agent 'deepseek' already exists\n", stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', workspace_slug: 'ws-slug', token: 'tok', endpoint: 'https://ws' },
      { commandId: 'c6', action: 'create_agent', args: { name: 'deepseek', type: 'deepseek', workingDir: path.join(tmpDir, 'wd') } },
    );
    assert.equal(reported.ok, false);
    assert.match(reported.message, /Agent 'deepseek' already exists/);
    assert.equal(calls.some((c) => c[0] === 'remove'), false);
    assert.equal(config.getAgent('deepseek').network, 'other-ws');
  });

  it('_runNodeCommand create_agent defaults to a managed working dir', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    const calls = [];
    daemon._runAgn = async (args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };
    daemon._nodeClients.set('n1', { nodeCommandResult: async () => {} });
    // Sandbox HOME so the managed folder is created under tmp, not the real home.
    const origHome = process.env.HOME;
    process.env.HOME = tmpDir;
    try {
      await daemon._runNodeCommand(
        { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws' },
        { commandId: 'c3', action: 'create_agent', args: { name: 'coder', type: 'claude' } },
      );
    } finally {
      if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    }
    // No workingDir given → --path to a managed folder under the launcher home.
    assert.equal(calls[0][5], '--path');
    assert.match(calls[0][6], /[\\/]\.openagents[\\/]agents[\\/]coder$/);
  });

  it('_refreshRuntimes parses child JSON into the roster', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon.registry = { getCatalogSync: () => [] };
    const runtimes = [{ type: 'claude', installed: true, ready: true, version: '1.0.0' }];
    daemon._runAgn = async (args) => {
      assert.deepEqual(args, ['runtimes', '--json']);
      return { code: 0, stdout: JSON.stringify(runtimes), stderr: '' };
    };
    await daemon._refreshRuntimes();
    assert.deepEqual(daemon._runtimes, runtimes);
  });

  it('_refreshRuntimes splits the catalog and keeps a slow group\'s last result', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    const types = ['a', 'b', 'c', 'd', 'e', 'f'];
    daemon.registry = { getCatalogSync: () => types.map((name) => ({ name })) };
    daemon._runtimes = [{ type: 'b', installed: true, ready: false }];
    const seen = [];
    daemon._runAgn = async (args, opts) => {
      assert.equal(args[2], '--types');
      assert.ok(opts.timeoutMs > 0);
      const group = args[3].split(',');
      seen.push(...group);
      // The group holding 'b' hangs and is cut off.
      if (group.includes('b')) return { code: 1, stdout: '', stderr: 'timed out', timedOut: true };
      return { code: 0, stdout: JSON.stringify(group.map((type) => ({ type, installed: false, ready: false }))), stderr: '' };
    };
    await daemon._refreshRuntimes();
    assert.deepEqual(seen.sort(), types);
    // Catalog order; 'b' from before, 'f' (same group, no earlier result) absent.
    assert.deepEqual(daemon._runtimes.map((rt) => rt.type), ['a', 'b', 'c', 'd', 'e']);
    assert.equal(daemon._runtimes[1].installed, true);
  });

  it('_refreshRuntimes joins a detection already running', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon.registry = { getCatalogSync: () => [{ name: 'a' }] };
    let runs = 0;
    daemon._runAgn = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 10));
      return { code: 0, stdout: JSON.stringify([{ type: 'a' }]), stderr: '' };
    };
    await Promise.all([daemon._refreshRuntimes(), daemon._refreshRuntimes()]);
    assert.equal(runs, 1);
  });
  it('_runNodeCommand detect_runtimes refreshes and reports ok', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    let refreshed = false;
    daemon._refreshRuntimes = async () => { refreshed = true; daemon._runtimes = [{ type: 'claude' }]; };
    daemon._nodeHeartbeat = async () => {};
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws' },
      { commandId: 'c4', action: 'detect_runtimes', args: {} },
    );
    assert.equal(refreshed, true);
    assert.equal(reported.ok, true);
  });

  it('_buildRoster includes model and workingDir', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'claude', path: '/home/ubuntu/proj', env: { LLM_MODEL: 'sonnet' } });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._processes = { coder: { state: 'running', type: 'claude' } };
    const roster = daemon._buildRoster({ workspace_slug: 'ws1' });
    assert.equal(roster[0].model, 'sonnet');
    assert.equal(roster[0].workingDir, '/home/ubuntu/proj');
  });

  it('saves Codex capability mode per agent and reports it without changing siblings', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coding', type: 'codex' });
    config.addAgent({ name: 'chat', type: 'codex', env: { CODEX_WIRE_API: 'chat' } });
    config.setAgentNetwork('coding', 'ws1');
    config.setAgentNetwork('chat', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._saveNodeAgentEnv('coding', 'codex', { codexWireApi: 'responses' });
    assert.equal(config.getAgent('coding').env.CODEX_WIRE_API, 'responses');
    assert.equal(config.getAgent('chat').env.CODEX_WIRE_API, 'chat');
    assert.deepEqual(daemon._buildRoster({ workspace_slug: 'ws1' }).map((a) => a.codexWireApi), ['responses', 'chat']);
    assert.throws(() => daemon._saveNodeAgentEnv('coding', 'codex', { codexWireApi: 'invalid' }), /Choose Responses/);
    assert.equal(config.getAgent('coding').env.CODEX_WIRE_API, 'responses');
  });

  it('_buildRoster hides agents connected to a different workspace', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'mine', type: 'claude' });
    config.setAgentNetwork('mine', 'ws1');
    config.addAgent({ name: 'foreign', type: 'claude' });
    config.setAgentNetwork('foreign', 'ws2');
    config.addAgent({ name: 'local-only', type: 'claude' }); // no network
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const roster = daemon._buildRoster({ workspace_slug: 'ws1' });
    assert.deepEqual(roster.map((a) => a.name), ['mine']);
  });

  it('_runNodeCommand configure_agent updates model then restarts', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'gemini', env: { OPENAI_MODEL: 'gpt-old', LLM_BASE_URL: 'https://old.example/v1' } });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const calls = [];
    daemon._runAgn = async (args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };
    // The restart happens in-process (NOT via `agn stop`/`agn start` —
    // a CLI round trip through daemon.cmd only to be read back here).
    const restarted = [];
    daemon.restartAgent = async (name) => { restarted.push(name); };
    // Stub the post-reconfigure background probe — the real one would write
    // ~/.openagents/probes.json and leak state into other tests.
    const probed = [];
    daemon._probeAgent = async (name) => { probed.push(name); return null; };
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
      { commandId: 'c9', action: 'configure_agent', args: { name: 'coder', type: 'gemini', model: 'gemini-2.5-flash', apiKey: 'sk-new', baseUrl: 'https://relay.example/v1' } },
    );
    // Sets the generic LLM_MODEL plus gemini's native GEMINI_MODEL on this
    // agent alone (gemini has a sign-in of its own, which other gemini agents
    // run on), then restarts.
    assert.equal(calls.some((c) => c[0] === 'env'), false);
    assert.deepEqual(config.getAgent('coder').env, {
      LLM_BASE_URL: 'https://relay.example/v1',
      LLM_API_KEY: 'sk-new',
      LLM_MODEL: 'gemini-2.5-flash',
      GEMINI_MODEL: 'gemini-2.5-flash',
    });
    assert.deepEqual(restarted, ['coder']);
    assert.equal(reported.ok, true);
  });

  /** Run configure_agent for real, with agn remove/create/connect/env stood in for. */
  async function configureFromWorkspace(config, daemon, args, env) {
    const calls = [];
    daemon._runAgn = async (a) => {
      calls.push(a);
      if (a[0] === 'env' && env) {
        const [key, ...value] = a[3].split('=');
        env.save(a[1], { ...env.load(a[1]), [key]: value.join('=') });
      }
      if (a[0] === 'remove') config.removeAgent(a[1]);
      if (a[0] === 'create') config.addAgent({ name: a[1], type: a[3], path: a[a.indexOf('--path') + 1] });
      if (a[0] === 'connect') config.setAgentNetwork(a[1], 'ws1');
      return { code: 0, stdout: '', stderr: '' };
    };
    daemon.restartAgent = async () => {};
    daemon._probeAgent = async () => null;
    daemon._askCliModels = () => {};
    let result = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (_id, _tok, res) => { result = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
      { commandId: 'c10', action: 'configure_agent', args },
    );
    assert.equal(result && result.ok, true, result && result.message);
    return calls;
  }

  it('configure_agent moving an agent to another folder keeps its own key, endpoint and model', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const own = { LLM_API_KEY: 'sk-relay-123456', LLM_BASE_URL: 'https://relay.example/v1', LLM_MODEL: 'relay-model', CODEX_WIRE_API: 'chat' };
    config.addAgent({ name: 'codex-key', type: 'codex', path: path.join(tmpDir, 'old'), env: own });
    config.setAgentNetwork('codex-key', 'ws1');
    // Only the folder changed: the form sends no key, and no model it did not change.
    const calls = await configureFromWorkspace(config, daemon, {
      name: 'codex-key', type: 'codex', workingDir: path.join(tmpDir, 'new'), currentWorkingDir: path.join(tmpDir, 'old'),
    });
    assert.deepEqual(calls.map((c) => c[0]), ['remove', 'create', 'connect']);
    assert.equal(config.getAgent('codex-key').path, path.join(tmpDir, 'new'));
    assert.deepEqual(config.getAgent('codex-key').env, own);
  });

  // CodeArts and Hermes keep their credentials on the agent.
  for (const [type, ownEnv, sent, keyVar, modelVar] of [
    ['codearts', { CODEARTS_CLI_AK: 'old-ak', CODEARTS_CLI_SK: 'old-sk', CODEARTS_MODEL: 'own-model' }, { CODEARTS_CLI_AK: 'new-ak', CODEARTS_CLI_SK: 'new-sk' }, 'CODEARTS_CLI_AK', 'CODEARTS_MODEL'],
    ['hermes', { LLM_API_KEY: 'sk-old-123456', LLM_MODEL: 'own-model' }, { LLM_API_KEY: 'sk-new-123456' }, 'LLM_API_KEY', 'LLM_MODEL'],
  ]) {
    for (const moved of [true, false]) {
      it(`configure_agent (${type}) ${moved ? 'moving an agent' : 'in place'} runs it on the credentials just sent, not an older copy of its own`, async () => {
        const config = new Config(tmpDir);
        const env = new EnvManager(tmpDir);
        const daemon = new Daemon(config, env, new Registry(tmpDir));
        config.addAgent({ name: 'x', type, path: path.join(tmpDir, 'old'), env: ownEnv });
        config.setAgentNetwork('x', 'ws1');
        await configureFromWorkspace(config, daemon, {
          name: 'x', type, config: sent,
          ...(moved ? { workingDir: path.join(tmpDir, 'new'), currentWorkingDir: path.join(tmpDir, 'old') } : {}),
        }, env);
        withProcessEnv(NO_CREDENTIALS, () => {
          const built = daemon._buildAgentEnv(config.getAgent('x'));
          assert.equal(built[keyVar], sent[keyVar]);
          assert.equal(built[modelVar], 'own-model');
        });
      });
    }
  }

  it('configure_agent keeps the agent\'s own credentials when saving the new ones fails', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const own = { LLM_API_KEY: 'sk-old-123456', LLM_BASE_URL: 'https://old.example/v1' };
    config.addAgent({ name: 'h', type: 'hermes', env: own });
    config.setAgentNetwork('h', 'ws1');
    daemon._runAgn = async () => ({ code: 0, stdout: '', stderr: '' });
    config.updateAgentEnv = () => { throw new Error('disk full'); };
    const restarted = [];
    daemon.restartAgent = async (name) => { restarted.push(name); };
    daemon._probeAgent = async () => null;
    daemon._askCliModels = () => {};
    let result = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (_id, _tok, res) => { result = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
      { commandId: 'c11', action: 'configure_agent', args: { name: 'h', type: 'hermes', config: { LLM_API_KEY: 'sk-new-123456', LLM_BASE_URL: 'https://new.example/v1' } } },
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /disk full/);
    assert.deepEqual(config.getAgent('h').env, own);
    assert.deepEqual(restarted, []);
  });

  it('configure_agent clearing the model drops one left in the type env too', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const daemon = new Daemon(config, env, new Registry(tmpDir));
    // Left there by an earlier version, which wrote workspace models to codex.env.
    env.save('codex', { LLM_MODEL: 'old-type-model' });
    config.addAgent({ name: 'codex-key', type: 'codex', env: { LLM_API_KEY: 'sk-relay-123456', LLM_MODEL: 'relay-model' } });
    config.setAgentNetwork('codex-key', 'ws1');
    await configureFromWorkspace(config, daemon, { name: 'codex-key', type: 'codex', model: '' });
    withProcessEnv(NO_CREDENTIALS, () => {
      const built = daemon._buildAgentEnv(config.getAgent('codex-key'));
      assert.equal(built.OPENAI_API_KEY, 'sk-relay-123456');
      assert.equal(built.CODEX_MODEL, undefined);
      assert.equal(built.LLM_MODEL, undefined);
    });
    // Picking a model again lifts that.
    await configureFromWorkspace(config, daemon, { name: 'codex-key', type: 'codex', model: 'relay-model-2' });
    withProcessEnv(NO_CREDENTIALS, () => {
      assert.equal(daemon._buildAgentEnv(config.getAgent('codex-key')).CODEX_MODEL, 'relay-model-2');
    });
  });

  it('_buildFs returns home, its subfolders, and filesystem roots', () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    const fsInfo = daemon._buildFs();
    assert.ok(typeof fsInfo.home === 'string' && fsInfo.home.length > 0);
    assert.ok(Array.isArray(fsInfo.dirs));
    assert.ok(Array.isArray(fsInfo.roots) && fsInfo.roots.length > 0);
  });

  it('filesystemRoots exposes every mounted Windows drive', () => {
    const mounted = new Set(['C:\\', 'D:\\', 'Z:\\']);
    assert.deepEqual(filesystemRoots('win32', (root) => mounted.has(root)), ['C:\\', 'D:\\', 'Z:\\']);
    assert.deepEqual(filesystemRoots('linux'), ['/']);
  });

  it('_listDir lists subfolders of a directory', () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    fs.mkdirSync(path.join(tmpDir, 'alpha'));
    fs.mkdirSync(path.join(tmpDir, 'beta'));
    fs.mkdirSync(path.join(tmpDir, '.hidden'));
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'x');
    const res = daemon._listDir(tmpDir);
    assert.deepEqual(res.dirs, ['alpha', 'beta']);
    assert.equal(res.path, tmpDir);
    assert.ok(res.parent);
  });

  it('_runNodeCommand list_dir returns folder data', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    fs.mkdirSync(path.join(tmpDir, 'proj'));
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws' },
      { commandId: 'cd', action: 'list_dir', args: { path: tmpDir } },
    );
    assert.equal(reported.ok, true);
    assert.deepEqual(reported.data.dirs, ['proj']);
  });

  /** Run a list_models command for `agent` with fetch stubbed; returns the report and requests. */
  async function listModelsFor(agent, respond) {
    const config = new Config(tmpDir);
    config.addAgent(agent);
    if (agent.name !== 'stranger') config.setAgentNetwork(agent.name, 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      requests.push({ url, headers: init.headers });
      return respond(url);
    };
    try {
      await daemon._runNodeCommand(
        { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
        { commandId: 'cm', action: 'list_models', args: { name: agent.name } },
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    return { reported, requests };
  }

  const jsonResponse = (status, body) => ({ status, text: async () => JSON.stringify(body) });

  it('_runNodeCommand list_models lists what the agent relay serves, with its own key', async () => {
    const { reported, requests } = await listModelsFor(
      { name: 'coder', type: 'codex', env: { LLM_BASE_URL: 'https://relay.example.com/v1', LLM_API_KEY: 'sk-relay-123456' } },
      () => jsonResponse(200, { data: [{ id: 'gpt-4o-mini' }, { id: 'deepseek-chat' }, { id: 'gpt-4o-mini' }] }),
    );
    assert.equal(requests[0].url, 'https://relay.example.com/v1/models');
    assert.equal(requests[0].headers.Authorization, 'Bearer sk-relay-123456');
    assert.equal(reported.ok, true);
    assert.deepEqual(reported.data.models.map((m) => m.id), ['deepseek-chat', 'gpt-4o-mini']);
    // The key is used for the request and never reported back.
    assert.ok(!JSON.stringify(reported).includes('sk-relay-123456'));
  });

  it('_runNodeCommand list_models speaks the Anthropic API for a Claude relay', async () => {
    const { reported, requests } = await listModelsFor(
      { name: 'coder', type: 'claude', env: { ANTHROPIC_BASE_URL: 'https://relay.example.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'tok-abc-123456' } },
      () => jsonResponse(200, { data: [{ id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' }] }),
    );
    assert.equal(requests[0].url, 'https://relay.example.com/anthropic/v1/models?limit=100');
    assert.equal(requests[0].headers.Authorization, 'Bearer tok-abc-123456');
    assert.deepEqual(reported.data.models, [{ id: 'claude-sonnet-5', label: 'Claude Sonnet 5' }]);
  });

  it('_runNodeCommand list_models reports the endpoint error', async () => {
    const { reported } = await listModelsFor(
      { name: 'coder', type: 'codex', env: { LLM_BASE_URL: 'https://relay.example.com/v1', LLM_API_KEY: 'sk-relay-123456' } },
      () => jsonResponse(401, { error: { message: 'invalid token' } }),
    );
    assert.equal(reported.ok, false);
    assert.equal(reported.message, 'HTTP 401: invalid token');
  });

  it('_runNodeCommand list_models refuses an agent of another workspace', async () => {
    const { reported, requests } = await listModelsFor(
      { name: 'stranger', type: 'codex', env: { LLM_BASE_URL: 'https://relay.example.com/v1', LLM_API_KEY: 'sk-relay-123456' } },
      () => jsonResponse(200, { data: [] }),
    );
    assert.equal(reported.ok, false);
    assert.equal(requests.length, 0);
  });

  it('_runNodeCommand list_models lists a typed endpoint before the agent exists', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { requests.push({ url, headers: init.headers }); return jsonResponse(200, { data: [{ id: 'qwen-max' }] }); };
    try {
      await daemon._runNodeCommand(
        { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
        { commandId: 'cm', action: 'list_models', args: { type: 'codex', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-typed-123456' } },
      );
    } finally { globalThis.fetch = realFetch; }
    assert.equal(requests[0].url, 'https://relay.example.com/v1/models');
    assert.equal(requests[0].headers.Authorization, 'Bearer sk-typed-123456');
    assert.deepEqual(reported.data.models.map((m) => m.id), ['qwen-max']);
    assert.ok(!JSON.stringify(reported).includes('sk-typed-123456'));
  });

  it('_runNodeCommand list_models tests a plain key against the agent default provider', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { requests.push({ url, headers: init.headers }); return jsonResponse(200, { data: [{ id: 'claude-sonnet-5' }] }); };
    try {
      await daemon._runNodeCommand(
        { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
        { commandId: 'cm', action: 'list_models', args: { type: 'claude', apiKey: 'sk-ant-123456' } },
      );
    } finally { globalThis.fetch = realFetch; }
    assert.equal(requests[0].url, 'https://api.anthropic.com/v1/models?limit=100');
    assert.equal(reported.ok, true);
  });

  // A Cursor key went to api.openai.com/v1/models like any other key and came
  // back "HTTP 401: Incorrect API key provided … platform.openai.com".
  it('_runNodeCommand list_models asks the Cursor CLI, never a model API, for a Cursor key', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    const keys = [];
    let typedEndpoint = 'unset';
    daemon._listCursorModels = async ({ apiKey, endpoint }) => { keys.push(apiKey); typedEndpoint = endpoint; return { models: [{ id: 'auto', label: 'Auto' }] }; };
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => { requests.push(url); return jsonResponse(401, {}); };
    try {
      await daemon._runNodeCommand(
        { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
        { commandId: 'cm', action: 'list_models', args: { type: 'cursor', baseUrl: 'https://relay.example.com/v1', apiKey: 'crsr_typed_123456' } },
      );
    } finally { globalThis.fetch = realFetch; }
    assert.equal(requests.length, 0);
    assert.deepEqual(keys, ['crsr_typed_123456']);
    // A typed endpoint is not used: the agent would never run on it.
    assert.equal(typedEndpoint, undefined);
    assert.equal(reported.ok, true);
    assert.deepEqual(reported.data.models, [{ id: 'auto', label: 'Auto' }]);
    assert.ok(!JSON.stringify(reported).includes('crsr_typed_123456'));
  });

  it('_runNodeCommand list_models lists a Cursor agent with its own key, and says why when it cannot', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'cu', type: 'cursor', env: { CURSOR_API_KEY: 'crsr_agent_123456' } });
    config.setAgentNetwork('cu', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    const keys = [];
    let seenEnv = null;
    daemon._listCursorModels = async ({ apiKey, agentEnv }) => { keys.push(apiKey); seenEnv = agentEnv; return { models: [], error: 'Cursor rejected this API key.' }; };
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
      { commandId: 'cm', action: 'list_models', args: { name: 'cu' } },
    );
    assert.deepEqual(keys, ['crsr_agent_123456']);
    // Its own settings travel with it (an endpoint, a proxy) — a key saved
    // under the old name as GROK_BUILD_API_KEY (Grok Build, formerly Cursor).
    assert.equal(seenEnv.GROK_BUILD_API_KEY, 'crsr_agent_123456');
    assert.equal(seenEnv.CURSOR_API_KEY, undefined);
    assert.equal(reported.ok, false);
    assert.equal(reported.message, 'Cursor rejected this API key.');
  });

  it('_listCursorModels runs the CLI without the daemon\'s own Cursor key, with the agent\'s settings', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    const probe = require('../src/probe');
    const realRun = probe.runCommand;
    const saved = { key: process.env.CURSOR_API_KEY, token: process.env.CURSOR_AUTH_TOKEN };
    process.env.CURSOR_API_KEY = 'crsr_stale_daemon_key';
    process.env.CURSOR_AUTH_TOKEN = 'stale-daemon-token';
    const { Installer } = require('../src/installer');
    const realWhich = Installer.prototype.which;
    Installer.prototype.which = () => '/opt/cursor/cursor-agent';
    let seen = null;
    probe.runCommand = async (cmd, args, opts) => { seen = opts.env; return { code: 0, stdout: 'Available models\n\nauto - Auto', stderr: '' }; };
    try {
      const signedIn = await daemon._listCursorModels({ agentEnv: { HTTPS_PROXY: 'http://proxy:8080' } });
      assert.deepEqual(signedIn.models, [{ id: 'auto', label: 'Auto' }]);
      assert.equal(seen.CURSOR_API_KEY, undefined);
      assert.equal(seen.CURSOR_AUTH_TOKEN, undefined);
      assert.equal(seen.HTTPS_PROXY, 'http://proxy:8080');
      await daemon._listCursorModels({ apiKey: 'crsr_typed' });
      assert.equal(seen.CURSOR_API_KEY, 'crsr_typed');
    } finally {
      probe.runCommand = realRun;
      Installer.prototype.which = realWhich;
      if (saved.key === undefined) delete process.env.CURSOR_API_KEY; else process.env.CURSOR_API_KEY = saved.key;
      if (saved.token === undefined) delete process.env.CURSOR_AUTH_TOKEN; else process.env.CURSOR_AUTH_TOKEN = saved.token;
    }
  });

  it('_runNodeCommand reports error when a step fails', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'claude' });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._runAgn = async () => ({ code: 1, stdout: '', stderr: 'boom' });
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
      { commandId: 'c2', action: 'remove_agent', args: { name: 'coder' } },
    );
    assert.equal(reported.ok, false);
    assert.match(reported.message, /boom/);
  });

  // A Stop clicked in the workspace used to go through `agn stop` → daemon.cmd
  // → the next 10s heartbeat, so the card sat at "running" for up to ~30s.
  it('_runNodeCommand stop_agent stops in-process and reports the new state at once', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'claude' });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._processes.coder = { state: 'running' };
    let ranAgn = false;
    daemon._runAgn = async () => { ranAgn = true; return { code: 0, stdout: '', stderr: '' }; };
    let releaseStop;
    const stopped = [];
    daemon.stopAgent = (name) => {
      stopped.push(name);
      daemon._processes[name].state = 'stopped';
      return new Promise((r) => { releaseStop = r; });
    };
    const beats = [];
    daemon._nodeHeartbeat = async () => { beats.push(daemon._processes.coder.state); };
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });

    const run = daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
      { commandId: 'c3', action: 'stop_agent', args: { name: 'coder' } },
    );
    // The workspace hears 'stopped' before the agent has finished exiting.
    assert.deepEqual(beats, ['stopped']);
    assert.equal(reported, null);
    releaseStop();
    await run;
    assert.equal(ranAgn, false, 'no `agn stop` round trip');
    assert.deepEqual(stopped, ['coder']);
    assert.equal(reported.ok, true);
    assert.equal(beats.length, 2);
  });

  it('_runNodeCommand start_agent leaves a running agent alone and starts a stopped one', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'coder', type: 'claude' });
    config.setAgentNetwork('coder', 'ws1');
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    const restarted = [];
    daemon.restartAgent = async (name) => { restarted.push(name); };
    daemon._nodeHeartbeat = async () => {};
    const reports = [];
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reports.push(res); } });
    const node = { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' };

    daemon._processes.coder = { state: 'running' };
    await daemon._runNodeCommand(node, { commandId: 'c4', action: 'start_agent', args: { name: 'coder' } });
    assert.deepEqual(restarted, []);

    daemon._processes.coder = { state: 'stopped' };
    await daemon._runNodeCommand(node, { commandId: 'c5', action: 'start_agent', args: { name: 'coder' } });
    assert.deepEqual(restarted, ['coder']);
    assert.deepEqual(reports.map((r) => r.ok), [true, true]);
  });

  it('_runNodeCommand refuses to act on an agent from another workspace', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'foreign', type: 'claude' });
    config.setAgentNetwork('foreign', 'ws2'); // belongs to another workspace
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    let ranAgn = false;
    daemon._runAgn = async () => { ranAgn = true; return { code: 0, stdout: '', stderr: '' }; };
    let reported = null;
    daemon._nodeClients.set('n1', { nodeCommandResult: async (id, tok, res) => { reported = res; } });
    await daemon._runNodeCommand(
      { node_id: 'n1', workspace_id: 'w1', token: 'tok', endpoint: 'https://ws', workspace_slug: 'ws1' },
      { commandId: 'cx', action: 'stop_agent', args: { name: 'foreign' } },
    );
    // The command must NOT run and must report a clear refusal.
    assert.equal(ranAgn, false);
    assert.equal(reported.ok, false);
    assert.match(reported.message, /not managed by this workspace/);
  });

  it('_getLaunchCommand returns null for unknown type', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    const cmd = daemon._getLaunchCommand({ name: 'test', type: 'nonexistent-xyz' });
    assert.equal(cmd, null);
  });

  it('_writeStatus creates status file', () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    daemon._writeStatus();
    assert.ok(fs.existsSync(config.statusFile));

    const status = JSON.parse(fs.readFileSync(config.statusFile, 'utf-8'));
    assert.ok(status.agents);
    assert.equal(status.pid, process.pid);
  });

  it('_processCommands handles stop command', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    // Create a fake process entry
    daemon._processes['test-agent'] = {
      state: 'running', proc: null, restarts: 0,
      type: 'openclaw', network: '(local)',
    };

    // Write stop command
    fs.writeFileSync(config.cmdFile, 'stop:test-agent\n', 'utf-8');
    daemon._processCommands();

    assert.ok(daemon._stoppedAgents.has('test-agent'));
  });

  it('_processCommands parses restart command', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'r-agent', type: 'openclaw', role: 'worker' });
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    daemon._processes['r-agent'] = {
      state: 'running', proc: null, restarts: 0,
      type: 'openclaw', network: '(local)',
    };

    // Stub restartAgent to verify it gets called without spawning
    let restarted = null;
    daemon.restartAgent = async (name) => { restarted = name; };

    fs.writeFileSync(config.cmdFile, 'restart:r-agent\n', 'utf-8');
    daemon._processCommands();

    assert.equal(restarted, 'r-agent');
  });

  it('detect command re-detects runtimes and reports them (OA-038)', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));

    const calls = [];
    daemon._refreshRuntimes = async () => { calls.push('detect'); };
    daemon._nodeHeartbeat = async () => { calls.push('heartbeat'); };

    fs.writeFileSync(config.cmdFile, 'detect\n', 'utf-8');
    daemon._processCommands();
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(calls, ['detect', 'heartbeat']);
  });

  it('start command is idempotent — skips restart when already running', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 's-agent', type: 'openclaw', role: 'worker' });
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));

    // Already running with a live adapter — a blind restart here would tear
    // down the joined workspace session and re-join, getting the first session
    // revoked (agent stops after "thinking..."). `start:` must NOT restart it.
    daemon._adapters['s-agent'] = { stop() {} };
    daemon._processes['s-agent'] = { state: 'running', proc: null, restarts: 0 };

    let restarted = null;
    daemon.restartAgent = async (name) => { restarted = name; };

    fs.writeFileSync(config.cmdFile, 'start:s-agent\n', 'utf-8');
    daemon._processCommands();

    assert.equal(restarted, null, 'start: must not restart an already-running agent');
  });

  it('start command launches the agent when it is not running', () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 's-agent', type: 'openclaw', role: 'worker' });
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));

    // No adapter and no live process → start: must (re)launch it.
    let restarted = null;
    daemon.restartAgent = async (name) => { restarted = name; };

    fs.writeFileSync(config.cmdFile, 'start:s-agent\n', 'utf-8');
    daemon._processCommands();

    assert.equal(restarted, 's-agent', 'start: must launch an agent that is not running');
  });

  it('heartbeat command sends a node heartbeat straight away', () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));

    let beats = 0;
    daemon._nodeHeartbeat = async () => { beats += 1; };

    fs.writeFileSync(config.cmdFile, 'heartbeat\n', 'utf-8');
    daemon._processCommands();

    assert.equal(beats, 1);
  });

  it('readDaemonPid returns null when no pid file', () => {
    assert.equal(Daemon.readDaemonPid(tmpDir), null);
  });

  it('readDaemonPid reads valid pid', () => {
    fs.writeFileSync(path.join(tmpDir, 'daemon.pid'), String(process.pid), 'utf-8');
    assert.equal(Daemon.readDaemonPid(tmpDir), process.pid);
  });

  it('readDaemonPid removes stale pid and status files', () => {
    const pidFile = path.join(tmpDir, 'daemon.pid');
    const statusFile = path.join(tmpDir, 'daemon.status.json');

    fs.writeFileSync(pidFile, '99999999', 'utf-8');
    fs.writeFileSync(statusFile, '{"agents":{}}', 'utf-8');

    assert.equal(Daemon.readDaemonPid(tmpDir), null);
    assert.equal(fs.existsSync(pidFile), false);
    assert.equal(fs.existsSync(statusFile), false);
  });

  it('_reload is serialized (concurrent calls queue)', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    // Track how many times _reloadUnsafe actually runs concurrently vs. serially.
    const order = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    daemon._reloadUnsafe = async () => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      order.push('start');
      await new Promise((r) => setTimeout(r, 30));
      order.push('end');
      inFlight--;
    };

    // Fire 3 reloads concurrently; they should all run (each sees the config
    // might have changed) but never overlap.
    await Promise.all([daemon._reload(), daemon._reload(), daemon._reload()]);

    assert.equal(maxConcurrent, 1, '_reloadUnsafe must never run concurrently');
    // 3 start/end pairs, always alternating
    assert.equal(order.length, 6);
    for (let i = 0; i < order.length; i += 2) {
      assert.equal(order[i], 'start');
      assert.equal(order[i + 1], 'end');
    }
  });

  // Field report 2026-11-13: an agent added from the workspace answered its
  // first message with "No response generated (exit code 143)" and two "Task
  // interrupted — daemon restarting". `agn connect` saves the workspace to
  // daemon.yaml AND sends restart:<name>; the restart launched the agent, then
  // the config watch's reload compared against its own stale record (no
  // workspace yet), saw a change, and restarted it again a second later.
  it('a reload after restartAgent does not restart the agent a second time', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    // As create_agent leaves it before `agn connect`: on the device, and
    // already seen by a reload, but not in a workspace yet.
    config.addAgent({ name: 'elven-claude', type: 'claude', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    daemon._cachedAgentNames = new Set(['elven-claude']);
    daemon._cachedAgentConfigs = { 'elven-claude': daemon._agentConfigFingerprint(config.getAgent('elven-claude')) };

    const events = [];
    daemon.stopAgent = async (name) => { events.push(`stop ${name}`); };
    daemon._launchAgent = (agent) => { events.push(`launch ${agent.name} → ${agent.network || '(local)'}`); };
    daemon._ensureAdapterCleared = async () => {};

    // `agn connect`: the workspace is saved, then restart:<name> is processed…
    config.updateAgent('elven-claude', { network: 'ws1', node_id: 'node-1' });
    await daemon.restartAgent('elven-claude');
    // …and the config watch's reload of the same write lands a second later.
    await daemon._reload();

    assert.deepEqual(events, ['stop elven-claude', 'launch elven-claude → ws1']);
  });

  it('a reload still restarts an agent whose config changed after restartAgent', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    config.addAgent({ name: 'a1', type: 'claude', env: {} });
    config.updateAgent('a1', { network: 'ws1' });
    daemon._cachedAgentNames = new Set();
    daemon._cachedAgentConfigs = {};

    const events = [];
    daemon.stopAgent = async (name) => { events.push(`stop ${name}`); };
    daemon._launchAgent = (agent) => { events.push(`launch ${agent.name} ${JSON.stringify(agent.env || {})}`); };
    daemon._ensureAdapterCleared = async () => {};

    await daemon.restartAgent('a1');
    config.updateAgentEnv('a1', { LLM_MODEL: 'opus' });
    await daemon._reload();

    assert.deepEqual(events, [
      'stop a1', 'launch a1 {}',
      'stop a1', 'launch a1 {"LLM_MODEL":"opus"}',
    ]);
  });

  // The same write, the other way round: the config watch's reload is
  // already restarting the agent when restart:<name> is processed.
  function mkLifecycleDaemon(name) {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    config.addAgent({ name, type: 'claude', env: { OPENAGENTS_AUTH_MODE: 'cli_login' } });
    daemon._cachedAgentNames = new Set([name]);
    daemon._cachedAgentConfigs = { [name]: daemon._agentConfigFingerprint(config.getAgent(name)) };
    const events = [];
    let release;
    daemon.stopGate = new Promise((r) => { release = r; });
    daemon.releaseStop = release;
    daemon.stopAgent = async (n) => {
      events.push(`stop ${n}`);
      await daemon.stopGate;
      delete daemon._adapters[n];
    };
    daemon._launchAgent = (agent) => {
      events.push(`launch ${agent.name} → ${agent.network || '(local)'}`);
      daemon._adapters[agent.name] = {};
    };
    daemon._ensureAdapterCleared = async () => {};
    return { config, daemon, events };
  }

  it('a restart that arrives while a reload restarts the agent does not restart it again', async () => {
    const { config, daemon, events } = mkLifecycleDaemon('elven-claude');
    config.updateAgent('elven-claude', { network: 'ws1', node_id: 'node-1' });

    const reload = daemon._reload();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(events, ['stop elven-claude']);
    const restart = daemon.restartAgent('elven-claude');
    daemon.releaseStop();
    await Promise.all([reload, restart]);

    assert.deepEqual(events, ['stop elven-claude', 'launch elven-claude → ws1']);
  });

  it('a reload that arrives while restartAgent is stopping the agent waits for it', async () => {
    const { config, daemon, events } = mkLifecycleDaemon('elven-claude');
    config.updateAgent('elven-claude', { network: 'ws1', node_id: 'node-1' });

    const restart = daemon.restartAgent('elven-claude');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(events, ['stop elven-claude']);
    const reload = daemon._reload();
    daemon.releaseStop();
    await Promise.all([reload, restart]);

    assert.deepEqual(events, ['stop elven-claude', 'launch elven-claude → ws1']);
  });

  // Review of the second fix: the reload's fingerprint leaves out path and
  // node_id, so a restart for a changed path was taken as already served.
  for (const [field, value] of [['path', '/new/dir'], ['node_id', 'node-2']]) {
    it(`a restart for a ${field} change made while a reload ran is not skipped`, async () => {
      const { config, daemon, events } = mkLifecycleDaemon('a1');
      daemon._launchAgent = (agent) => {
        events.push(`launch ${agent.name} ${agent[field] || '-'}`);
        daemon._adapters[agent.name] = {};
      };
      config.updateAgent('a1', { network: 'ws1' });

      const reload = daemon._reload();
      await new Promise((r) => setImmediate(r));
      config.updateAgent('a1', { [field]: value });
      const restart = daemon.restartAgent('a1');
      daemon.releaseStop();
      await Promise.all([reload, restart]);

      assert.deepEqual(events.slice(-1), [`launch a1 ${value}`]);
    });
  }

  it('an explicit restart after a reload has finished still restarts', async () => {
    const { config, daemon, events } = mkLifecycleDaemon('a1');
    daemon.releaseStop();
    config.updateAgent('a1', { network: 'ws1' });
    await daemon._reload();
    await daemon.restartAgent('a1');

    assert.deepEqual(events, ['stop a1', 'launch a1 → ws1', 'stop a1', 'launch a1 → ws1']);
  });

  it('finishes a stale create reload before restarting the connected agent', async () => {
    const config = new Config(tmpDir);
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    let agent = { name: 'codex-2', type: 'codex' };
    config.load = () => {};
    config.getAgents = () => [{ ...agent }];
    // The reload takes its agents from one read() of the file.
    config.read = () => ({ ok: true, complete: true, config: { version: 2, agents: [{ ...agent }], networks: [] }, error: null });
    config.getAgent = () => ({ ...agent });
    const launches = [];
    daemon._launchAgent = (cfg) => { launches.push(cfg.network || '(local)'); };
    daemon.stopAgent = async () => {};
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    let entered;
    const enteredReload = new Promise(resolve => { entered = resolve; });
    daemon._ensureAdapterCleared = async () => { entered(); await waiting; };
    const reload = daemon._reload();
    await enteredReload;
    agent = { ...agent, network: 'workspace' };
    const restart = daemon.restartAgent('codex-2');
    await Promise.resolve();
    release();
    await Promise.all([reload, restart]);
    assert.deepEqual(launches, ['(local)', 'workspace']);
  });

  it('_ensureAdapterCleared force-releases stuck adapter', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    let stopped = false;
    daemon._adapters['stuck'] = {
      stop: () => { stopped = true; },
    };
    // Override _sleep to make the test fast (returns immediately)
    daemon._sleep = () => Promise.resolve();

    await daemon._ensureAdapterCleared('stuck');

    assert.equal(stopped, true, 'adapter.stop() must be called when slot is stuck');
    assert.equal(daemon._adapters['stuck'], undefined, 'stuck adapter slot must be cleared');
  });

  it('_ensureAdapterCleared returns quickly when slot is already free', async () => {
    const config = new Config(tmpDir);
    const env = new EnvManager(tmpDir);
    const reg = new Registry(tmpDir);
    const daemon = new Daemon(config, env, reg);

    // No adapter in the slot
    const t0 = Date.now();
    await daemon._ensureAdapterCleared('nonexistent');
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 100, `should return immediately, took ${elapsed}ms`);
  });
});

// Regression guard for the orphaned-daemon bug: a live daemon whose pid only
// survives in the status file (stale/clobbered pid file) must still be seen by
// `agn status` and killed by `agn down`, instead of being reported "stopped"
// and left running to block every subsequent `agn up`.
describe('Daemon pid resolution (dual-source)', () => {
  const { spawn } = require('node:child_process');

  // A child we can control: it ignores nothing, so SIGTERM terminates it.
  function spawnDummy() {
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
  }
  // Kill a child and wait until it is fully reaped, so process.kill(pid, 0)
  // reports ESRCH (a reaped pid is genuinely dead, not a zombie).
  function killAndReap(proc) {
    return new Promise((resolve) => {
      proc.once('exit', resolve);
      try { proc.kill('SIGKILL'); } catch { resolve(); }
    });
  }

  it('stopDaemon kills the live daemon from the status file when the pid file is stale', async () => {
    const dead = spawnDummy();
    const deadPid = dead.pid;
    await killAndReap(dead); // deadPid is now a genuinely dead pid

    const live = spawnDummy();
    const livePid = live.pid;
    const liveExited = new Promise((r) => live.once('exit', r));

    fs.writeFileSync(path.join(tmpDir, 'daemon.pid'), String(deadPid), 'utf-8');
    fs.writeFileSync(
      path.join(tmpDir, 'daemon.status.json'),
      JSON.stringify({ pid: livePid, agents: {} }),
      'utf-8',
    );

    try {
      const result = Daemon.stopDaemon(tmpDir);
      await liveExited;
      assert.equal(result, true);
      assert.equal(Daemon._isAlive(livePid), false, 'live daemon should have been killed');
      assert.ok(!fs.existsSync(path.join(tmpDir, 'daemon.pid')), 'pid file should be cleaned');
      assert.ok(!fs.existsSync(path.join(tmpDir, 'daemon.status.json')), 'status file should be cleaned');
    } finally {
      if (Daemon._isAlive(livePid)) await killAndReap(live);
    }
  });

  it('readDaemonPid falls back to the status file when the pid file is stale', async () => {
    const dead = spawnDummy();
    const deadPid = dead.pid;
    await killAndReap(dead);

    const live = spawnDummy();
    const livePid = live.pid;

    fs.writeFileSync(path.join(tmpDir, 'daemon.pid'), String(deadPid), 'utf-8');
    fs.writeFileSync(
      path.join(tmpDir, 'daemon.status.json'),
      JSON.stringify({ pid: livePid, agents: {} }),
      'utf-8',
    );

    try {
      assert.equal(Daemon.readDaemonPid(tmpDir), livePid);
    } finally {
      await killAndReap(live);
    }
  });

  it('readDaemonPid returns null and cleans up when nothing is alive', async () => {
    const dead = spawnDummy();
    const deadPid = dead.pid;
    await killAndReap(dead);

    fs.writeFileSync(path.join(tmpDir, 'daemon.pid'), String(deadPid), 'utf-8');
    assert.equal(Daemon.readDaemonPid(tmpDir), null);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'daemon.pid')), 'stale pid file should be cleaned');
  });
});

describe('Daemon._probeAgent — the child reads daemon.yaml mid-save', () => {
  it('asks once more when the child finds no agent this daemon has', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'luna', type: 'codex' });
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._saveProbes = () => {};
    const answers = [
      { type: 'luna', ok: false, code: 'unknown_type', message: "No agent named 'luna' on this device" },
      { type: 'codex', ok: true, code: 'ok', message: 'Responded' },
    ];
    let runs = 0;
    daemon._runAgn = async () => ({ code: 0, stdout: JSON.stringify(answers[runs++]), stderr: '' });
    const result = await daemon._probeAgent('luna');
    assert.equal(runs, 2);
    assert.equal(result.code, 'ok');
    assert.equal(result.agent, 'luna');
  });
});

describe('Daemon._adapterLoop — a start that is stopped or restarted while preflight runs', () => {
  const adapters = require('../src/adapters');
  let realCreate;
  beforeEach(() => { realCreate = adapters.createAdapter; });
  afterEach(() => { adapters.createAdapter = realCreate; });

  /** An adapter whose preflight answers only when the test says so. */
  function pendingAdapter() {
    let answer;
    let fail;
    const adapter = {
      runs: 0,
      preflight: () => new Promise((resolve, reject) => { answer = resolve; fail = reject; }),
      run: async () => { adapter.runs += 1; },
      stop() {},
    };
    adapters.createAdapter = () => adapter;
    return { adapter, answer: (pf) => answer(pf), fail: (e) => fail(e) };
  }

  function start(daemon, name) {
    const info = { state: 'starting' };
    daemon._processes[name] = info;
    const loop = daemon._adapterLoop(name, { name, type: 'deepseek' }, info, { slug: 'ws', token: 't' });
    return { info, loop };
  }

  function makeDaemon() {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._writeStatus = () => {};
    daemon._log = () => {};
    return daemon;
  }

  it('does not run an agent stopped while its preflight was pending', async () => {
    const daemon = makeDaemon();
    const { adapter, answer } = pendingAdapter();
    const { loop } = start(daemon, 'ds');
    await new Promise((r) => setImmediate(r));
    daemon._stoppedAgents.add('ds');
    answer({ ok: true });
    await loop;
    assert.equal(adapter.runs, 0);
    assert.equal(daemon._adapters.ds, undefined);
  });

  it('leaves a restart to the new start instead of running the old one too', async () => {
    const daemon = makeDaemon();
    const { adapter, answer } = pendingAdapter();
    const { loop } = start(daemon, 'ds');
    await new Promise((r) => setImmediate(r));
    daemon._processes.ds = { state: 'starting' }; // what _launchAgent does on restart
    answer({ ok: true });
    await loop;
    assert.equal(adapter.runs, 0);
  });

  // Review of 455f9e769: a preflight that threw went through the catch and
  // straight on to run().
  it('does not run an agent stopped while its preflight was pending and then threw', async () => {
    const daemon = makeDaemon();
    const { adapter, fail } = pendingAdapter();
    const { loop } = start(daemon, 'ds');
    await new Promise((r) => setImmediate(r));
    daemon._stoppedAgents.add('ds');
    fail(new Error('compose crashed'));
    await loop;
    assert.equal(adapter.runs, 0);
    assert.equal(daemon._adapters.ds, undefined);
  });

  it('does not run the old start of a restart whose preflight threw', async () => {
    const daemon = makeDaemon();
    const { adapter, fail } = pendingAdapter();
    const { loop } = start(daemon, 'ds');
    await new Promise((r) => setImmediate(r));
    daemon._processes.ds = { state: 'starting' };
    fail(new Error('compose crashed'));
    await loop;
    assert.equal(adapter.runs, 0);
  });

  it('does not run during shutdown when preflight threw', async () => {
    const daemon = makeDaemon();
    const { adapter, fail } = pendingAdapter();
    const { loop } = start(daemon, 'ds');
    await new Promise((r) => setImmediate(r));
    daemon._shuttingDown = true;
    fail(new Error('compose crashed'));
    await loop;
    assert.equal(adapter.runs, 0);
  });

  it('still runs a start whose preflight threw when nobody interrupted it', async () => {
    const daemon = makeDaemon();
    const { adapter, fail } = pendingAdapter();
    const { loop } = start(daemon, 'ds');
    fail(new Error('compose crashed'));
    await loop;
    assert.equal(adapter.runs, 1);
  });

  it('runs a start nobody interrupted', async () => {
    const daemon = makeDaemon();
    const { adapter, answer } = pendingAdapter();
    const { loop } = start(daemon, 'ds');
    answer({ ok: true });
    await loop;
    assert.equal(adapter.runs, 1);
  });

  // Review: a start during a background update of its CLI asked the
  // half-replaced CLI its version in preflight.
  it('runs preflight only after an update of its CLI under way has ended', async () => {
    const daemon = makeDaemon();
    let preflights = 0;
    const adapter = { runs: 0, preflight: () => { preflights += 1; return { ok: true }; }, run: async () => { adapter.runs += 1; }, stop() {} };
    adapters.createAdapter = () => adapter;
    let finish;
    daemon._runtimeUpgrades.set('deepseek', { job: new Promise((r) => { finish = r; }), wanted: { from: '1', to: '2' } });
    const { loop } = start(daemon, 'ds');
    await new Promise((r) => setImmediate(r));
    assert.equal(preflights, 0);
    daemon._runtimeUpgrades.delete('deepseek');
    finish(true);
    await loop;
    assert.equal(preflights, 1);
    assert.equal(adapter.runs, 1);
  });
});

describe('Daemon._repairRuntime', () => {
  const { Installer } = require('../src/installer');
  let realInstall;
  beforeEach(() => { realInstall = Installer.prototype.installStreaming; });
  afterEach(() => { Installer.prototype.installStreaming = realInstall; });

  function makeDaemon() {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._writeStatus = () => {};
    daemon._log = () => {};
    return daemon;
  }

  /** An adapter that refuses its runtime until the reinstall has run. */
  function staleAdapter(state) {
    return {
      forgotten: 0,
      forgetRuntime() { this.forgotten += 1; },
      preflight() {
        return state.installed
          ? { ok: true }
          : { ok: false, reason: 'version_incompatible', message: 'dsh 0.1.0-rc.6 is not supported', repairable: true };
      },
    };
  }

  it('installs the supported version once for agents starting together, then preflights again', async () => {
    const state = { installed: false };
    let installs = 0;
    Installer.prototype.installStreaming = async function (type) {
      installs += 1;
      assert.equal(type, 'deepseek');
      await new Promise((r) => setTimeout(r, 20));
      state.installed = true;
      return { success: true };
    };
    const daemon = makeDaemon();
    const a = staleAdapter(state);
    const b = staleAdapter(state);
    const infoA = { state: 'error', lastError: 'old', errorReason: 'version_incompatible' };
    const pf = { ok: false, repairable: true, message: 'stale' };
    const [ra, rb] = await Promise.all([
      daemon._repairRuntime('a', 'deepseek', a, infoA, pf),
      daemon._repairRuntime('b', 'deepseek', b, { state: 'starting' }, pf),
    ]);
    assert.equal(installs, 1);
    assert.deepEqual(ra, { ok: true });
    assert.deepEqual(rb, { ok: true });
    assert.equal(a.forgotten, 1);
    assert.equal(infoA.lastError, null);
    assert.equal(daemon._runtimeRepairs.size, 0);
  });

  it('tests again the agents whose connection test said the version was wrong', async () => {
    const state = { installed: false };
    Installer.prototype.installStreaming = async () => { state.installed = true; return { success: true }; };
    const config = new Config(tmpDir);
    config.addAgent({ name: 'ds1', type: 'deepseek' });
    config.addAgent({ name: 'ds2', type: 'deepseek' });
    config.addAgent({ name: 'cx', type: 'codex' });
    const daemon = makeDaemon();
    daemon.config = config;
    daemon._probes = {
      ds1: { code: 'version_incompatible' },
      ds2: { code: 'ok' },
      cx: { code: 'version_incompatible' },
    };
    const probed = [];
    daemon._probeAgent = async (name) => { probed.push(name); };
    let beats = 0;
    daemon._nodeHeartbeat = () => { beats += 1; };
    await daemon._repairRuntime('ds1', 'deepseek', staleAdapter(state), { state: 'starting' }, { ok: false });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(probed, ['ds1']);
    assert.equal(beats, 1);
  });

  it('keeps the original reason when the install fails', async () => {
    Installer.prototype.installStreaming = async () => { throw new Error('Install failed with exit code 1'); };
    const daemon = makeDaemon();
    const adapter = staleAdapter({ installed: false });
    const result = await daemon._repairRuntime('a', 'deepseek', adapter, { state: 'starting' }, { ok: false });
    assert.equal(result, null);
    assert.equal(adapter.forgotten, 0);
    assert.equal(daemon._runtimeRepairs.size, 0);
  });
});

describe('Daemon._upgradeRuntimeInBackground', () => {
  const { Installer } = require('../src/installer');
  let realInstall;
  beforeEach(() => { realInstall = Installer.prototype.installStreaming; });
  afterEach(() => { Installer.prototype.installStreaming = realInstall; });

  function makeDaemon() {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._writeStatus = () => {};
    daemon._log = () => {};
    return daemon;
  }

  /** An OpenCode-like adapter whose launcher install is older than the pin. */
  function oldAdapter(wanted = { from: '1.17.11', to: '1.19.6' }) {
    return {
      held: [],
      runtimeUpgrade() { return wanted; },
      holdForRuntimeUpgrade(job, w) { this.held.push({ job, w }); },
    };
  }

  it('updates once for agents starting together and hands each the same job', async () => {
    let installs = 0;
    Installer.prototype.installStreaming = async (type) => {
      installs += 1;
      assert.equal(type, 'opencode');
      await new Promise((r) => setTimeout(r, 20));
      return { success: true };
    };
    const daemon = makeDaemon();
    const a = oldAdapter();
    const b = oldAdapter();
    const ja = daemon._upgradeRuntimeInBackground('a', 'opencode', a);
    const jb = daemon._upgradeRuntimeInBackground('b', 'opencode', b);
    assert.strictEqual(ja, jb);
    assert.equal(a.held.length, 1);
    assert.equal(b.held.length, 1);
    assert.equal(await ja, true);
    assert.equal(installs, 1);
    assert.equal(daemon._runtimeUpgrades.size, 0);
  });

  it('holds an agent that starts during the update even when its own version check came back empty', async () => {
    let finish;
    Installer.prototype.installStreaming = () => new Promise((r) => { finish = r; });
    const daemon = makeDaemon();
    const job = daemon._upgradeRuntimeInBackground('a', 'opencode', oldAdapter());
    const late = oldAdapter(null); // `opencode --version` failed mid-install
    assert.strictEqual(daemon._upgradeRuntimeInBackground('b', 'opencode', late), job);
    assert.equal(late.held.length, 1);
    assert.deepEqual(late.held[0].w, { from: '1.17.11', to: '1.19.6' });
    finish({ success: true });
    assert.equal(await job, true);
  });

  it('does nothing for an adapter that needs no update, or has no such hook', () => {
    Installer.prototype.installStreaming = async () => { throw new Error('must not install'); };
    const daemon = makeDaemon();
    assert.equal(daemon._upgradeRuntimeInBackground('a', 'opencode', oldAdapter(null)), null);
    assert.equal(daemon._upgradeRuntimeInBackground('b', 'claude', {}), null);
    assert.equal(daemon._runtimeUpgrades.size, 0);
  });

  it('keeps the old version when an update fails, and tries again an hour later', async () => {
    let installs = 0;
    Installer.prototype.installStreaming = async () => { installs += 1; throw new Error('EBUSY: resource busy or locked'); };
    const daemon = makeDaemon();
    assert.equal(await daemon._upgradeRuntimeInBackground('a', 'opencode', oldAdapter()), false);
    const later = oldAdapter();
    assert.equal(daemon._upgradeRuntimeInBackground('a', 'opencode', later), null);
    assert.equal(later.held.length, 0, 'a restart does not wait on an update that is not running');
    assert.equal(installs, 1);

    daemon._runtimeUpgradeFailedAt.set('opencode', Date.now() - 61 * 60 * 1000);
    Installer.prototype.installStreaming = async () => { installs += 1; return { success: true }; };
    assert.equal(await daemon._upgradeRuntimeInBackground('a', 'opencode', oldAdapter()), true);
    assert.equal(installs, 2);
    assert.equal(daemon._runtimeUpgradeFailedAt.has('opencode'), false);
  });

  it('runs a connection test only after an update of its CLI under way has ended', async () => {
    const config = new Config(tmpDir);
    config.addAgent({ name: 'oc-probe', type: 'opencode' });
    const daemon = makeDaemon();
    daemon.config = config;
    let finish;
    daemon._runtimeUpgrades.set('opencode', { job: new Promise((r) => { finish = r; }), wanted: {} });
    const ran = [];
    daemon._runAgn = async (args) => { ran.push(args[1]); return { code: 0, stdout: JSON.stringify({ ok: true, code: 'ok', type: 'opencode' }), stderr: '' }; };
    daemon._nodeHeartbeat = () => {};
    const probe = daemon._probeAgent('oc-probe');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(ran, []);
    daemon._runtimeUpgrades.delete('opencode');
    finish(true);
    await probe;
    assert.deepEqual(ran, ['oc-probe']);
  });

  it('tests again the agents of that type whose connection test failed', async () => {
    Installer.prototype.installStreaming = async () => ({ success: true });
    const config = new Config(tmpDir);
    config.addAgent({ name: 'oc1', type: 'opencode' });
    config.addAgent({ name: 'oc2', type: 'opencode' });
    config.addAgent({ name: 'cx', type: 'codex' });
    const daemon = makeDaemon();
    daemon.config = config;
    config.addAgent({ name: 'oc3', type: 'opencode' });
    daemon._probes = {
      oc1: { ok: false, code: 'service_unavailable' },
      oc2: { ok: true, code: 'ok' },
      oc3: { ok: false, code: 'missing_api_key' },
      cx: { ok: false, code: 'service_unavailable' },
    };
    const probed = [];
    daemon._probeAgent = async (name) => { probed.push(name); };
    daemon._nodeHeartbeat = () => {};
    await daemon._upgradeRuntimeInBackground('oc1', 'opencode', oldAdapter());
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(probed, ['oc1']);
  });
});

describe('Daemon — probe sweep for agents whose setup is unfinished', () => {
  const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

  function setup(probes) {
    const config = new Config(tmpDir);
    for (const name of Object.keys(probes)) config.addAgent({ name, type: name.split('-')[0] });
    const daemon = new Daemon(config, new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._probes = probes;
    const probed = [];
    daemon._probeAgent = async (name) => { probed.push(name); return null; };
    daemon._nodeHeartbeat = () => {};
    return { daemon, probed };
  }

  it('re-runs a working agent and an unfinished setup daily, a failing one hourly', async () => {
    const { daemon, probed } = setup({
      // Passed two hours ago: another test would only spend the user's tokens.
      'claude-fine': { ok: true, code: 'ok', at: hoursAgo(2) },
      'codex-fine': { ok: true, code: 'ok', at: hoursAgo(25) },
      'codex-down': { ok: false, code: 'network', failures: 1, at: hoursAgo(2) },
      'claude-nologin': { ok: false, code: 'not_logged_in', at: hoursAgo(2) },
      'openclaw-nokey': { ok: false, code: 'not_ready', at: hoursAgo(25) },
    });
    await daemon._probeConfiguredAgents(3600 * 1000);
    assert.deepEqual(probed, ['codex-fine', 'codex-down', 'openclaw-nokey']);
  });

  it('re-runs a failure only the user can fix daily, not hourly', async () => {
    const { daemon, probed } = setup({
      'claude-expired': { ok: false, code: 'session_expired', at: hoursAgo(2) },
      'codex-badkey': { ok: false, code: 'invalid_api_key', at: hoursAgo(23) },
      'claude-oldexpired': { ok: false, code: 'session_expired', at: hoursAgo(25) },
    });
    await daemon._probeConfiguredAgents(3600 * 1000);
    assert.deepEqual(probed, ['claude-oldexpired']);
  });

  it('backs off a failure that repeats: 1h, 2h, 4h, … up to a day', async () => {
    const { daemon, probed } = setup({
      'codex-first': { ok: false, code: 'network', failures: 1, at: hoursAgo(1.5) },
      'codex-second': { ok: false, code: 'network', failures: 2, at: hoursAgo(1.5) },
      'codex-third': { ok: false, code: 'timeout', failures: 3, at: hoursAgo(4.5) },
      'codex-many': { ok: false, code: 'timeout', failures: 12, at: hoursAgo(23) },
      'codex-manyold': { ok: false, code: 'timeout', failures: 12, at: hoursAgo(25) },
    });
    await daemon._probeConfiguredAgents(3600 * 1000);
    assert.deepEqual(probed, ['codex-first', 'codex-third', 'codex-manyold']);
  });


  it('re-runs an unfinished agent as soon as its type is detected signed in', async () => {
    const { daemon, probed } = setup({
      'claude-nologin': { code: 'not_logged_in', at: hoursAgo(1) },
      'claude-fine': { code: 'ok', at: hoursAgo(1) },
      'codex-nologin': { code: 'not_logged_in', at: hoursAgo(1) },
    });
    daemon._runtimes = [
      { type: 'claude', installed: true, ready: true },
      { type: 'codex', installed: true, ready: false },
    ];
    daemon._probeNewlyReady(new Map([
      ['claude', { type: 'claude', installed: true, ready: false }],
      ['codex', { type: 'codex', installed: true, ready: false }],
    ]));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(probed, ['claude-nologin']);
  });

  it('re-tests a failing agent once it gets a reply through in chat', async () => {
    const { daemon, probed } = setup({
      'claude-expired': { ok: false, code: 'session_expired', at: hoursAgo(3) },
      'claude-justtested': { ok: false, code: 'session_expired', at: new Date().toISOString() },
      'claude-fine': { ok: true, code: 'ok', at: hoursAgo(3) },
      'claude-unconfirmed': { ok: false, code: 'static_only', at: hoursAgo(3) },
    });
    for (const name of Object.keys(daemon._probes)) daemon._noteAgentReplied(name);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(probed, ['claude-expired']);
  });

  it('re-tests once per failure when the test keeps disagreeing with chat', async () => {
    const { daemon } = setup({ 'claude-badmodel': { ok: false, code: 'bad_model', at: hoursAgo(3) } });
    const probed = [];
    daemon._probeAgent = async (name) => {
      probed.push(name);
      daemon._probes[name] = { ok: false, code: 'bad_model', at: hoursAgo(1) };
      return daemon._probes[name];
    };
    daemon._saveProbes = () => {};
    daemon._noteAgentReplied('claude-badmodel');
    await new Promise((r) => setImmediate(r));
    assert.equal(daemon._probes['claude-badmodel'].replyRetested, true);
    daemon._noteAgentReplied('claude-badmodel');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(probed, ['claude-badmodel']);
  });

  it('re-tests from a finished reply the adapter posts', async () => {
    const { daemon, probed } = setup({ 'claude-expired': { ok: false, code: 'session_expired', at: hoursAgo(3) } });
    const BaseAdapter = require('../src/adapters/base');
    const sent = [];
    const adapter = {
      _isMuted: () => false, modelLabel: () => null, _channelTriggerId: {},
      _replyOutbox: () => ({ enqueue: async (e) => { sent.push(e); } }),
      onReplyCompleted: () => daemon._noteAgentReplied('claude-expired'),
    };
    // A run that ended in an error is no sign the agent works.
    await BaseAdapter.prototype.sendResponse.call(adapter, 'general', 'partial', { statusKind: 'error' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(probed, []);
    await BaseAdapter.prototype.sendResponse.call(adapter, 'general', 'hello');
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2);
    assert.deepEqual(probed, ['claude-expired']);
  });
});

describe('Daemon — failure streak on probe results', () => {
  const { withFailureStreak, probeMaxAge } = require('../src/daemon');
  const HOUR = 3600 * 1000;

  it('keeps when a failure began while it repeats the same way', () => {
    const first = withFailureStreak({ ok: false, code: 'session_expired', at: '2026-12-01T01:00:00Z' }, null);
    assert.equal(first.since, '2026-12-01T01:00:00Z');
    assert.equal(first.failures, 1);
    const second = withFailureStreak({ ok: false, code: 'session_expired', at: '2026-12-02T01:00:00Z' }, first);
    assert.equal(second.since, '2026-12-01T01:00:00Z');
    assert.equal(second.failures, 2);
    const other = withFailureStreak({ ok: false, code: 'network', at: '2026-12-02T03:00:00Z' }, second);
    assert.equal(other.since, '2026-12-02T03:00:00Z');
    assert.equal(other.failures, 1);
  });

  it('keeps the reply re-test mark only while the failure stays the same', () => {
    const marked = { ok: false, code: 'bad_model', since: 'a', failures: 2, replyRetested: true };
    assert.equal(withFailureStreak({ ok: false, code: 'bad_model', at: 'b' }, marked).replyRetested, true);
    assert.equal(withFailureStreak({ ok: false, code: 'network', at: 'b' }, marked).replyRetested, undefined);
    assert.equal(withFailureStreak({ ok: true, code: 'ok', at: 'b' }, marked).replyRetested, undefined);
  });

  it('drops the streak once the agent passes', () => {
    const passed = withFailureStreak({ ok: true, code: 'ok', at: 'x' }, { ok: false, code: 'network', since: 'y', failures: 4 });
    assert.equal(passed.since, undefined);
    assert.equal(passed.failures, undefined);
    assert.equal(passed.ok, true);
  });

  it('starts the streak from a result saved before streaks existed', () => {
    const next = withFailureStreak({ ok: false, code: 'network', at: 'b' }, { ok: false, code: 'network', at: 'a' });
    assert.equal(next.since, 'a');
    assert.equal(next.failures, 2);
  });

  it('never waits longer than a day, nor less than the sweep', () => {
    assert.equal(probeMaxAge(null, HOUR), HOUR);
    // A working agent is tested once a day: each test is a model call on the user's plan.
    assert.equal(probeMaxAge({ ok: true, code: 'ok' }, HOUR), 24 * HOUR);
    // No test exists for the type (nothing is spent): still hourly.
    assert.equal(probeMaxAge({ ok: false, code: 'static_only' }, HOUR), HOUR);
    assert.equal(probeMaxAge({ ok: false, code: 'network', failures: 1 }, HOUR), HOUR);
    assert.equal(probeMaxAge({ ok: false, code: 'network', failures: 3 }, HOUR), 4 * HOUR);
    assert.equal(probeMaxAge({ ok: false, code: 'network', failures: 99 }, HOUR), 24 * HOUR);
    assert.equal(probeMaxAge({ ok: false, code: 'bad_model', failures: 1 }, HOUR), 24 * HOUR);
  });
});


describe('browser sign-in preparation', () => {
  for (const [type, code] of [['codex', 'session_expired'], ['claude', 'session_expired'], ['claude', 'not_logged_in']]) {
    it(`runs the ${type} login when the sign-in on disk is dead (${code})`, async () => {
      const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
      const reports = [];
      daemon._nodeClients.set('n1', { nodeCommandResult: async (_id, _tok, res) => reports.push(res) });
      daemon._nodeHeartbeat = async () => {};
      daemon._refreshRuntimes = async () => {};
      daemon._prepareBrowserLogin = async () => `/opt/${type}/bin/${type}`;
      // `claude auth status` / `codex login status` call a dead file signed in.
      daemon._runAgn = async (args) => args[0] === 'probe'
        ? { code: 1, stdout: JSON.stringify({ type, ok: false, code }), stderr: '' }
        : { code: 0, stdout: JSON.stringify([{ type, signedIn: true }]), stderr: '' };
      let spawned = false;
      const { EventEmitter } = require('node:events');
      const node = { node_id: 'n1', workspace_id: 'w1', workspace_slug: 'ws', token: 'tok' };
      await daemon._runNodeCommand(node, { commandId: 'k', action: 'login_status', args: { sessionId: 'none' } });
      daemon._browserLogins.spawnProcess = () => {
        spawned = true;
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
        proc.stdin = Object.assign(new EventEmitter(), { write() {}, destroy() {} });
        proc.kill = () => {}; proc.pid = 999997;
        return proc;
      };
      await daemon._runNodeCommand(node, { commandId: 'c1', action: 'login_start', args: { type } });
      const last = reports[reports.length - 1];
      assert.equal(last.ok, true);
      assert.equal(last.data.status, 'starting');
      assert.equal(spawned, true);
      daemon._browserLogins.close();
    });
  }

  it('files a verdict under the credentials as the check left them (claude rewrites them while renewing)', async () => {
    const fs = require('node:fs');
    const home = fs.mkdtempSync(path.join(tmpDir, 'codexhome-'));
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      fs.writeFileSync(path.join(home, 'auth.json'), '{"tokens":{}}');
      const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
      daemon._runtimes = [{ type: 'codex', installed: true, signedIn: true, ready: true, auth: { mode: 'subscription', keyMasked: null } }];
      daemon._runAgn = async () => {
        fs.writeFileSync(path.join(home, 'auth.json'), '{"tokens":{"tried":"renewing"}}');
        return { code: 1, stdout: JSON.stringify({ type: 'codex', ok: false, code: 'session_expired' }), stderr: '' };
      };
      assert.equal(await daemon._proveSignIn('codex'), 'invalid');
      assert.equal(daemon._heartbeatRuntimes().find((r) => r.type === 'codex').signedIn, false);
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev;
    }
  });

  it('reports a dead sign-in as not signed in, and a new sign-in clears it', () => {
    const fs = require('node:fs');
    const home = fs.mkdtempSync(path.join(tmpDir, 'codexhome-'));
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      fs.writeFileSync(path.join(home, 'auth.json'), '{"tokens":{}}');
      const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
      daemon._runtimes = [{ type: 'codex', installed: true, signedIn: true, ready: true, auth: { mode: 'subscription', keyMasked: null } }];
      const { signInFingerprint } = require('../src/sign-in-proof');
      daemon._signInProofs.set('codex', { fingerprint: signInFingerprint('codex'), verdict: 'invalid', at: Date.now() });
      let rt = daemon._heartbeatRuntimes().find((r) => r.type === 'codex');
      assert.equal(rt.signedIn, false);
      assert.equal(rt.auth.mode, 'none');
      assert.equal(rt.authStatus, 'expired');
      // A new sign-in rewrites the file: the old verdict no longer applies.
      fs.writeFileSync(path.join(home, 'auth.json'), '{"tokens":{"access_token":"new"}}');
      rt = daemon._heartbeatRuntimes().find((r) => r.type === 'codex');
      assert.equal(rt.signedIn, true);
      assert.equal(rt.auth.mode, 'subscription');
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev;
    }
  });

  it('never starts a login over a sign-in already on the device (codex login deletes it)', async () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    const reports = [];
    daemon._nodeClients.set('n1', { nodeCommandResult: async (_id, _tok, res) => reports.push(res) });
    daemon._nodeHeartbeat = async () => {};
    daemon._refreshRuntimes = async () => {};
    daemon._prepareBrowserLogin = async () => '/opt/codex/bin/codex';
    let signedIn = true;
    const probes = [];
    daemon._runAgn = async (args) => {
      if (args[0] === 'probe') {
        probes.push(args);
        return { code: 0, stdout: JSON.stringify({ type: args[1], ok: true, code: 'ok' }), stderr: '' };
      }
      assert.deepEqual(args.slice(0, 2), ['runtimes', '--json']);
      return { code: 0, stdout: JSON.stringify([{ type: args[3], signedIn }]), stderr: '' };
    };
    const node = { node_id: 'n1', workspace_id: 'w1', workspace_slug: 'ws', token: 'tok' };
    await daemon._runNodeCommand(node, { commandId: 'c1', action: 'login_start', args: { type: 'codex' } });
    assert.equal(reports[0].ok, true);
    assert.equal(reports[0].data.status, 'done');
    assert.equal([...daemon._browserLogins.sessions.values()].some((s) => s.proc), false);
    // Proven with a real request on the CLI's own sign-in, not the file alone.
    assert.deepEqual(probes[0], ['probe', 'codex', '--sign-in', '--json']);
    // Signed out: the login runs as before.
    signedIn = false;
    let spawned = null;
    daemon._browserLogins.spawnProcess = (program, args) => {
      spawned = { program, args };
      const { EventEmitter } = require('node:events');
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
      proc.stdin = Object.assign(new EventEmitter(), { write() {}, destroy() {} });
      proc.kill = () => {}; proc.pid = 999998;
      return proc;
    };
    await daemon._runNodeCommand(node, { commandId: 'c2', action: 'login_start', args: { type: 'codex' } });
    assert.equal(reports[1].data.status, 'starting');
    assert.ok(spawned);
    daemon._browserLogins.close();
  });

  it('advertises browser sign-in before a supported CLI is installed', () => {
    const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
    daemon._browserLoginSupported = true;
    daemon._runtimes = [{ type: 'codex', installed: false, ready: false }];
    assert.equal(daemon._heartbeatRuntimes()[0].browserLogin, ['linux', 'darwin', 'win32'].includes(process.platform) ? true : undefined);
  });

  it('installs a missing CLI once before opening native browser sign-in', { skip: !['linux', 'darwin'].includes(process.platform) }, async () => {
    const { Installer } = require('../src/installer');
    const original = Installer.prototype.which;
    let installed = false;
    Installer.prototype.which = () => installed ? '/managed/codex' : null;
    try {
      const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
      const calls = [];
      daemon._runAgn = async (args) => { calls.push(args); await Promise.resolve(); installed = true; return { code: 0 }; };
      daemon._refreshRuntimes = async () => {};
      daemon._nodeHeartbeat = async () => {};
      const binaries = await Promise.all([daemon._prepareBrowserLogin('codex'), daemon._prepareBrowserLogin('codex')]);
      assert.deepEqual(binaries, ['/managed/codex', '/managed/codex']);
      assert.deepEqual(calls, [['install', 'codex']]);
      assert.equal(await daemon._prepareBrowserLogin('codex'), '/managed/codex');
      assert.equal(calls.length, 1);
    } finally { Installer.prototype.which = original; }
  });

  it('does not open sign-in after installation fails', { skip: !['linux', 'darwin'].includes(process.platform) }, async () => {
    const { Installer } = require('../src/installer');
    const original = Installer.prototype.which;
    Installer.prototype.which = () => null;
    try {
      const daemon = new Daemon(new Config(tmpDir), new EnvManager(tmpDir), new Registry(tmpDir));
      daemon._runAgn = async () => ({ code: 1, stderr: 'private installation output' });
      await assert.rejects(daemon._prepareBrowserLogin('codex'), /Could not install/);
      assert.equal(daemon._loginInstalls.size, 0);
    } finally { Installer.prototype.which = original; }
  });
});
