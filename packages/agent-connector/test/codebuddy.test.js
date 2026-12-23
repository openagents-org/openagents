'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CodeBuddyAdapter = require('../src/adapters/codebuddy');
const { ADAPTER_MAP, createAdapter } = require('../src/adapters');

// ---------------------------------------------------------------------------
// A mock CodeBuddy CLI: a Node script that records how it was invoked and emits
// the real stream-json sequence (system/init → assistant → result), so the
// adapter's spawn → pipe-prompt → parse → reply path runs with no real CLI,
// account, or network.
//
// The scenarios are transcripts of what the actual CLI 2.142.0 produced, most
// importantly the failing ones: it exits **0** with `is_error: true` in the
// result frame, and a hard startup failure writes to stderr and exits 0 with no
// frames at all.
// ---------------------------------------------------------------------------
let tmpRoot;
let fakeBin;
let capturePath;

const FAKE_SCRIPT = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write((process.env.FAKE_VERSION || '2.142.0') + '\\n');
  process.exit(0);
}
const w = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const sid = process.env.FAKE_SESSION_ID || 'sess-abc';
const pm = args.indexOf('--permission-mode');
const mode = process.env.FAKE_REPORTED_MODE || (pm !== -1 ? args[pm + 1] : 'bypassPermissions');
const init = () => w({ type: 'system', subtype: 'init', session_id: sid, model: 'default-model',
                       permissionMode: mode, mcp_servers: [], tools: [] });

