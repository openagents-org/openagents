'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { forgetAgentLocalState } = require('../src/agent-local-state');
const { AgentConnector } = require('../src/index');
const { agentFolderName } = require('../src/adapters/attachment-files');

const WS = '633d46a8-0000-4000-8000-000000000001';
const WS2 = '7f1c2b3a-0000-4000-8000-000000000002';

let root;
const touch = (rel) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}');
  return file;
};
const exists = (rel) => fs.existsSync(path.join(root, rel));

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-local-state-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('forgetAgentLocalState', () => {
  it('removes the session maps and cursors of that name in every workspace', () => {
    touch(`sessions/${WS}_cici-codex_codex.json`);
    touch(`sessions/${WS}_cici-codex_codex.usage.json`);
    touch(`sessions/${WS2}_cici-codex_codex.json`);
    touch(`sessions/${WS}_cici-codex.json`); // a Claude agent once of the same name
    touch(`cursors/${WS}__cici-codex.json`);
    touch(`sessions/aider/${WS}_cici-codex/history.md`);

    forgetAgentLocalState('cici-codex', { root });

    assert.equal(exists(`sessions/${WS}_cici-codex_codex.json`), false);
    assert.equal(exists(`sessions/${WS}_cici-codex_codex.usage.json`), false);
    assert.equal(exists(`sessions/${WS2}_cici-codex_codex.json`), false);
    assert.equal(exists(`sessions/${WS}_cici-codex.json`), false);
    assert.equal(exists(`cursors/${WS}__cici-codex.json`), false);
    assert.equal(exists(`sessions/aider/${WS}_cici-codex`), false);
  });

  it('removes the files the agent was sent, and only its own', () => {
    touch(`attachments/${WS}/${agentFolderName('bot')}/0a1b/f-1-contract.pdf`);
    touch(`attachments/${WS2}/${agentFolderName('bot')}/0a1b/f-2-plan.pdf`);
    touch(`attachments/${WS}/${agentFolderName('bot-2')}/0a1b/f-3-notes.pdf`);

    forgetAgentLocalState('bot', { root, keep: [{ name: 'bot-2', type: 'gemini' }] });

    assert.equal(exists(`attachments/${WS}/${agentFolderName('bot')}`), false);
    assert.equal(exists(`attachments/${WS2}/${agentFolderName('bot')}`), false);
    assert.ok(exists(`attachments/${WS}/${agentFolderName('bot-2')}/0a1b/f-3-notes.pdf`));
  });

  it('leaves every other agent alone, including names that extend this one', () => {
    touch(`sessions/${WS}_cici-codex_codex.json`);
    touch(`sessions/${WS}_cici-codex-001_codex.json`);
    touch(`sessions/${WS}_cici-codex_old.json`); // the Claude map of an agent named cici-codex_old
    touch(`cursors/${WS}__cici-codex-001.json`);
    touch(`cursors/${WS}__x__cici-codex.json`);

    forgetAgentLocalState('cici-codex', { root, keep: ['cici-codex-001', 'cici-codex_old', 'x__cici-codex'] });

    assert.equal(exists(`sessions/${WS}_cici-codex_codex.json`), false);
    assert.ok(exists(`sessions/${WS}_cici-codex-001_codex.json`));
    assert.ok(exists(`sessions/${WS}_cici-codex_old.json`));
    assert.ok(exists(`cursors/${WS}__cici-codex-001.json`));
    assert.ok(exists(`cursors/${WS}__x__cici-codex.json`));
  });

  it('is a no-op when nothing was ever written', () => {
    assert.deepEqual(forgetAgentLocalState('ghost', { root }), { removed: [], failed: [], leftAlone: [], unreadable: [] });
  });

  // WeJot review (12-21): a kept agent's name shielded files it never writes.
  it('a kept agent only shields the files its own type writes', () => {
    touch(`sessions/${WS}_cici-codex_codex.json`); // kept cici-codex (Codex)
    touch(`sessions/${WS}_cici-codex_old.json`); // removed cici-codex_old (Claude)

    forgetAgentLocalState('cici-codex_old', { root, keep: [{ name: 'cici-codex', type: 'codex' }] });

    assert.equal(exists(`sessions/${WS}_cici-codex_old.json`), false);
    assert.ok(exists(`sessions/${WS}_cici-codex_codex.json`));
  });

  it('tells apart writer and writer_codex, both Codex', () => {
    touch(`sessions/${WS}_writer_codex.json`); // writer's
    touch(`sessions/${WS}_writer_codex.usage.json`); // writer's
    touch(`sessions/${WS}_writer_codex_codex.json`); // writer_codex's

    forgetAgentLocalState('writer_codex', { root, keep: [{ name: 'writer', type: 'codex' }] });
    assert.equal(exists(`sessions/${WS}_writer_codex_codex.json`), false);
    assert.ok(exists(`sessions/${WS}_writer_codex.json`));
    assert.ok(exists(`sessions/${WS}_writer_codex.usage.json`));

    touch(`sessions/${WS}_writer_codex_codex.json`);
    forgetAgentLocalState('writer', { root, keep: [{ name: 'writer_codex', type: 'codex' }] });
    assert.equal(exists(`sessions/${WS}_writer_codex.json`), false);
    assert.equal(exists(`sessions/${WS}_writer_codex.usage.json`), false);
    assert.ok(exists(`sessions/${WS}_writer_codex_codex.json`));
  });

  it('a kept Claude agent shields its unsuffixed map', () => {
    touch(`sessions/${WS}_foo_bar.json`); // the Claude map of foo_bar
    touch(`sessions/${WS}_foo_codex.json`);
    forgetAgentLocalState('foo', { root, keep: [{ name: 'foo_bar', type: 'claude' }] });
    assert.ok(exists(`sessions/${WS}_foo_bar.json`));
    assert.equal(exists(`sessions/${WS}_foo_codex.json`), false);
  });

  it('ignores case where the file system does (Windows, macOS)', () => {
    touch(`sessions/${WS}_CICI-Codex_codex.json`);
    touch(`cursors/${WS}__CICI-Codex.json`);
    forgetAgentLocalState('cici-codex', { root, platform: 'linux' });
    assert.ok(exists(`sessions/${WS}_CICI-Codex_codex.json`)); // another agent's file there
    forgetAgentLocalState('cici-codex', { root, platform: 'win32' });
    assert.equal(exists(`sessions/${WS}_CICI-Codex_codex.json`), false);
    assert.equal(exists(`cursors/${WS}__CICI-Codex.json`), false);
  });

  it('a kept agent differing only in case shields the shared files there', () => {
    touch(`sessions/${WS}_writer_codex.json`);
    forgetAgentLocalState('Writer', { root, platform: 'win32', keep: [{ name: 'writer', type: 'codex' }] });
    assert.ok(exists(`sessions/${WS}_writer_codex.json`));
  });

  const busy = (t, locked, { times = Infinity, code = 'EBUSY' } = {}) => {
    const unlinkSync = fs.unlinkSync;
    let calls = 0;
    t.mock.method(fs, 'unlinkSync', (target) => {
      if (target === locked && calls++ < times) {
        throw Object.assign(new Error(`${code}: resource busy or locked`), { code });
      }
      return unlinkSync(target);
    });
  };

  it('reports what it could not delete instead of claiming success', (t) => {
    const locked = touch(`sessions/${WS}_cici-codex_codex.json`);
    touch(`cursors/${WS}__cici-codex.json`);
    busy(t, locked);

    const { removed, failed } = forgetAgentLocalState('cici-codex', { root, retryForMs: 50 });

    assert.deepEqual(failed, [{ path: locked, code: 'EBUSY' }]);
    assert.deepEqual(removed, [path.join(root, 'cursors', `${WS}__cici-codex.json`)]);
    assert.ok(exists(`sessions/${WS}_cici-codex_codex.json`));
  });

  // WeJot Windows retest (12-22): a file held open for 160 ms was given up at once.
  it('waits for a file held open for a moment, then deletes it', (t) => {
    const locked = touch(`sessions/${WS}_cici-codex_codex.json`);
    busy(t, locked, { times: 3 });

    const { removed, failed } = forgetAgentLocalState('cici-codex', { root });

    assert.deepEqual(failed, []);
    assert.deepEqual(removed, [locked]);
  });

  it('gives up on a busy file within the time allowed for the whole call', (t) => {
    const a = touch(`sessions/${WS}_cici-codex_codex.json`);
    const b = touch(`cursors/${WS}__cici-codex.json`);
    const unlinkSync = fs.unlinkSync;
    t.mock.method(fs, 'unlinkSync', (target) => {
      if (target === a || target === b) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return unlinkSync(target);
    });

    const started = Date.now();
    const { failed } = forgetAgentLocalState('cici-codex', { root, retryForMs: 200 });

    assert.deepEqual(failed.map((f) => f.code), ['EPERM', 'EPERM']);
    assert.ok(Date.now() - started < 1000, 'one budget for both files');
  });

  it('does not retry an error that will not go away', (t) => {
    const locked = touch(`sessions/${WS}_cici-codex_codex.json`);
    busy(t, locked, { code: 'EROFS' });
    const started = Date.now();
    assert.deepEqual(forgetAgentLocalState('cici-codex', { root }).failed, [{ path: locked, code: 'EROFS' }]);
    assert.ok(Date.now() - started < 500);
  });

  it('leaves a folder named like a session file alone, and says so', () => {
    const folder = path.join(root, 'sessions', `${WS}_writer_codex.json`);
    touch(`sessions/${WS}_writer_codex.json/keep.txt`);
    const cursor = touch(`cursors/${WS}__writer.json`);

    const { removed, leftAlone } = forgetAgentLocalState('writer', { root });

    assert.ok(exists(`sessions/${WS}_writer_codex.json/keep.txt`));
    assert.deepEqual(leftAlone, [folder]);
    assert.deepEqual(removed, [cursor]);
  });

  it('deletes an Aider folder with its contents, but not a file where the folder belongs', () => {
    touch(`sessions/aider/${WS}_writer/thread.chat.history.md`);
    const stray = touch(`sessions/mini-swe-agent/${WS}_writer`);

    const { leftAlone } = forgetAgentLocalState('writer', { root });

    assert.equal(exists(`sessions/aider/${WS}_writer`), false);
    assert.ok(exists(`sessions/mini-swe-agent/${WS}_writer`));
    assert.deepEqual(leftAlone, [stray]);
  });

  it('reports a folder it could not read instead of treating it as empty', (t) => {
    touch(`sessions/${WS}_writer_codex.json`);
    const cursor = touch(`cursors/${WS}__writer.json`);
    const sessions = path.join(root, 'sessions');
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
      if (path.resolve(dir) === sessions) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return readdirSync(dir, ...rest);
    });

    const { removed, unreadable } = forgetAgentLocalState('writer', { root });

    assert.deepEqual(unreadable, [{ path: sessions, code: 'EACCES' }]);
    assert.deepEqual(removed, [cursor]);
    assert.ok(exists(`sessions/${WS}_writer_codex.json`));
  });

  it('a folder that does not exist is nothing to report', () => {
    assert.deepEqual(forgetAgentLocalState('writer', { root: path.join(root, 'missing') }).unreadable, []);
  });

  it("a kept agent of another type does not shield an Aider or mini-swe-agent folder", () => {
    touch(`sessions/aider/${WS}_writer/thread.chat.history.md`);
    touch(`sessions/mini-swe-agent/${WS}_writer/trajectory.json`);
    touch(`sessions/${WS}_Writer_codex.json`);
    touch(`cursors/${WS}__writer.json`);

    forgetAgentLocalState('writer', { root, platform: 'win32', keep: [{ name: 'Writer', type: 'codex' }] });

    assert.equal(exists(`sessions/aider/${WS}_writer`), false);
    assert.equal(exists(`sessions/mini-swe-agent/${WS}_writer`), false);
    assert.ok(exists(`sessions/${WS}_Writer_codex.json`)); // Writer's own map
    assert.ok(exists(`cursors/${WS}__writer.json`)); // one file for both there
  });

  it('a kept Aider agent differing only in case shields the shared folder there', () => {
    touch(`sessions/aider/${WS}_writer/thread.chat.history.md`);
    touch(`sessions/mini-swe-agent/${WS}_writer/trajectory.json`);
    forgetAgentLocalState('writer', { root, platform: 'win32', keep: [{ name: 'Writer', type: 'aider' }] });
    assert.ok(exists(`sessions/aider/${WS}_writer`));
    assert.equal(exists(`sessions/mini-swe-agent/${WS}_writer`), false);
  });
});

