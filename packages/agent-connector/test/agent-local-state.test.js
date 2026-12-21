'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { forgetAgentLocalState } = require('../src/agent-local-state');
const { AgentConnector } = require('../src/index');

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
    assert.deepEqual(forgetAgentLocalState('ghost', { root }), []);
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
});
