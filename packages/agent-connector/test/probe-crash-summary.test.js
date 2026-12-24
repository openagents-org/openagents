'use strict';

// Daily errors dashboard, 2026-11-24: a probe child that died without a word
// was reported as "probe failed".
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { probeCrashSummary, parseProbeOutput } = require('../src/daemon');

describe('probeCrashSummary', () => {
  it('keeps the line that names the error', () => {
    const stderr = "node:internal/modules/cjs/loader:1433\n  throw err;\n  ^\n\nError: Cannot find module 'yaml'\n    at Module._resolveFilename";
    assert.equal(probeCrashSummary(stderr, { code: 1 }), "Error: Cannot find module 'yaml'");
  });

  it('says it was stopped even next to a stray warning', () => {
    assert.equal(
      probeCrashSummary('(node:1234) ExperimentalWarning: something', { code: null, signal: 'SIGKILL' }),
      'The test process was stopped (SIGKILL) before it reported a result',
    );
    // Daily errors dashboard, 2026-12-24.
    const dep = '(node:2928) [DEP0190] DeprecationWarning: Passing args to a child process with shell option true can lead to security vulnerabilities\n(Use `node --trace-deprecation ...` to show where the warning was created)';
    assert.equal(probeCrashSummary(dep, { code: 3 }), 'The test process exited with code 3 before it reported a result');
    assert.equal(probeCrashSummary(`${dep}\nout of memory`, { code: 3 }), 'out of memory');
  });

  it('names the exit code or signal when nothing was said', () => {
    assert.equal(probeCrashSummary('', { code: 3 }), 'The test process exited with code 3 before it reported a result');
    assert.equal(probeCrashSummary('', { code: null, signal: 'SIGKILL' }), 'The test process was stopped (SIGKILL) before it reported a result');
    assert.equal(probeCrashSummary(''), 'The test process ended before it reported a result');
  });
});

describe('parseProbeOutput', () => {
  it('reads the verdict on the last line after other output', () => {
    const out = '(node:1) DeprecationWarning: punycode\n{"ok":false,"code":"invalid_api_key"}\n';
    assert.deepEqual(parseProbeOutput(out), { ok: false, code: 'invalid_api_key' });
  });

  it('reads a verdict printed across several lines', () => {
    assert.deepEqual(parseProbeOutput('{\n  "ok": true\n}'), { ok: true });
  });

  it('is null when there is no verdict', () => {
    assert.equal(parseProbeOutput(''), null);
    assert.equal(parseProbeOutput('Segmentation fault'), null);
  });
});

// Daily errors dashboard, 2026-12-14: "exited with code 3221225794".
describe('probeCrashSummary on Windows', () => {
  const { windowsCrash } = require('../src/daemon');

  it('says what a Windows crash status means', () => {
    assert.equal(probeCrashSummary('', { code: 3221225794 }),
      'The test process exited with code 3221225794 (0xC0000142: a DLL failed to initialize as it started) before it reported a result');
    assert.match(probeCrashSummary('', { code: -1073741819 }), /\(0xC0000005: it crashed \(access violation\)\)/);
    assert.equal(probeCrashSummary('', { code: 1 }), 'The test process exited with code 1 before it reported a result');
  });

  it('has a next step that fits each status', () => {
    assert.match(windowsCrash(3221225794).fix, /security software|low on memory/);
    assert.match(windowsCrash(0xC0000135).fix, /Visual C\+\+ Redistributable/);
    assert.match(windowsCrash(0xC000001D).fix, /processor/);
    assert.doesNotMatch(windowsCrash(0xC0000409).fix, /security software/);
    assert.equal(windowsCrash(1), null);
    assert.equal(windowsCrash(null), null);
  });
});