describe('AgentConnector.removeAgent', () => {
  it('a re-added agent of the same name starts without the old sessions or cursor', () => {
    const connector = new AgentConnector({ configDir: root });
    connector.addAgent({ name: 'cici-codex', type: 'codex' });
    connector.addAgent({ name: 'cici-codex-001', type: 'codex' });
    touch(`sessions/${WS}_cici-codex_codex.json`);
    touch(`cursors/${WS}__cici-codex.json`);
    touch(`sessions/${WS}_cici-codex-001_codex.json`);

    connector.removeAgent('cici-codex');

    assert.equal(exists(`sessions/${WS}_cici-codex_codex.json`), false);
    assert.equal(exists(`cursors/${WS}__cici-codex.json`), false);
    assert.ok(exists(`sessions/${WS}_cici-codex-001_codex.json`));
  });

  it('returns what it could not clear', (t) => {
    const connector = new AgentConnector({ configDir: root });
    connector.addAgent({ name: 'cici-codex', type: 'codex' });
    const locked = touch(`sessions/${WS}_cici-codex_codex.json`);
    const folder = path.join(root, 'cursors', `${WS}__cici-codex.json`);
    touch(`cursors/${WS}__cici-codex.json/keep.txt`);
    const unlinkSync = fs.unlinkSync;
    t.mock.method(fs, 'unlinkSync', (target) => {
      if (target === locked) throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
      return unlinkSync(target);
    });

    assert.deepEqual(connector.removeAgent('cici-codex'), {
      success: true, leftBehind: [{ path: locked, code: 'EROFS' }], leftAlone: [folder],
    });
  });

  it('a clean removal reports nothing', () => {
    const connector = new AgentConnector({ configDir: root });
    connector.addAgent({ name: 'cici-codex', type: 'codex' });
    touch(`sessions/${WS}_cici-codex_codex.json`);
    assert.deepEqual(connector.removeAgent('cici-codex'), { success: true });
  });
});

