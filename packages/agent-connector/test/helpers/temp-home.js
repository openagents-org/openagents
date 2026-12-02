'use strict';

// Points HOME and USERPROFILE at a fresh temp dir for the rest of a test file,
// so adapters that record session maps or workspace session IDs write there
// and never to the developer's real ~/.openagents. Restored after the file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { after } = require('node:test');

const VARS = ['HOME', 'USERPROFILE', 'OPENAGENTS_HOME'];

function useTempHome(prefix = 'oa-home-') {
  const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.OPENAGENTS_HOME;
  after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

module.exports = { useTempHome };