let stdin = '';
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  if (process.env.FAKE_CAPTURE) {
    fs.writeFileSync(process.env.FAKE_CAPTURE, JSON.stringify({ args, stdin, env: {
      DISABLE_AUTOUPDATER: process.env.DISABLE_AUTOUPDATER || null,
      CODEBUDDY_INTERNET_ENVIRONMENT: process.env.CODEBUDDY_INTERNET_ENVIRONMENT || null,
      CODEBUDDY_AUTH_TOKEN: process.env.CODEBUDDY_AUTH_TOKEN || null,
    } }));
  }
  const scenario = process.env.FAKE_SCENARIO || 'success';
  const resumed = args.includes('--resume');

  if (scenario === 'success') {
    init();
    w({ type: 'system', subtype: 'status', status: null });
    w({ type: 'file-history-snapshot', id: 'fh-1' });
    w({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Reading the file.' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'src/app.js' } },
    ] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Done - read src/app.js.',
        session_id: sid, num_turns: 2, duration_ms: 12 });
    process.exit(0);
  }
  if (scenario === 'auth') {
    // Verified shape: exit code 0, failure only in the result frame.
    init();
    w({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid,
        errors: ['401 unauthorized'], errors_info: [{ status: 401, code: 401, category: 'auth', details: '401' }] });
    process.exit(0);
  }
  if (scenario === 'startup_error') {
    // A hard failure before any frame: stderr only, and still exit 0.
    process.stderr.write('502 连接被拒绝：可能是代理未启动\\n');
    process.exit(0);
  }
  if (scenario === 'stale_resume') {
    // A resume of a session the CLI no longer has: nothing on stdout at all.
    if (resumed) process.exit(1);
    init();
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Fresh answer.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'text_then_failure') {
    init();
    w({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid,
        result: 'Half an answer.', errors: [], errors_info: [{ status: 429, category: 'quota' }] });
    process.exit(0);
  }
  if (scenario === 'empty_result') {
    init();
    w({ type: 'assistant', message: { content: [{ type: 'text', text: 'The answer is 42.' }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'denied') {
    // What a field run looks like: two refused calls, then an answer that
    // reads as if the work was done, on a run that ends "success".
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Write', input: { file_path: 'ip.xlsx' } }] } });
    w({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text',
        text: 'Permission to use Write has been denied because this tool requires approval but permission prompts are not available in non-interactive mode.' }] }] },
        parent_tool_use_id: null, session_id: sid });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c2', name: 'PowerShell', input: { command: 'Get-Item ip.xlsx' } }] } });
    w({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: [{ type: 'text',
        text: 'Permission to use PowerShell has been denied because this tool requires approval but permission prompts are not available in non-interactive mode.' }] }] },
        parent_tool_use_id: null, session_id: sid });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'I have updated the sheet.', session_id: sid,
        permission_denials: [] });
    process.exit(0);
  }
  if (scenario === 'denied_then_retried') {
    // The sheet refused by a file rule, then written on a second try.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'C:\\\\work\\\\ip.xlsx' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1',
        content: [{ type: 'text', text: 'Permission to edit C:\\\\work\\\\ip.xlsx has been denied.' }] }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: 'C:/work/ip.xlsx' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w2',
        content: [{ type: 'text', text: 'File created successfully at C:/work/ip.xlsx' }] }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Updated ip.xlsx.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'denied_then_other_file') {
    // The sheet refused, a copy written somewhere else, and an answer that
    // calls it done.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'C:/locked/ip.xlsx' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1',
        content: [{ type: 'text', text: 'Permission to edit C:/locked/ip.xlsx has been denied.' }] }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: 'D:/work/ip.xlsx' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w2',
        content: [{ type: 'text', text: 'File created successfully at D:/work/ip.xlsx' }] }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Updated the sheet.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'retry_failed') {
    // A command refused, then run again and failing (exit 1): the outer
    // is_error stays false, as CodeBuddy 2.188.1 sends it.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p1', name: 'PowerShell', input: { command: 'Set-Content ip.csv x' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p1',
        content: 'Permission to use PowerShell has been denied because this tool requires approval.' }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p2', name: 'PowerShell', input: { command: 'Set-Content ip.csv x' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p2', is_error: false, content: 'Access to the path is denied.',
        _meta: { rawResponse: { exitCode: 1, signal: null, interrupted: false, is_error: true, error: 'Command exited with code 1' } } }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Wrote ip.csv.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'edit_other_passage') {
    // One edit refused, a different edit of the same file made instead.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/srv/a.md', old_string: 'intro', new_string: 'Intro' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'Permission to edit /srv/a.md has been denied.' }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e2', name: 'Edit', input: { file_path: '/srv/a.md', old_string: 'outro', new_string: 'Outro' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e2', content: 'The file /srv/a.md has been updated.' }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Capitalized the intro.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'other_case_path') {
    // Report.md refused; report.md (another file on Linux) written.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '/srv/Report.md', content: 'x' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'Permission to edit /srv/Report.md has been denied.' }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: '/srv/report.md', content: 'x' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w2', content: 'File created successfully at /srv/report.md' }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Wrote Report.md.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'retry_progress_then_failed') {
    // ViewImage refused, retried, reporting progress first and failing last.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'v1', name: 'ViewImage', input: { file_path: '/srv/chart.png' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'v1', content: 'Permission to read /srv/chart.png has been denied.' }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'v2', name: 'ViewImage', input: { file_path: '/srv/chart.png' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'v2', is_error: false, content: 'Loading image…' }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'v2', is_error: true, content: 'Could not decode image' }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'The chart shows growth.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'windows_case_path') {
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'C:/Work/Report.md', content: 'x' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'Permission to edit C:/Work/Report.md has been denied.' }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: 'C:/Work/report.md', content: 'x' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w2', content: 'File created successfully at C:/Work/report.md' }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Wrote Report.md.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'robocopy_retry') {
    // A copy refused, then run again: Robocopy exits 1 for "files copied",
    // which CodeBuddy reports as success (tool_error_code "0").
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'PowerShell', input: { command: 'robocopy C:\\\\src D:\\\\dst ip.xlsx' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1',
        content: 'Permission to use PowerShell has been denied because this tool requires approval.' }] } });
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r2', name: 'PowerShell', input: { command: 'robocopy C:\\\\src D:\\\\dst ip.xlsx' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r2', is_error: false, content: 'Files : 1 1',
        _meta: { rawResponse: { exitCode: 1, signal: null, interrupted: false, tool_error_code: '0' } } }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Copied ip.xlsx.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'shell_reads_old_log') {
    // PowerShell printing a log that opens with an old PowerShell refusal. It
    // ran (exit code 0), so it is output.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p1', name: 'PowerShell', input: { command: 'Get-Content agent.log' } }] } });
    w({ type: 'user', _meta: { title: 'PowerShell', rawResponse: { exitCode: 0, signal: null, interrupted: false } },
        message: { content: [{ type: 'tool_result', tool_use_id: 'p1',
        content: [{ type: 'text', text: 'Permission to use PowerShell has been denied because this tool requires approval.' }],
        _meta: { rawResponse: { exitCode: 0, signal: null, interrupted: false } } }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'The log has one old refusal.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'reads_old_log') {
    // A Read of a log whose first line is an old refusal: not a refusal now.
    init();
    w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'agent.log' } }] } });
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1',
        content: 'Permission to use PowerShell has been denied because this tool requires approval.\\nretrying' }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'The log shows one old refusal.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'denied_by_host') {
    // The list the result frame carries when an SDK host refused the call,
    // and the same call seen in its tool result: counted once.
    init();
    w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'h1',
        content: 'Permission to use Write has been denied.' }] } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Saved.', session_id: sid,
        permission_denials: [{ tool_name: 'Write', tool_use_id: 'h1', tool_input: {} },
                             { tool_name: 'ImageGen', tool_use_id: 'h2', tool_input: {} }] });
    process.exit(0);
  }
  if (scenario === 'refused_acting_tools' || scenario === 'refused_read' || scenario === 'refused_mcp') {
    // The same refusals whatever mode the run is in: writes, a command and
    // leaving plan mode; a plain read; an MCP tool.
    const calls = scenario === 'refused_read'
      ? [['Read', { file_path: 'notes.md' }]]
      : scenario === 'refused_mcp'
        ? [['mcp__openagents-workspace__workspace_write_file', { path: 'a.md' }], ['mcp__openagents-workspace__workspace_write_file', { path: 'b.md' }]]
        : [['Write', { file_path: 'plan.md' }], ['Edit', { file_path: 'src/app.js', old_string: 'a', new_string: 'b' }],
           ['Bash', { command: 'npm test' }], ['ExitPlanMode', { plan: 'the plan' }]];
    init();
    calls.forEach(([name, input], i) => {
      w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p' + i, name, input }] } });
      w({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p' + i, content: [{ type: 'text',
          text: 'Permission to use ' + name + ' has been denied because the session is in ' + mode + ' mode.' }] }] } });
    });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Here is the plan.', session_id: sid });
    process.exit(0);
  }
  if (scenario === 'unknown_frames') {
    init();
    w({ type: 'brand_new_frame', payload: { a: 1 } });
    w({ type: 'result', subtype: 'success', is_error: false, result: 'Survived.', session_id: sid });
    process.exit(0);
  }
  process.exit(0);
});
`;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-codebuddy-'));
  fakeBin = path.join(tmpRoot, 'fake-codebuddy.js');
  fs.writeFileSync(fakeBin, FAKE_SCRIPT, { mode: 0o755 });
  capturePath = path.join(tmpRoot, 'capture.json');
});

const SESSIONS_FILE = path.join(
  os.homedir(), '.openagents', 'sessions', 'ws-cb-test_cb-bot_codebuddy.json',
);

after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(SESSIONS_FILE, { force: true }); } catch {}
});

beforeEach(() => {
  try { fs.rmSync(capturePath, { force: true }); } catch {}
  try { fs.rmSync(SESSIONS_FILE, { force: true }); } catch {}
});

function makeAdapter(extra = {}) {
  const a = new CodeBuddyAdapter({
    workspaceId: 'ws-cb-test',
    channelName: 'thread',
    token: 'token',
    agentName: 'cb-bot',
    endpoint: 'https://example.invalid',
    agentEnv: {
      ...(extra.agentEnv || {}),
      FAKE_CAPTURE: capturePath,
      FAKE_SCENARIO: extra.scenario || 'success',
      ...(extra.fakeVersion ? { FAKE_VERSION: extra.fakeVersion } : {}),
      ...(extra.reportedMode ? { FAKE_REPORTED_MODE: extra.reportedMode } : {}),
    },
    workingDir: extra.workingDir || tmpRoot,
  });
  a._captured = { thinking: [], status: [], response: [], statusKinds: [], error: [], todos: [], logs: [] };
  a.sendThinking = async (_c, t) => { a._captured.thinking.push(t); };
  a.sendStatus = async (_c, t) => { a._captured.status.push(t); };
  a.sendResponse = async (_c, t, o = {}) => {
    a._captured.response.push(t);
    a._captured.statusKinds.push(o.statusKind || 'completed');
  };
  a.sendError = async (_c, t) => { a._captured.error.push(t); };
  a.sendTodos = async (_c, t) => { a._captured.todos.push(t); };
  a._log = (m) => { a._captured.logs.push(String(m)); };
  a.getBrowserEnabled = async () => false;
  a.client = {
    getSession: async () => ({ title: 'Session 1', titleManuallySet: false, resumeFrom: null }),
    updateSession: async () => ({}),
    getRecentMessages: async () => [],
  };
  a._findCodeBuddyBinary = () => fakeBin;
  // Run the mock under THIS interpreter. Without it the adapter executes the
  // .js directly, which only works where the shebang can resolve `node` — and
  // the spawn env is the agent's env, so on a CI runner that fails with 127.
  a._findNodeBin = () => process.execPath;
  if (extra.mode) a._mode = extra.mode;
  return a;
}

const readCapture = (a) => {
  if (!fs.existsSync(capturePath)) {
    const d = a && a._captured;
    throw new Error(
      'the mock CLI never wrote its capture file — it did not run to completion.\n' +
      `  errors:    ${JSON.stringify(d && d.error)}\n` +
      `  responses: ${JSON.stringify(d && d.response)}\n` +
      `  adapter log:\n    ${((d && d.logs) || []).join('\n    ')}`,
    );
  }
  return JSON.parse(fs.readFileSync(capturePath, 'utf-8'));
};

const send = (a, content = 'do the thing') =>
  a._handleMessage({ content, sessionId: 'thread', senderType: 'human', senderName: 'user' });

describe('CodeBuddyAdapter — registration', () => {
  it('is reachable through the adapter registry', () => {
    assert.ok(ADAPTER_MAP.codebuddy);
    const a = createAdapter('codebuddy', {
      workspaceId: 'w', channelName: 'c', token: 't', agentName: 'n', endpoint: 'https://e', agentEnv: {},
    });
    assert.equal(a.constructor.name, 'CodeBuddyAdapter');
  });
});

describe('CodeBuddyAdapter — headless invocation', () => {
  it('pipes the prompt over stdin and keeps it out of argv', async () => {
    const a = makeAdapter();
    await send(a, 'refactor the auth module');
    const cap = readCapture(a);
    assert.ok(cap.stdin.includes('refactor the auth module'));
    assert.equal(cap.args[cap.args.indexOf('-p') + 1], '--output-format');
    assert.ok(!cap.args.some((x) => x.includes('refactor the auth module')));
  });

  it('sends the workspace briefing and the MCP config that carries the tools', async () => {
    const a = makeAdapter();
    await send(a);
    const cap = readCapture(a);
    const brief = cap.args[cap.args.indexOf('--append-system-prompt') + 1];
    assert.ok(brief.includes('cb-bot'), 'the briefing must name the agent');
    const mcpPath = cap.args[cap.args.indexOf('--mcp-config') + 1];
    assert.ok(mcpPath, 'the run must be given an MCP config');
    // Written 0600 into an OpenAgents-owned directory, and deleted after the
    // run — it carries the workspace token.
    assert.ok(mcpPath.includes(path.join('.openagents', 'mcp-configs')));
    assert.equal(fs.existsSync(mcpPath), false, 'the token-bearing config must not outlive the run');
  });

  it('disables the self-updater for the child', async () => {
    // A background update would swap the CLI, and the stream contract with it,
    // under a daemon that is mid-run.
    const a = makeAdapter();
    await send(a);
    assert.equal(readCapture(a).env.DISABLE_AUTOUPDATER, '1');
  });

  it('routes to the China site when the agent is configured for it', async () => {
    const a = makeAdapter({ agentEnv: { CODEBUDDY_REGION: 'china' } });
    await send(a);
    assert.equal(readCapture(a).env.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal');
  });

  it('runs read-only in plan mode', async () => {
    const a = makeAdapter({ mode: 'plan' });
    await send(a);
    const cap = readCapture(a);
    assert.equal(cap.args[cap.args.indexOf('--permission-mode') + 1], 'plan');
    assert.ok(!cap.args.includes('-y'));
  });

  it('passes the workspace-selected model ahead of the configured one', async () => {
    const a = makeAdapter({ agentEnv: { CODEBUDDY_MODEL: 'configured-model' } });
    a.workspaceModel = 'picked-model';
    await send(a);
    assert.equal(readCapture(a).args[readCapture(a).args.indexOf('--model') + 1], 'picked-model');
  });

  it('refuses to run on a model id with shell metacharacters', async () => {
    for (const bad of ['m & calc', 'm" --resume x', 'm\nnext', 'm|x']) {
      try { fs.rmSync(capturePath, { force: true }); } catch {}
      const a = makeAdapter();
      a.workspaceModel = bad;
      await send(a);
      assert.ok(!fs.existsSync(capturePath), 'the CLI must not run at all');
      assert.match(a._captured.error.at(-1) || '', /Invalid CodeBuddy model id/);
    }
  });
});

describe('CodeBuddyAdapter — shim targets handed to Node', () => {
  it('accepts JavaScript files and node-shebang scripts only', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'targets-'));
    const write = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
    const a = makeAdapter();
    assert.equal(a._isNodeScript(write('cli.js', '')), true);
    assert.equal(a._isNodeScript(write('cli.cjs', '')), true);
    assert.equal(a._isNodeScript(write('codebuddy', '#!/usr/bin/env node\n')), true);
    assert.equal(a._isNodeScript(write('codebuddy-code.cmd', '@ECHO off\r\n"%~dp0cli.js" %*\r\n')), false);
    assert.equal(a._isNodeScript(write('tool', '#!/bin/sh\n')), false);
    assert.equal(a._isNodeScript(dir), false);
    assert.equal(a._isNodeScript(path.join(dir, 'missing.js')), false);
  });
});

describe('CodeBuddyAdapter — Windows npm shim', { skip: process.platform !== 'win32' }, () => {
  // npm's global layout: the .cmd shim forwards to the package's extensionless
  // bin, after a node.exe probe. Spawned through cmd.exe the multi-line system
  // prompt is cut at its first newline and --model / --resume behind it are
  // lost, so the adapter has to run that script under Node itself.
  const makeShim = () => {
    const npmDir = path.join(tmpRoot, 'npm global');
    const entry = path.join(npmDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, FAKE_SCRIPT);
    const cmd = path.join(npmDir, 'codebuddy.cmd');
    fs.writeFileSync(cmd, [
      '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  '
        + '"%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*',
    ].join('\r\n'));
    return { cmd, entry };
  };

  it('runs the script behind the shim under Node', () => {
    const { cmd, entry } = makeShim();
    const a = makeAdapter();
    assert.deepEqual(a._spawnableCmd(cmd, ['-p']), [process.execPath, entry, '-p']);
  });

  // Wrappers of the user's own are run whole through cmd.exe, in their own
  // order. That path needs the system Path to find cmd.exe, and cmd.exe /c
  // cannot take a quoted script path with spaces — a limit develop shares — so
  // these fixtures live in a directory without one.
  const makeWrapper = (name, lines, files = {}) => {
    const dir = path.join(tmpRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    const cmd = path.join(dir, 'codebuddy.cmd');
    fs.writeFileSync(cmd, ['@ECHO off', ...lines, ''].join('\r\n'));
    return cmd;
  };
  const node = `"${process.execPath}"`;

  it('leaves wrappers of its own to cmd.exe', () => {
    const a = makeAdapter();
    const wrappers = [
      makeWrapper('nested-cmd', ['"%~dp0codebuddy-code.cmd" %*'], { 'codebuddy-code.cmd': '' }),
      makeWrapper('preflight-cmd', [`${node} "%~dp0preflight.cjs"`, 'call "%~dp0codebuddy-code.cmd" %*'],
        { 'preflight.cjs': '', 'codebuddy-code.cmd': '' }),
      makeWrapper('preflight-js', [`${node} "%~dp0preflight.cjs"`, `${node} "%~dp0cli.cjs" %*`],
        { 'preflight.cjs': '', 'cli.cjs': '' }),
    ];
    for (const cmd of wrappers) {
      assert.deepEqual(a._spawnableCmd(cmd, ['--version']), ['cmd.exe', '/c', cmd, '--version']);
    }
  });

  // cmd.exe /c re-parses the quoted wrapper path, which breaks when the temp
  // dir itself has a space in it (a profile like C:\Users\Jane Doe).
  it('runs a preflight wrapper whole, so its CLI starts after the preflight', {
    skip: /\s/.test(os.tmpdir()) && 'os.tmpdir() contains a space',
  }, async () => {
    const cmd = makeWrapper('preflight-run', [
      `${node} "%~dp0preflight.cjs"`,
      `${node} "%~dp0cli.js" %*`,
    ], {
      // The CLI refuses to run unless the preflight ran first.
      'preflight.cjs': "require('fs').writeFileSync(require('path').join(__dirname, 'ready'), '1');\n",
      'cli.js': FAKE_SCRIPT.replace("'use strict';",
        "'use strict';\nif (!require('fs').existsSync(require('path').join(__dirname, 'ready'))) process.exit(3);"),
    });
    const { Path, SystemRoot, ComSpec } = process.env;
    const a = makeAdapter({ agentEnv: { Path, SystemRoot, ComSpec } });
    a._findCodeBuddyBinary = () => cmd;
    await send(a, 'through the wrapper');
    const capture = readCapture(a);
    assert.ok(capture.stdin.includes('through the wrapper'), 'the CLI behind the preflight must run');
    assert.ok(capture.env.CODEBUDDY_AUTH_TOKEN === null, 'the mock CLI must not inherit the parent credential');
  });

  it('delivers a model switch, the resume id and the whole briefing on the next turn', async () => {
    const { cmd } = makeShim();
    const a = makeAdapter();
    a._findCodeBuddyBinary = () => cmd;
    a.workspaceModel = 'model-a';
    await send(a);
    assert.equal(readCapture(a).args[readCapture(a).args.indexOf('--model') + 1], 'model-a');

    a.workspaceModel = 'model-b';
    await send(a, 'again');
    const cap = readCapture(a);
    assert.equal(cap.args[cap.args.indexOf('--model') + 1], 'model-b');
    assert.equal(cap.args[cap.args.indexOf('--resume') + 1], 'sess-abc');
    const brief = cap.args[cap.args.indexOf('--append-system-prompt') + 1];
    assert.ok(brief.includes('\n') && brief.includes('cb-bot'), 'the multi-line briefing must arrive whole');
  });
});

describe('CodeBuddyAdapter — replies', () => {
  it('answers from the result frame and streams progress along the way', async () => {
    const a = makeAdapter();
    await send(a);
    assert.deepEqual(a._captured.response, ['Done - read src/app.js.']);
    assert.deepEqual(a._captured.thinking, ['Reading the file.']);
    assert.ok(a._captured.status.some((s) => s.includes('Read › src/app.js')));
    assert.deepEqual(a._captured.error, []);
  });

  it('reports an auth failure even though the CLI exited 0', async () => {
    // The regression this adapter is built around: trusting the exit code here
    // would post an empty answer over a 401.
    const a = makeAdapter({ scenario: 'auth' });
    await send(a);
    assert.deepEqual(a._captured.response, []);
    assert.equal(a._captured.error.length, 1);
    assert.match(a._captured.error[0], /CODEBUDDY_API_KEY/);
    assert.match(a._captured.error[0], /login/i);
  });

  it('reports a startup failure that only reached stderr', async () => {
    const a = makeAdapter({ scenario: 'startup_error' });
    await send(a);
    assert.equal(a._captured.error.length, 1);
    assert.match(a._captured.error[0], /502/);
  });

  it('delivers a partial answer with the reason appended rather than dropping it', async () => {
    // Posted as an error: the run failed even though it said something.
    const a = makeAdapter({ scenario: 'text_then_failure' });
    await send(a);
    assert.equal(a._captured.error.length, 0);
    assert.match(a._captured.response[0], /Half an answer\./);
    assert.match(a._captured.response[0], /rate limited|out of credits/i);
    assert.deepEqual(a._captured.statusKinds, ['error']);
  });

  it('falls back to the streamed text when a clean run summarizes nothing', async () => {
    // Posting "no response generated" over text the user already watched
    // arrive is the worse of the two failures.
    const a = makeAdapter({ scenario: 'empty_result' });
    await send(a);
    assert.deepEqual(a._captured.response, ['The answer is 42.']);
  });

  it('puts refused tools ahead of an answer that reads as done, and does not report it completed', async () => {
    const a = makeAdapter({ scenario: 'denied' });
    await a._handleMessage({ content: 'update the sheet', sessionId: 'thread' });
    assert.equal(a._captured.error.length, 0);
    assert.equal(a._captured.response.length, 1);
    const reply = a._captured.response[0];
    assert.match(reply, /^> CodeBuddy's permission checks blocked `Write`, `PowerShell` in this run, so those steps did not happen/);
    assert.match(reply, /no one to ask/);
    assert.match(reply, /\n\nI have updated the sheet\.$/);
    // Not `completed`: that fires the "task finished" push and lets the
    // workspace hand the request on as done.
    assert.deepEqual(a._captured.statusKinds, ['error']);
    assert.ok(a._captured.logs.some((l) => /CodeBuddy refused Write \(needs approval/.test(l)));
  });

  it('reports a run complete when the refused target was written on a later try', async () => {
    const a = makeAdapter({ scenario: 'denied_then_retried' });
    await a._handleMessage({ content: 'update ip.xlsx', sessionId: 'thread' });
    assert.equal(a._captured.response[0], 'Updated ip.xlsx.');
    assert.deepEqual(a._captured.statusKinds, ['completed']);
    assert.ok(a._captured.logs.some((l) => /CodeBuddy refused Write/.test(l)));
    assert.ok(a._captured.logs.some((l) => /1 refused call\(s\) were made up for/.test(l)));
  });

  it('does not report a run complete because some other file was written instead', async () => {
    const a = makeAdapter({ scenario: 'denied_then_other_file' });
    await a._handleMessage({ content: 'update the sheet', sessionId: 'thread' });
    assert.match(a._captured.response[0], /^> CodeBuddy's permission checks blocked `Write` in this run/);
    assert.deepEqual(a._captured.statusKinds, ['error']);
  });

  for (const [scenario, what] of [
    ['retry_failed', 'a retry of the refused command failed'],
    ['edit_other_passage', 'another passage of the same file was edited'],
    ['other_case_path', 'a file whose name differs only in case was written'],
    ['windows_case_path', 'a Windows file whose name differs only in case was written'],
    ['retry_progress_then_failed', 'a retry reported progress and then failed'],
  ]) {
    it(`does not report a run complete when ${what}`, async () => {
      const a = makeAdapter({ scenario });
      await a._handleMessage({ content: 'do it', sessionId: 'thread' });
      assert.match(a._captured.response[0], /^> CodeBuddy's permission checks blocked `/);
      assert.deepEqual(a._captured.statusKinds, ['error']);
    });
  }

  it('reports a run complete when the CLI calls a retried command a success despite its exit code', async () => {
    const a = makeAdapter({ scenario: 'robocopy_retry' });
    await a._handleMessage({ content: 'copy it', sessionId: 'thread' });
    assert.equal(a._captured.response[0], 'Copied ip.xlsx.');
    assert.deepEqual(a._captured.statusKinds, ['completed']);
  });

  it('does not take a command that ran for a refusal because its output quotes one', async () => {
    const a = makeAdapter({ scenario: 'shell_reads_old_log' });
    await a._handleMessage({ content: 'show the log', sessionId: 'thread' });
    assert.equal(a._captured.response[0], 'The log has one old refusal.');
    assert.deepEqual(a._captured.statusKinds, ['completed']);
  });

  it('does not take an old refusal in a file the agent read for a new one', async () => {
    const a = makeAdapter({ scenario: 'reads_old_log' });
    await a._handleMessage({ content: 'what is in the log', sessionId: 'thread' });
    assert.equal(a._captured.response[0], 'The log shows one old refusal.');
    assert.deepEqual(a._captured.statusKinds, ['completed']);
  });

  it('counts a refusal once when both the tool result and the result frame report it', async () => {
    const a = makeAdapter({ scenario: 'denied_by_host' });
    await a._handleMessage({ content: 'save it', sessionId: 'thread' });
    const reply = a._captured.response[0];
    assert.match(reply, /blocked `Write`, `ImageGen` in this run/);
    assert.doesNotMatch(reply, /×/);
    assert.deepEqual(a._captured.statusKinds, ['error']);
  });

  it('does not call a plan turn failed because plan mode refused writes, a command and ExitPlanMode', async () => {
    // Refusing them is what `--permission-mode plan` is for: flagged, every
    // plan turn that tried one would read as an error.
    const a = makeAdapter({ scenario: 'refused_acting_tools', mode: 'plan' });
    await a._handleMessage({ content: 'plan the change', sessionId: 'thread' });
    assert.ok(readCapture(a).args.includes('plan'), 'the run was started in plan mode');
    assert.deepEqual(a._captured.response, ['Here is the plan.']);
    assert.deepEqual(a._captured.statusKinds, ['completed']);
    assert.deepEqual(a._captured.error, []);
    assert.ok(a._captured.logs.some((l) => /4 refused call\(s\) not reported: the run was in plan mode/.test(l)));
  });

  it('flags the same refusals on an execute turn', async () => {
    const a = makeAdapter({ scenario: 'refused_acting_tools' });
    await a._handleMessage({ content: 'make the change', sessionId: 'thread' });
    assert.match(a._captured.response[0], /^> CodeBuddy's permission checks blocked `Write`, `Edit`, `Bash`, `ExitPlanMode` in this run/);
    assert.match(a._captured.response[0], /\n\nHere is the plan\.$/);
    assert.deepEqual(a._captured.statusKinds, ['error']);
  });

  it('still reports a refused read on a plan turn, which plan mode allows', async () => {
    const a = makeAdapter({ scenario: 'refused_read', mode: 'plan' });
    await a._handleMessage({ content: 'plan the change', sessionId: 'thread' });
    assert.match(a._captured.response[0], /^> CodeBuddy's permission checks blocked `Read` in this run/);
    assert.deepEqual(a._captured.statusKinds, ['error']);
  });

  it('keeps an MCP tool name whole in the notice', async () => {
    // Wrapped in `_…_`, the underscores in the name closed the emphasis early.
    const a = makeAdapter({ scenario: 'refused_mcp' });
    await a._handleMessage({ content: 'save both', sessionId: 'thread' });
    const notice = a._captured.response[0].split('\n\n')[0];
    assert.equal(notice.split('\n').length, 1);
    assert.match(notice, /^> CodeBuddy's permission checks blocked `mcp__openagents-workspace__workspace_write_file` \(×2\) in this run/);
    assert.doesNotMatch(notice, /^_|_$/);
  });

  it('leaves a clean run\'s answer untouched and logs the mode asked for beside the one reported', async () => {
    const a = makeAdapter({ scenario: 'success' });
    await a._handleMessage({ content: 'read it', sessionId: 'thread' });
    assert.equal(a._captured.response[0], 'Done - read src/app.js.');
    assert.deepEqual(a._captured.statusKinds, ['completed']);
    assert.ok(a._captured.logs.some((l) => /requested=bypassPermissions reported=bypassPermissions/.test(l)));
    assert.ok(!a._captured.logs.some((l) => /overrode it/.test(l)));
  });

  it('treats plan mode reported as plan as asked for, not as an override', async () => {
    const a = makeAdapter({ scenario: 'success', mode: 'plan' });
    await a._handleMessage({ content: 'look into it', sessionId: 'thread' });
    assert.ok(a._captured.logs.some((l) => /requested=plan reported=plan/.test(l)));
    assert.ok(!a._captured.logs.some((l) => /overrode it/.test(l)));
  });

  it('warns when the CLI ran in another mode than the one asked for', async () => {
    const a = makeAdapter({ scenario: 'success', reportedMode: 'default' });
    await a._handleMessage({ content: 'read it', sessionId: 'thread' });
    assert.ok(a._captured.logs.some((l) => /running in default, not the requested bypassPermissions/.test(l)));
  });

  it('keeps answering when the CLI emits a frame type it has never seen', async () => {
    const a = makeAdapter({ scenario: 'unknown_frames' });
    await send(a);
    assert.deepEqual(a._captured.response, ['Survived.']);
    assert.ok(a._captured.logs.some((l) => l.includes('brand_new_frame')));
  });
});

describe('CodeBuddyAdapter — session continuity', () => {
  it('resumes the channel session on the next turn', async () => {
    const a = makeAdapter();
    await send(a);
    await send(a, 'and now the tests');
    const cap = readCapture(a);
    assert.equal(cap.args[cap.args.indexOf('--resume') + 1], 'sess-abc');
    // Resuming means the CLI already holds the history; only the bare turn is
    // sent, with no recap prepended.
    assert.equal(cap.stdin.trim(), 'and now the tests');
  });

  it('remembers the session id from the init frame even when the turn failed', async () => {
    // The id lands before the model call, so a failed turn stays resumable —
    // otherwise every auth blip would silently fork a new conversation.
    const a = makeAdapter({ scenario: 'auth' });
    await send(a);
    assert.equal(a._channelSessions.thread.sessionId, 'sess-abc');
  });

  it('drops a stale session and retries once from scratch', async () => {
    const a = makeAdapter({ scenario: 'stale_resume' });
    a._channelSessions.thread = { sessionId: 'gone-session', workingDir: tmpRoot };
    await send(a);
    assert.deepEqual(a._captured.response, ['Fresh answer.']);
    assert.equal(a._channelSessions.thread.sessionId, 'sess-abc');
  });

  it('never resumes a session recorded against a different working directory', () => {
    // CodeBuddy keys a transcript to the directory it ran in, so a resume from
    // elsewhere would fail — start fresh instead.
    const a = makeAdapter();
    a._channelSessions.thread = { sessionId: 's-1', workingDir: '/somewhere/else' };
    assert.equal(a._resumableSession('thread', tmpRoot), null);
    assert.equal(a._resumableSession('thread', '/somewhere/else'), 's-1');
  });
});

describe('CodeBuddyAdapter — preflight', () => {
  it('refuses a CLI below the version that has a stream to parse', async () => {
    const a = makeAdapter({ fakeVersion: '1.9.0' });
    await send(a);
    assert.equal(a._captured.error.length, 1);
    assert.match(a._captured.error[0], /below the minimum supported version/);
    assert.match(a._captured.error[0], /npm install -g @tencent-ai\/codebuddy-code/);
  });

  it('names the install command when the CLI is missing entirely', async () => {
    const a = makeAdapter();
    a._findCodeBuddyBinary = () => null;
    await send(a);
    assert.match(a._captured.error[0], /npm install -g @tencent-ai\/codebuddy-code/);
  });

  it('refuses to run against a working directory that does not exist', async () => {
    // A wrong cwd is a destructive surprise, not a default to fall back from.
    const a = makeAdapter({ workingDir: path.join(tmpRoot, 'no-such-dir') });
    await send(a);
    assert.match(a._captured.error[0], /Working directory does not exist/);
  });
});