describe('Daemon reload after a removal', () => {
  it('clears what the removed agent wrote back while it was stopping', async () => {
    const { Daemon } = require('../src/daemon');
    const { Config } = require('../src/config');
    const { EnvManager } = require('../src/env');
    const { Registry } = require('../src/registry');
    const config = new Config(root);
    const daemon = new Daemon(config, new EnvManager(root), new Registry(root));
    config.addAgent({ name: 'cici-codex', type: 'codex' });
    config.addAgent({ name: 'cici-codex_old', type: 'claude' });
    daemon._cachedAgentNames = new Set(['cici-codex', 'cici-codex_old']);
    daemon._cachedAgentConfigs = Object.fromEntries(config.getAgents().map((a) => [a.name, daemon._agentConfigFingerprint(a)]));
    daemon._launchAgent = () => {};
    daemon._ensureAdapterCleared = async () => {};
    // The removed agent's last reply finishes during the stop and saves its map.
    daemon.stopAgent = async (name) => { touch(`sessions/${WS}_${name}.json`); touch(`cursors/${WS}__${name}.json`); };
    touch(`sessions/${WS}_cici-codex_codex.json`);

    config.removeAgent('cici-codex_old');
    await daemon._reload();

    assert.equal(exists(`sessions/${WS}_cici-codex_old.json`), false);
    assert.equal(exists(`cursors/${WS}__cici-codex_old.json`), false);
    assert.ok(exists(`sessions/${WS}_cici-codex_codex.json`));
  });

  // WeJot Windows retest (12-22): added again under the same name and started
  // while the old one stopped, the new agent lost its own files.
  it("leaves the files alone when an agent of the same name already runs again", async () => {
    const { Daemon } = require('../src/daemon');
    const { Config } = require('../src/config');
    const { EnvManager } = require('../src/env');
    const { Registry } = require('../src/registry');
    const config = new Config(root);
    const daemon = new Daemon(config, new EnvManager(root), new Registry(root));
    config.addAgent({ name: 'writer', type: 'codex' });
    daemon._cachedAgentNames = new Set(['writer']);
    daemon._cachedAgentConfigs = Object.fromEntries(config.getAgents().map((a) => [a.name, daemon._agentConfigFingerprint(a)]));
    daemon._launchAgent = () => {};
    daemon._ensureAdapterCleared = async () => {};
    daemon.stopAgent = async (name) => {
      // Meanwhile: added again, started, and already saving its first thread.
      config.addAgent({ name, type: 'codex' });
      daemon._adapters = { ...(daemon._adapters || {}), [name]: { stop() {} } };
      fs.writeFileSync(touch(`sessions/${WS}_${name}_codex.json`), '{"thread":"new-instance"}');
    };

    config.removeAgent('writer');
    await daemon._reload();

    assert.equal(fs.readFileSync(path.join(root, 'sessions', `${WS}_writer_codex.json`), 'utf8'), '{"thread":"new-instance"}');
  });
});

