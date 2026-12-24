'use strict';

/**
 * User report, 2026-12: on Windows the Codex app's thread list was full of
 * unread threads titled "hi", under the project named after the home folder.
 * They were the connection test's: it runs every hour or two, and each
 * `codex exec … hi` was saved like a conversation. Claude Code and CodeBuddy
 * saved theirs too.
 */

const { after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { probeAgentType, CODE } = require('../src/probe');

const REGISTRY = require('../registry.json');
const FLAG = { codex: '--ephemeral', claude: '--no-session-persistence', codebuddy: '--no-session-persistence' };
// What each CLI printed for a flag it does not know (Codex 0.80.0, Claude Code
// 2.0.30, CodeBuddy 2.191.5), and its exit code.
const UNKNOWN = {
  codex: (f) => [`error: unexpected argument '${f}' found\n\n  tip: a similar argument exists: '--experimental-json'\n\nUsage: codex exec --json [PROMPT]\n`, 2],
  claude: (f) => [`error: unknown option '${f}'\n`, 1],
  codebuddy: (f) => [`error: unknown option '${f}'\n`, 1],
};

const dirs = [];
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

/**
 * A stand-in CLI that logs each run's arguments and "saves a session" unless
 * told not to. `old` rejects the no-session flag, after printing `warns`,
 * in the words the real CLI used or in `says`;
 * `fail` is what a run prints, on `to`, before exiting 1.
 */
function fakeCli(type, { old = false, warns = '', fail = '', to = 'stderr', says = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-session-'));
  dirs.push(dir);
  const script = path.join(dir, 'cli.js');
  const [seen, exit] = UNKNOWN[type](FLAG[type]);
  const text = says === null ? seen : says;
  fs.writeFileSync(script, `
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const log = (name, line) => fs.appendFileSync(path.join(__dirname, name), line + '\\n');
log('runs', JSON.stringify(args));
const quiet = args.includes(${JSON.stringify(FLAG[type])});
if (quiet && ${old}) { process.stderr.write(${JSON.stringify(warns + text)}); process.exit(${exit}); }
if (!quiet) log('sessions', 'hi');
if (${JSON.stringify(fail)}) { process.${to}.write(${JSON.stringify(fail)}); process.exit(1); }
console.log('Hello!');
`);
  let bin = path.join(dir, `${type}.cmd`);
  if (process.platform === 'win32') {
    fs.writeFileSync(bin, `@"${process.execPath}" "%~dp0cli.js" %*\r\n`);
  } else {
    bin = path.join(dir, type);
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    fs.chmodSync(bin, 0o755);
  }
  const lines = (name) => {
    try { return fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n'); } catch { return []; }
  };
  return { bin, dir, runs: () => lines('runs').map((l) => JSON.parse(l)), sessions: () => lines('sessions').length };
}

function probe(type, cli, { entry = REGISTRY.find((e) => e.name === type), binary = cli.bin } = {}) {
  return probeAgentType({
    registry: { getEntry: () => entry, getResolveRules: () => [] },
    healthCheck: () => ({ installed: true, ready: true, binary }),
    getAgentEnv: () => ({}),
    resolveAgentEnv: () => ({}),
  }, type, { agentEnv: { CODEX_HOME: cli.dir }, timeoutMs: 20000 });
}

for (const type of Object.keys(FLAG)) {
  describe(`the ${type} connection test`, () => {
    it('leaves no session behind', async () => {
      const cli = fakeCli(type);
      const r = await probe(type, cli);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(cli.sessions(), 0);
      assert.equal(cli.runs().length, 1);
      assert.deepEqual(cli.runs()[0].slice(-2), [FLAG[type], 'hi']);
    });

    // A registry of the user's own, or a later one of ours. Codex 0.177.3
    // refuses the flag given twice, before any model call.
    it('gives the flag once when the registry already has it', async () => {
      const own = REGISTRY.find((e) => e.name === type);
      const args = Object.freeze([...own.probe.args.slice(0, -1), FLAG[type], 'hi']);
      const cli = fakeCli(type);
      const r = await probe(type, cli, { entry: { ...own, probe: { ...own.probe, args } } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(cli.runs().length, 1);
      assert.equal(cli.runs()[0].filter((a) => a === FLAG[type]).length, 1, cli.runs()[0].join(' '));
      assert.equal(cli.runs()[0].at(-1), 'hi');
      assert.equal(cli.sessions(), 0);
    });

    it('still tests a CLI too old to know the flag', async () => {
      const cli = fakeCli(type, { old: true });
      const r = await probe(type, cli);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.message, 'Responded');
      const [first, second] = cli.runs();
      assert.equal(cli.runs().length, 2);
      assert.deepEqual(second, first.filter((a) => a !== FLAG[type]));
    });

    it('still tests one that warns about something else first', async () => {
      for (const warns of [
        'WARNING: proceeding, even though we could not update PATH: Access is denied. (os error 5)\n',
        '(node:4321) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.\n(Use `node --trace-deprecation ...` to show where the warning was created)\n',
      ]) {
        const cli = fakeCli(type, { old: true, warns });
        const r = await probe(type, cli);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(cli.runs().length, 2);
      }
    });

    // Only two wordings were seen in the field. A version that says it another
    // way must still pass its test, not read as broken.
    it('still tests a CLI that words its refusal differently', async () => {
      const name = FLAG[type].replace(/^-+/, '');
      for (const text of [
        `Error: unknown option '${FLAG[type]}'\n`,
        `error: unknown option \`${FLAG[type]}'\n`,
        `error: unrecognized option '${FLAG[type]}'\n`,
        `Unknown argument: ${name}\n`,
        `error: Found argument '${FLAG[type]}' which wasn't expected, or isn't valid in this context\n`,
      ]) {
        const cli = fakeCli(type, { old: true, says: text });
        const r = await probe(type, cli);
        assert.equal(r.ok, true, `${text} ${JSON.stringify(r)}`);
        assert.equal(cli.runs().length, 2, text);
      }
    });

    it('does not run twice when a server refuses with parser-like words', async () => {
      for (const fail of [
        `API Error: 400 unknown option ${FLAG[type]}`,
        `request failed with status 400: unknown argument ${FLAG[type]}`,
        `{"error":"unknown option ${FLAG[type]}"}`,
      ]) {
        const cli = fakeCli(type, { fail });
        const r = await probe(type, cli);
        assert.equal(r.ok, false, fail);
        assert.equal(cli.runs().length, 1, fail);
        assert.equal(cli.sessions(), 0);
      }
    });

    // A CLI that took the flag and got as far as the server: a second run would
    // ask the model again and save the session.
    it('does not run twice when another error mentions the flag', async () => {
      for (const [fail, code] of [
        [`API Error: 401 Invalid API key (argv: ${FLAG[type]} hi)`, CODE.INVALID_API_KEY],
        [`ERROR: {"error":{"message":"Request rejected by proxy (request label: ${FLAG[type]})","type":"invalid_request_error"}}`, CODE.CLI_ERROR],
        [`ERROR: {"error":{"message":"error: unknown option '${FLAG[type]}'"}}`, CODE.CLI_ERROR],
        // Codex puts "ERROR: " before what the server said; its parser writes "error: ".
        [`ERROR: unexpected argument '${FLAG[type]}' found`, CODE.CLI_ERROR],
      ]) {
        const cli = fakeCli(type, { fail });
        const r = await probe(type, cli);
        assert.equal(r.code, code, JSON.stringify(r));
        assert.equal(cli.runs().length, 1, fail);
        assert.equal(cli.sessions(), 0);
      }
    });

    it("does not run twice when a line of the server's error reads like the parser's", async () => {
      const refusal = UNKNOWN[type](FLAG[type])[0].split('\n')[0];
      for (const to of ['stdout', 'stderr']) {
        const cli = fakeCli(type, { to, fail: `API Error: 400 Request rejected by proxy\n${refusal}\n` });
        const r = await probe(type, cli);
        assert.equal(r.code, CODE.CLI_ERROR, JSON.stringify(r));
        assert.equal(cli.runs().length, 1, to);
        assert.equal(cli.sessions(), 0);
      }
    });

    it('does not run twice for a failure of any other kind', async () => {
      const cli = fakeCli(type, { fail: 'API Error: 401 Invalid API key' });
      const r = await probe(type, cli);
      assert.equal(r.code, CODE.INVALID_API_KEY, JSON.stringify(r));
      assert.equal(cli.runs().length, 1);
      assert.equal(cli.sessions(), 0);
    });
  });
}

describe('the connection test by command line (CLI installed, its path unknown)', () => {
  for (const old of [false, true]) {
    it(old ? 'falls back for an old CLI' : 'leaves no session behind', async () => {
      const cli = fakeCli('claude', { old });
      const entry = { name: 'claude', label: 'Claude Code', check_ready: { alt_check: `${cli.bin} --print hi` } };
      const r = await probe('claude', cli, { entry, binary: null });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(cli.runs(), [['--print', FLAG.claude, 'hi'], ...(old ? [['--print', 'hi']] : [])]);
    });
  }
});

describe('agents without such a flag', () => {
  it('run exactly what the registry says', async () => {
    const cli = fakeCli('claude');
    const r = await probe('gemini', cli);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(cli.runs(), [['-p', 'hi']]);
  });
});
