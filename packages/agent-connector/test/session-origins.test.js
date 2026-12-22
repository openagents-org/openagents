'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const realHome = os.homedir();
const home = require('./helpers/temp-home').useTempHome('oa-origins-');
const { openAgentsHomes, rememberWorkspaceSessions, workspaceSessionIds } = require('../src/session-origins');

function filesUnder(dir) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(p);
    }
  })(dir);
  return out;
}

describe('session origins', () => {
  it('remembers workspace sessions only under the home the environment points at', () => {
    const id = `origins-test-${process.pid}-${Date.now()}`;
    assert.deepEqual(openAgentsHomes(), [path.join(home, '.openagents')]);
    rememberWorkspaceSessions('claude', [id]);
    assert.deepEqual(filesUnder(home), [path.join(home, '.openagents', 'sessions', 'workspace-claude.ids')]);
    assert.ok(workspaceSessionIds('claude').has(id));
    const real = path.join(realHome, '.openagents', 'sessions', 'workspace-claude.ids');
    if (realHome !== home && fs.existsSync(real)) assert.ok(!fs.readFileSync(real, 'utf8').includes(id));
  });

  it('reads the home of an environment passed in rather than the process one', () => {
    const other = fs.mkdtempSync(path.join(home, 'other-'));
    fs.mkdirSync(path.join(other, '.openagents', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(other, '.openagents', 'sessions', 'workspace-codex.ids'), 'other-id\n');
    const env = process.platform === 'win32' ? { USERPROFILE: other } : { HOME: other };
    assert.deepEqual(openAgentsHomes(env), [path.join(other, '.openagents')]);
    assert.deepEqual([...workspaceSessionIds('codex', env)], ['other-id']);
    assert.ok(!workspaceSessionIds('codex').has('other-id'));
  });
});