// A config read that fails says "no agents". Taken as "every agent was
// removed", a reload deleted the session maps and cursors of all of them.
describe('Daemon reload when the config cannot be read', () => {
  const NAMES = ['writer', 'reviewer'];
  const FILES = [
    `sessions/${WS}_writer_codex.json`,
    `cursors/${WS}__writer.json`,
    `sessions/${WS}_reviewer.json`,
    `cursors/${WS}__reviewer.json`,
  ];

  function running() {
    const { Daemon } = require('../src/daemon');
    const { Config } = require('../src/config');
    const { EnvManager } = require('../src/env');
    const { Registry } = require('../src/registry');
    const config = new Config(root);
    const daemon = new Daemon(config, new EnvManager(root), new Registry(root));
    config.addAgent({ name: 'writer', type: 'codex' });
    config.addAgent({ name: 'reviewer', type: 'claude' });
    daemon._cachedAgentNames = new Set(NAMES);
    daemon._cachedAgentConfigs = Object.fromEntries(config.getAgents().map((a) => [a.name, daemon._agentConfigFingerprint(a)]));
    const seen = { stopped: [], launched: [], log: [] };
    daemon._launchAgent = (agent) => { seen.launched.push(agent.name); };
    daemon._ensureAdapterCleared = async () => {};
    daemon.stopAgent = async (name) => { seen.stopped.push(name); };
    daemon._log = (line) => { seen.log.push(line); };
    daemon._writeStatus = () => {};
    for (const file of FILES) touch(file);
    return { daemon, config, seen };
  }

  function assertUntouched({ daemon, seen }) {
    assert.deepEqual(FILES.filter((f) => !exists(f)), [], 'no session or cursor file is deleted');
    assert.deepEqual(seen.stopped, [], 'no agent is stopped as removed');
    assert.deepEqual([...daemon._cachedAgentNames].sort(), [...NAMES].sort(), 'the daemon still knows its agents');
    assert.equal(seen.log.filter((l) => /^Reload skipped: /.test(l)).length, 1, 'one line says the reload was skipped');
  }

  // Console noise from Config.read on a read error.
  let consoleError;
  beforeEach(() => { consoleError = console.error; console.error = () => {}; });
  afterEach(() => { console.error = consoleError; });

  it('an empty config file', async () => {
    const t = running();
    fs.writeFileSync(t.config.configFile, '');
    await t.daemon._reload();
    assertUntouched(t);
  });

  it('a config file of blank lines only', async () => {
    const t = running();
    fs.writeFileSync(t.config.configFile, '\n  \n');
    await t.daemon._reload();
    assertUntouched(t);
  });

  it('a missing config file', async () => {
    const t = running();
    fs.unlinkSync(t.config.configFile);
    await t.daemon._reload();
    assertUntouched(t);
  });

  it('a config cut short before the agents section', async () => {
    const t = running();
    fs.writeFileSync(t.config.configFile, 'version: 2\nage');
    await t.daemon._reload();
    assertUntouched(t);
  });

  it('half-written JSON in place of the config', async () => {
    const t = running();
    fs.writeFileSync(t.config.configFile, '{"version": 2, "agents": [{"name": "wri');
    await t.daemon._reload();
    assertUntouched(t);
  });

  for (const code of ['ESTALE', 'EIO', 'EACCES']) {
    it(`a read that fails with ${code}`, async () => {
      const t = running();
      const realRead = fs.readFileSync;
      fs.readFileSync = (file, ...rest) => {
        if (file === t.config.configFile) throw Object.assign(new Error(`${code}: read failed`), { code });
        return realRead(file, ...rest);
      };
      try {
        await t.daemon._reload();
      } finally {
        fs.readFileSync = realRead;
      }
      assertUntouched(t);
      assert.ok(t.seen.log.some((l) => l.includes(code)), 'the line says why');
    });
  }

  it('a later good read is applied: the reload after a bad one removes what was removed', async () => {
    const t = running();
    const good = fs.readFileSync(t.config.configFile, 'utf8');
    fs.writeFileSync(t.config.configFile, '');
    await t.daemon._reload();
    assertUntouched(t);

    fs.writeFileSync(t.config.configFile, good);
    t.config.removeAgent('reviewer');
    await t.daemon._reload();
    assert.deepEqual(t.seen.stopped, ['reviewer']);
    assert.equal(exists(`sessions/${WS}_reviewer.json`), false);
    assert.ok(exists(`sessions/${WS}_writer_codex.json`));
  });

  it('a config cut short inside the agents list stops the agents past the cut but deletes nothing', async () => {
    const t = running();
    // What a writer leaves when it stops mid-file: no networks section.
    fs.writeFileSync(t.config.configFile, 'version: 2\nagents:\n- name: writer\n  type: codex\n  role: worker\n');
    await t.daemon._reload();
    assert.deepEqual(t.seen.stopped, ['reviewer']);
    assert.deepEqual(FILES.filter((f) => !exists(f)), []);
  });

  it('a valid config with one agent removed: only that agent goes', async () => {
    const t = running();
    t.config.removeAgent('reviewer');
    await t.daemon._reload();
    assert.deepEqual(t.seen.stopped, ['reviewer']);
    assert.equal(exists(`sessions/${WS}_reviewer.json`), false);
    assert.equal(exists(`cursors/${WS}__reviewer.json`), false);
    assert.ok(exists(`sessions/${WS}_writer_codex.json`));
    assert.ok(exists(`cursors/${WS}__writer.json`));
    assert.deepEqual([...t.daemon._cachedAgentNames], ['writer']);
  });

  it('a valid config listing no agents: the last agents were removed', async () => {
    const t = running();
    t.config.removeAgent('reviewer');
    t.config.removeAgent('writer');
    assert.match(fs.readFileSync(t.config.configFile, 'utf8'), /^agents: \[\]$/m);
    await t.daemon._reload();
    assert.deepEqual(t.seen.stopped.sort(), ['reviewer', 'writer']);
    assert.deepEqual(FILES.filter((f) => exists(f)), []);
    assert.equal(t.daemon._cachedAgentNames.size, 0);
  });
});

