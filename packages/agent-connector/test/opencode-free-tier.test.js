'use strict';

/**
 * OpenCode's free models and the launcher's OpenCode install.
 *
 * Daily errors dashboard, 2026-12-07: OpenCode's free models (opencode/*-free)
 * stopped answering the pinned OpenCode 1.17.11. Every run failed with
 * "Unexpected server error" (shown as a provider outage to retry) or, once,
 * "OpenCode 1.18.0 or newer is required to use the free tier" (shown as
 * "failed for an undetermined reason"). The pin moved to 1.19.6, and a
 * launcher install older than the pin is updated by the daemon.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OpenCodeAdapter = require('../src/adapters/opencode');

// The launcher's prefix lives under the home folder: a throwaway one here.
const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-opencode-free-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
const PREFIX = path.join(fakeHome, '.openagents', 'runtimes', 'opencode');
after(() => {
  process.env.HOME = realHome.HOME;
  if (realHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = realHome.USERPROFILE;
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

/** The opencode-ai package the launcher installed, at `version` (null: none). */
function installed(version) {
  const dir = path.join(PREFIX, 'node_modules', 'opencode-ai');
  fs.rmSync(dir, { recursive: true, force: true });
  if (version == null) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'opencode-ai', version }));
}

function makeAdapter(env = {}) {
  const adapter = new OpenCodeAdapter({
    workspaceId: 'ws', channelName: 'thread', token: 'token', agentName: 'opencode-free-test',
  });
  adapter._log = () => {};
  adapter._findOpencodeV2Cli = () => null;
  adapter.agentEnv = env;
  return adapter;
}