describe('Config.read', () => {
  const { Config } = require('../src/config');

  it('tells a config with no agents from a file that is not one', () => {
    const config = new Config(root);
    assert.equal(config.read().ok, false); // missing
    assert.deepEqual(config.load(), { version: 2, agents: [], networks: [] });

    config.save({ version: 2, agents: [], networks: [] });
    assert.deepEqual(config.read(), { ok: true, complete: true, config: { version: 2, agents: [], networks: [] }, error: null });

    fs.writeFileSync(config.configFile, '');
    const empty = config.read();
    assert.equal(empty.ok, false);
    assert.match(empty.error, /empty/);
    assert.deepEqual(config.load(), { version: 2, agents: [], networks: [] });

    fs.writeFileSync(config.configFile, 'agents:\n- name: a\n  type: claude\n');
    const cut = config.read();
    assert.equal(cut.ok, true);
    assert.equal(cut.complete, false);
    assert.deepEqual(cut.config.agents, [{ name: 'a', type: 'claude' }]);
  });
});

describe('AgentConnector.removeAgent when the config read fails', () => {
  it('deletes nothing when the agents to keep cannot be read', () => {
    const connector = new AgentConnector({ configDir: root });
    connector.addAgent({ name: 'foo', type: 'codex' });
    connector.addAgent({ name: 'foo_bar', type: 'claude' });
    const mine = touch(`sessions/${WS}_foo_codex.json`);
    const theirs = touch(`sessions/${WS}_foo_bar.json`); // foo_bar's map, named like foo's "bar" one
    const realRead = connector.config.read.bind(connector.config);
    let reads = 0;
    // The read for the keep list (after the removal was saved) fails.
    connector.config.read = () => (++reads > 2
      ? { ok: false, complete: false, config: { version: 2, agents: [], networks: [] }, error: 'config file could not be read (ESTALE)' }
      : realRead());

    const result = connector.removeAgent('foo');

    assert.ok(fs.existsSync(mine));
    assert.ok(fs.existsSync(theirs));
    assert.deepEqual(result.unreadable, [{ path: connector.config.configFile, code: 'CONFIG_UNREADABLE' }]);
  });

  it('keeps the files of an agent a failed read did not show', () => {
    const connector = new AgentConnector({ configDir: root });
    connector.addAgent({ name: 'foo', type: 'codex' });
    const mine = touch(`sessions/${WS}_foo_codex.json`);
    fs.writeFileSync(connector.config.configFile, '');
    assert.deepEqual(connector.removeAgent('foo'), { success: true });
    assert.ok(fs.existsSync(mine));
  });
});