const MANAGED = path.join(PREFIX, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe');

function withCli(adapter, binary, version) {
  if (binary === MANAGED) installed(version);
  adapter._opencodeBinary = binary;
  adapter._findOpencodeBinary = () => binary;
  adapter._detectCliVersion = () => {
    adapter._versionProbe = { version, executable: true, stub: false, ts: Date.now() };
    return adapter._versionProbe;
  };
  return adapter;
}

describe('OpenCode — free models on an old OpenCode', () => {
  it('reads the service turning an old CLI away from the free tier', () => {
    const stdout = JSON.stringify({ type: 'error', error: { name: 'UnknownError', data: { message: 'OpenCode 1.18.0 or newer is required to use the free tier' } } });
    assert.equal(OpenCodeAdapter._classifyFailure({ code: 1, stdout, stderr: '' }).category, 'free_tier_outdated');
  });

  it('reads "Unexpected server error" on a free model and an OpenCode before 1.18 as the old version', () => {
    const stdout = JSON.stringify({ type: 'error', error: { name: 'UnknownError', data: { message: 'Unexpected server error. Check server logs for details.' } } });
    const category = OpenCodeAdapter._classifyFailure({ code: 1, stdout, stderr: '' }).category;
    assert.equal(category, 'provider_server_error');

    const old = withCli(makeAdapter({ OPENCODE_MODEL: 'opencode/deepseek-v4.1-flash-free' }), MANAGED, '1.17.11');
    old._detectCliVersion(MANAGED);
    assert.equal(old._freeTierCategory(category), 'free_tier_outdated');
  });

  it('leaves a server error alone on a paid model, a new enough OpenCode, or an unknown version', () => {
    const paid = withCli(makeAdapter({ OPENCODE_MODEL: 'opencode/claude-sonnet-5' }), MANAGED, '1.17.11');
    paid._detectCliVersion(MANAGED);
    assert.equal(paid._freeTierCategory('provider_server_error'), 'provider_server_error');

    const current = withCli(makeAdapter({ OPENCODE_MODEL: 'opencode/deepseek-v4.1-flash-free' }), MANAGED, '1.19.6');
    current._detectCliVersion(MANAGED);
    assert.equal(current._freeTierCategory('provider_server_error'), 'provider_server_error');

    const unknown = makeAdapter({ OPENCODE_MODEL: 'opencode/deepseek-v4.1-flash-free' });
    unknown._versionProbe = null;
    assert.equal(unknown._freeTierCategory('provider_server_error'), 'provider_server_error');

    const other = withCli(makeAdapter({ OPENCODE_MODEL: 'opencode/deepseek-v4.1-flash-free' }), MANAGED, '1.17.11');
    other._detectCliVersion(MANAGED);
    assert.equal(other._freeTierCategory('auth_failed'), 'auth_failed');
  });

  it('tells the user to update OpenCode, not to retry later', () => {
    const text = OpenCodeAdapter.FAILURE_MESSAGES
      ? OpenCodeAdapter.FAILURE_MESSAGES.free_tier_outdated
      : makeAdapter()._failureMessages().free_tier_outdated;
    assert.match(text, /1\.18\.0 or newer/);
    assert.match(text, /opencode-ai@1\.19\.6/);
  });
});

describe('OpenCode — free tier used up', () => {
  // Daily errors dashboard, 2026-12-08: "Free usage limit reached. Connect a
  // provider or subscribe to OpenCode" was told "the provider is
  // rate-limiting requests, wait a moment and retry".
  const stdout = JSON.stringify({ type: 'error', error: { name: 'APIError', data: { message: 'Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Zen.', statusCode: 429 } } });

  it('reads it as the free tier used up, not a rate limit', () => {
    assert.equal(OpenCodeAdapter._classifyFailure({ code: 1, stdout, stderr: '' }).category, 'free_usage_exhausted');
  });

  it('still reads a plain 429 as a rate limit', () => {
    const busy = JSON.stringify({ type: 'error', error: { name: 'APIError', data: { message: 'Too many requests', statusCode: 429 } } });
    assert.equal(OpenCodeAdapter._classifyFailure({ code: 1, stdout: busy, stderr: '' }).category, 'rate_limited');
  });

  it('tells the user to use their own provider or wait, not to retry in a moment', () => {
    const text = makeAdapter()._failureMessages().free_usage_exhausted;
    assert.match(text, /free models have reached their usage limit/);
    assert.match(text, /your own provider key/);
    assert.doesNotMatch(text, /wait a moment/i);
  });
});

describe('OpenCode — updating the launcher\'s install', () => {
  it('asks for the pinned version when the launcher\'s OpenCode is older, without running it', () => {
    const adapter = withCli(makeAdapter(), MANAGED, '1.17.11');
    adapter._detectCliVersion = () => { throw new Error('must not run the CLI on the start path'); };
    assert.deepEqual(adapter.runtimeUpgrade(), { from: '1.17.11', to: '1.19.6' });
  });

  it('leaves the pinned version, a newer one and an unreadable one alone', () => {
    assert.equal(withCli(makeAdapter(), MANAGED, '1.19.6').runtimeUpgrade(), null);
    assert.equal(withCli(makeAdapter(), MANAGED, '1.20.1').runtimeUpgrade(), null);
    assert.equal(withCli(makeAdapter(), MANAGED, null).runtimeUpgrade(), null);
    const odd = withCli(makeAdapter(), MANAGED, '1.17.11');
    installed('not-a-version');
    assert.equal(odd.runtimeUpgrade(), null);
  });

  it('never updates a copy the user installed', () => {
    const own = path.join(os.homedir(), '.npm-global', 'bin', 'opencode');
    assert.equal(withCli(makeAdapter(), own, '1.17.11').runtimeUpgrade(), null);
    // A sibling folder whose name merely starts the same way is not the runtime.
    const lookalike = path.join(fakeHome, '.openagents', 'runtimes', 'opencode-mine', 'opencode');
    assert.equal(withCli(makeAdapter(), lookalike, '1.17.11').runtimeUpgrade(), null);
  });

  it('never updates for an agent that runs on OpenCode 2.x or a CLI built on OpenCode', () => {
    const v2 = withCli(makeAdapter(), MANAGED, '1.17.11');
    v2._findOpencodeV2Cli = () => ({ bin: '/Applications/OpenCode.app/opencode-cli', version: '2.4.4' });
    assert.equal(v2.runtimeUpgrade(), null);

    const vendor = withCli(makeAdapter(), MANAGED, '1.17.11');
    vendor._cliLabel = () => 'CodeArts Agent';
    assert.equal(vendor.runtimeUpgrade(), null);
  });

  it('holds messages until the update ends, then looks the CLI up again', async () => {
    const adapter = withCli(makeAdapter(), MANAGED, '1.17.11');
    adapter._detectCliVersion(MANAGED);
    const statuses = [];
    adapter.sendStatus = async (channel, text) => { statuses.push(text); };
    let finish;
    adapter.holdForRuntimeUpgrade(new Promise((r) => { finish = r; }), { from: '1.17.11', to: '1.19.6' });

    let waited = false;
    const wait = adapter._waitForRuntimeUpgrade('thread').then(() => { waited = true; });
    const again = adapter._waitForRuntimeUpgrade('thread');
    await new Promise((r) => setImmediate(r));
    assert.equal(waited, false);
    assert.match(statuses[0], /Updating OpenCode to 1\.19\.6/);
    assert.equal(statuses.length, 1, 'said once per thread');

    finish(true);
    await wait;
    await again;
    await new Promise((r) => setImmediate(r));
    assert.equal(adapter._versionProbe, null, 'the old version is not reused');
    assert.equal(adapter._runtimeUpgrading, null);
  });

  it('keeps the CLI it had when the update failed', async () => {
    const adapter = withCli(makeAdapter(), MANAGED, '1.17.11');
    adapter._detectCliVersion(MANAGED);
    adapter.holdForRuntimeUpgrade(Promise.resolve(false), { from: '1.17.11', to: '1.19.6' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(adapter._versionProbe.version, '1.17.11');
    assert.equal(adapter._runtimeUpgrading, null);
  });

  it('stops an idle warm server so the next turn starts it on the new version', () => {
    const adapter = withCli(makeAdapter(), MANAGED, '1.19.6');
    // The update leaves the CLI at the same path.
    let stopped = 0;
    adapter._server = { binary: MANAGED, stop() { stopped += 1; } };
    adapter.forgetRuntime();
    assert.equal(stopped, 1);
    assert.equal(adapter._server, null);

    const busy = withCli(makeAdapter(), MANAGED, '1.19.6');
    busy._server = { binary: MANAGED, stop() { stopped += 1; } };
    busy._channelProcesses = { thread: {} };
    busy.forgetRuntime();
    assert.equal(stopped, 1, 'a server with a turn on it keeps running');
    assert.ok(busy._server);
    // Once that turn is over, the next one gets a server on the new binary.
    busy._channelProcesses = {};
    const fresh = busy._getServer();
    assert.equal(stopped, 2);
    assert.notEqual(fresh.stop, undefined);
    assert.equal(busy._getServer(), fresh, 'the new server is kept');
    busy._server = null;
  });

  it('does not hold an agent the update does not touch', () => {
    const own = withCli(makeAdapter(), path.join(fakeHome, '.npm-global', 'bin', 'opencode'), '1.17.11');
    own.holdForRuntimeUpgrade(new Promise(() => {}), { from: '1.17.11', to: '1.19.6' });
    assert.equal(own._runtimeUpgrading, undefined);

    const v2 = withCli(makeAdapter(), MANAGED, '1.17.11');
    v2._findOpencodeV2Cli = () => ({ bin: '/Applications/OpenCode.app/opencode-cli', version: '2.4.4' });
    v2.holdForRuntimeUpgrade(new Promise(() => {}), { from: '1.17.11', to: '1.19.6' });
    assert.equal(v2._runtimeUpgrading, undefined);
  });

  it('stops holding messages once the shared deadline has passed', async () => {
    const adapter = withCli(makeAdapter(), MANAGED, '1.17.11');
    const statuses = [];
    adapter.sendStatus = async (c, t) => { statuses.push(t); };
    adapter.holdForRuntimeUpgrade(new Promise(() => {}), { from: '1.17.11', to: '1.19.6' });
    adapter._runtimeUpgradeDeadline = Date.now() - 1;
    await adapter._waitForRuntimeUpgrade('thread');
    assert.equal(adapter._runtimeUpgrading, null, 'later messages run at once');
    assert.equal(statuses.length, 0, 'no "updating" line for a message that does not wait');
  });
});
