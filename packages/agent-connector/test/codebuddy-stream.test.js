'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  CODEBUDDY_MIN_VERSION,
  DISALLOWED_TOOLS,
  buildCodeBuddyArgs,
  isValidModelId,
  classifyCodeBuddyRun,
  classifyCodeBuddyVersion,
  codebuddySessionState,
  interpretCodeBuddyFrame,
  parseCmdShimTarget,
  permissionDenialNotice,
  blockquoteNotice,
  reportableDenials,
  requestedPermissionMode,
  ToolDenialTracker,
  parseFrame,
  redactArgs,
  redactSecrets,
  resolveCodeBuddyEnv,
  toolInputPreview,
  toolTarget,
} = require('../src/adapters/codebuddy-stream');

describe('buildCodeBuddyArgs', () => {
  it('always requests the streamed JSON contract', () => {
    const args = buildCodeBuddyArgs();
    assert.ok(args.includes('-p'));
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    // stream-json only streams with --verbose; without it the whole run
    // arrives at the end and the channel shows no progress.
    assert.ok(args.includes('--verbose'));
  });

  it('never puts the prompt in argv', () => {
    // The prompt is piped over stdin. `-p` must stay valueless: the turn can
    // run to kilobytes, and a quote in a user message would need quoting.
    const args = buildCodeBuddyArgs({ model: 'm' });
    assert.equal(args[args.indexOf('-p') + 1], '--output-format');
  });

  it('bypasses permission prompts in execute mode and stays read-only in plan mode', () => {
    const exec = buildCodeBuddyArgs();
    assert.ok(exec.includes('-y'));
    assert.ok(!exec.includes('--permission-mode'));

    const plan = buildCodeBuddyArgs({ planMode: true });
    assert.equal(plan[plan.indexOf('--permission-mode') + 1], 'plan');
    // -y alongside plan mode would defeat read-only investigation.
    assert.ok(!plan.includes('-y'));
  });

  it('bans the tools that would stall a headless run or reach a real person', () => {
    const args = buildCodeBuddyArgs();
    const banned = args.slice(args.indexOf('--disallowedTools') + 1);
    for (const tool of ['AskUserQuestion', 'AskUserForStructuredInput']) {
      assert.ok(banned.includes(tool), `${tool} must be banned: nobody can answer it`);
    }
    for (const tool of ['WeChatReply', 'WeComReply', 'PushNotification']) {
      assert.ok(banned.includes(tool), `${tool} must be banned: it messages the user's own accounts`);
    }
    assert.deepEqual(banned.slice(0, DISALLOWED_TOOLS.length), DISALLOWED_TOOLS);
  });

  it('passes the system prompt, model, effort, turn limit, MCP config and resume id', () => {
    const args = buildCodeBuddyArgs({
      appendSystemPrompt: 'you are in a workspace',
      model: 'gpt-5.6-sol',
      effort: 'high',
      maxTurns: 40,
      mcpConfigPath: '/tmp/mcp.json',
      resumeSessionId: 'sess-1',
    });
    assert.equal(args[args.indexOf('--append-system-prompt') + 1], 'you are in a workspace');
    assert.equal(args[args.indexOf('--model') + 1], 'gpt-5.6-sol');
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    assert.equal(args[args.indexOf('--max-turns') + 1], '40');
    assert.equal(args[args.indexOf('--mcp-config') + 1], '/tmp/mcp.json');
    assert.equal(args[args.indexOf('--resume') + 1], 'sess-1');
  });

  it('puts the system prompt last, so a cmd.exe cut at its first newline loses nothing else', () => {
    const args = buildCodeBuddyArgs({
      appendSystemPrompt: 'line one\nline two',
      model: 'gpt-5.6-sol',
      effort: 'high',
      maxTurns: 40,
      mcpConfigPath: '/tmp/mcp.json',
      resumeSessionId: 'sess-1',
    });
    assert.deepEqual(args.slice(-2), ['--append-system-prompt', 'line one\nline two']);
    for (const flag of ['--model', '--effort', '--max-turns', '--mcp-config', '--resume', '--disallowedTools']) {
      assert.ok(args.indexOf(flag) < args.indexOf('--append-system-prompt'), `${flag} must come before the prompt`);
    }
  });

  it('accepts real model ids and aliases', () => {
    for (const id of [
      'default-model', 'fast-model', 'hunyuan-2.0-thinking', 'claude-sonnet-4.5', 'claude-sonnet-4[1m]',
      'gpt-5.6-sol', 'deepseek-v3.2', 'deepseek/deepseek-r1', 'qwen3:32b', 'org@model', 'glm-4.6+exp', 'kimi_k2',
    ]) {
      assert.ok(isValidModelId(id), `${id} should be accepted`);
      const args = buildCodeBuddyArgs({ model: id });
      assert.equal(args[args.indexOf('--model') + 1], id);
    }
  });

  it('refuses a model id cmd.exe could re-parse', () => {
    for (const id of ['a&b', 'a|b', 'a"b', 'a\nb', 'a b', 'a^b', 'a%PATH%', 'a<b', 'a>b', "a'b", 'x'.repeat(201)]) {
      assert.ok(!isValidModelId(id), `${JSON.stringify(id)} should be refused`);
      assert.throws(() => buildCodeBuddyArgs({ model: id }), /Invalid CodeBuddy model id/);
    }
  });

  it('omits every optional flag when nothing is configured', () => {
    const args = buildCodeBuddyArgs({ model: '  ', effort: '', maxTurns: 0, resumeSessionId: '' });
    for (const flag of ['--model', '--effort', '--max-turns', '--resume', '--mcp-config', '--append-system-prompt']) {
      assert.ok(!args.includes(flag), `${flag} should be absent`);
    }
  });
});

describe('parseCmdShimTarget', () => {
  const head = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0'];
  const probe = ['', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"'];
  // Byte for byte what cmd-shim 9 (current npm) writes for a node-shebang bin.
  const cmdShim9 = (rel) => [...head, ...probe, ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & '
      + `"%_prog%"  "%dp0%\\${rel}" %*`, ''].join('\r\n');
  // Older cmd-shim 3+ sets PATHEXT inside the ELSE branch instead.
  const cmdShim4 = (rel) => [...head, ...probe, '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${rel}" %*`].join('\r\n');
  const wrapper = (...lines) => ['@ECHO off', ...lines, ''].join('\r\n');
  const ENTRY = 'node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy';

  it('takes the script a current npm shim runs, not the node.exe probe before it', () => {
    const dir = 'C:\\Users\\u\\AppData\\Roaming\\npm';
    assert.equal(parseCmdShimTarget(cmdShim9(ENTRY), dir), `${dir}\\${ENTRY}`);
  });

  it('reads the older cmd-shim layouts too', () => {
    assert.equal(parseCmdShimTarget(cmdShim4(ENTRY), 'C:\\npm'), `C:\\npm\\${ENTRY}`);
    assert.equal(parseCmdShimTarget([...head, '"%dp0%\\..\\pkg\\cli.js"   %*'].join('\r\n'), 'C:\\npm'),
      'C:\\pkg\\cli.js');
    // Generated by cmd-shim@2.1.0 for a Node shebang.
    const cmdShim2 = ['@SETLOCAL', '', '@IF EXIST "%~dp0\\node.exe" (', '  @SET "_prog=%~dp0\\node.exe"',
      ') ELSE (', '  @SET "_prog=node"', '  @SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
      '"%_prog%"  "%~dp0\\..\\pkg\\cli.js" %*', '@ENDLOCAL', ''];
    assert.equal(parseCmdShimTarget(cmdShim2.join('\r\n'), 'C:\\npm'), 'C:\\pkg\\cli.js');

    const cmdShim1 = ['@IF EXIST "%~dp0\\node.exe" (', '  "%~dp0\\node.exe"  "%~dp0\\..\\pkg\\cli.js" %*',
      ') ELSE (', '  @SETLOCAL', '  @SET PATHEXT=%PATHEXT:;.JS;=;%', '  node  "%~dp0\\..\\pkg\\cli.js" %*', ')'];
    assert.equal(parseCmdShimTarget(cmdShim1.join('\r\n'), 'C:\\npm'), 'C:\\pkg\\cli.js');
  });

  it('resolves a node_modules/.bin shim relative to its own directory, spaces included', () => {
    const dir = 'C:\\Users\\A User\\.openagents\\runtimes\\codebuddy\\node_modules\\.bin';
    assert.equal(parseCmdShimTarget(cmdShim9('..\\@tencent-ai\\codebuddy-code\\bin\\codebuddy'), dir),
      'C:\\Users\\A User\\.openagents\\runtimes\\codebuddy\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy');
  });

  it('leaves any wrapper with lines of its own to cmd.exe', () => {
    const cases = {
      'preflight, then another .cmd': wrapper('node "%~dp0preflight.cjs"', '"%~dp0codebuddy-code.cmd" %*'),
      'preflight, then the CLI': wrapper('node "%~dp0preflight.cjs"', 'node "%~dp0cli.cjs" %*'),
      'entry chosen through a variable': wrapper('SET "ENTRY=%~dp0cli.js"', 'node "%ENTRY%" %*'),
      'extra node flags': wrapper('node --require "%~dp0setup.cjs" "%~dp0cli.js" %*'),
      'forwarding to another .cmd': wrapper('"%~dp0codebuddy-code.cmd" %*'),
      'npm shim with an added line': cmdShim9(ENTRY).replace('CALL :find_dp0', 'CALL :find_dp0\r\nCALL "%~dp0setup.cmd"'),
    };
    for (const [name, shim] of Object.entries(cases)) {
      assert.equal(parseCmdShimTarget(shim, 'C:\\npm'), null, name);
    }
  });

  it('leaves a wrapper that runs the CLI only if the local node.exe exists to cmd.exe', () => {
    const shim = [
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\cli.js" %*',
      ')',
    ].join('\r\n');
    assert.equal(parseCmdShimTarget(shim, 'C:\\npm'), null);
  });

  it('returns null for a forwarded exe, or for no text', () => {
    assert.equal(parseCmdShimTarget(cmdShim9('codebuddy.exe'), 'C:\\npm'), null);
    assert.equal(parseCmdShimTarget('', 'C:\\npm'), null);
    assert.equal(parseCmdShimTarget(null, 'C:\\npm'), null);
  });
});

describe('resolveCodeBuddyEnv', () => {
  it('silences self-update and telemetry for an unattended run', () => {
    // A background self-update would swap the CLI — and the stream contract
    // this module parses — under a daemon that is mid-run.
    const env = resolveCodeBuddyEnv({});
    assert.equal(env.DISABLE_AUTOUPDATER, '1');
    assert.equal(env.DISABLE_TELEMETRY, '1');
  });

  it('routes to the China site only when that region is selected', () => {
    assert.equal(resolveCodeBuddyEnv({}).CODEBUDDY_INTERNET_ENVIRONMENT, undefined);
    assert.equal(
      resolveCodeBuddyEnv({ CODEBUDDY_REGION: 'international' }).CODEBUDDY_INTERNET_ENVIRONMENT,
      undefined,
    );
    assert.equal(
      resolveCodeBuddyEnv({ CODEBUDDY_REGION: ' China ' }).CODEBUDDY_INTERNET_ENVIRONMENT,
      'internal',
    );
    // An unrecognized region must not invent a routing decision.
    assert.equal(resolveCodeBuddyEnv({ CODEBUDDY_REGION: 'mars' }).CODEBUDDY_INTERNET_ENVIRONMENT, undefined);
  });

  it('strips a pasted "Bearer " prefix from the auth token', () => {
    const env = resolveCodeBuddyEnv({ CODEBUDDY_AUTH_TOKEN: 'Bearer abc.def.ghi' });
    assert.equal(env.CODEBUDDY_AUTH_TOKEN, 'abc.def.ghi');
  });

  it('never invents a credential the user did not configure', () => {
    const env = resolveCodeBuddyEnv({});
    assert.ok(!('CODEBUDDY_API_KEY' in env));
    assert.ok(!('CODEBUDDY_AUTH_TOKEN' in env));
  });
});

describe('codebuddySessionState', () => {
  const session = (domain) => ({ auth: domain === undefined ? { accessToken: 'x' } : { domain, accessToken: 'x' } });

  it('reads a session for an agent that pins no site as signed in, whichever site it is for', () => {
    assert.equal(codebuddySessionState(session('www.codebuddy.ai'), {}), 'ready');
    assert.equal(codebuddySessionState(session('www.codebuddy.cn'), { CODEBUDDY_REGION: 'international' }), 'ready');
  });

  it('counts only a China-site session for an agent pinned to the China site', () => {
    const china = { CODEBUDDY_REGION: ' China ' };
    assert.equal(codebuddySessionState(session('www.codebuddy.cn'), china), 'ready');
    assert.equal(codebuddySessionState(session('copilot.tencent.com'), china), 'ready');
    assert.equal(codebuddySessionState(session('staging.workbuddy.cn'), china), 'ready');
    assert.equal(codebuddySessionState(session('www.codebuddy.ai'), china), 'no_credentials');
  });

  it('takes a session that predates the domain field at its word', () => {
    assert.equal(codebuddySessionState(session(undefined), { CODEBUDDY_REGION: 'china' }), 'ready');
  });

  it('reads a file with no session in it as signed out', () => {
    assert.equal(codebuddySessionState({}, {}), 'no_credentials');
    assert.equal(codebuddySessionState({ __parse_error: true }, {}), 'no_credentials');
    assert.equal(codebuddySessionState(null, {}), 'no_credentials');
  });
});

describe('interpretCodeBuddyFrame', () => {
  it('reads the session id off the init frame', () => {
    // The init frame lands BEFORE any model call, which is what keeps a
    // channel resumable even when the turn itself fails.
    const ev = interpretCodeBuddyFrame({
      type: 'system', subtype: 'init', session_id: 's-1', model: 'default-model',
      permissionMode: 'bypassPermissions', mcp_servers: [{ name: 'openagents-workspace' }],
    });
    assert.equal(ev.kind, 'init');
    assert.equal(ev.sessionId, 's-1');
    assert.equal(ev.model, 'default-model');
  });

  it('splits assistant frames into text and tool calls', () => {
    const ev = interpretCodeBuddyFrame({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: '  Looking at the config.  ' },
          { type: 'tool_use', name: 'Read', input: { file_path: 'src/app.js' } },
        ],
      },
    });
    assert.equal(ev.kind, 'assistant');
    assert.deepEqual(ev.texts, ['Looking at the config.']);
    assert.equal(ev.tools[0].name, 'Read');
    assert.equal(ev.tools[0].preview, 'src/app.js');
  });

  it('surfaces a todo list so the channel can mirror it', () => {
    const ev = interpretCodeBuddyFrame({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'TaskCreate', input: { todos: [{ content: 'a' }] } }] },
    });
    assert.deepEqual(ev.tools[0].todos, [{ content: 'a' }]);
  });

  it('carries the answer and the structured error info off the result frame', () => {
    const ok = interpretCodeBuddyFrame({
      type: 'result', subtype: 'success', is_error: false, result: 'Done.',
      session_id: 's-2', num_turns: 3, duration_ms: 120,
    });
    assert.equal(ok.kind, 'result');
    assert.equal(ok.isError, false);
    assert.equal(ok.text, 'Done.');
    assert.equal(ok.sessionId, 's-2');

    const bad = interpretCodeBuddyFrame({
      type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's-3',
      errors: ['504 service_unavailable'],
      errors_info: [{ status: 504, code: 504, category: 'network', details: '504' }],
    });
    assert.equal(bad.isError, true);
    assert.equal(bad.text, '');
    assert.equal(bad.errorsInfo[0].category, 'network');
  });

  it('hands tool results on as they are, with the call they answer', () => {
    // Whether one is a refusal depends on the tool that was called, which
    // only the run has seen (ToolDenialTracker).
    const ev = interpretCodeBuddyFrame({
      type: 'user',
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call-1', is_error: false,
          content: [{ type: 'text', text: 'Permission to use PowerShell has been denied.' }] },
        { type: 'tool_result', tool_use_id: 'call-2', is_error: true, content: 'ENOENT' },
        { type: 'text', text: 'not a tool result' },
      ] },
    });
    assert.equal(ev.kind, 'tool_results');
    assert.deepEqual(ev.results, [
      { toolUseId: 'call-1', text: 'Permission to use PowerShell has been denied.', isError: false, ran: false },
      { toolUseId: 'call-2', text: 'ENOENT', isError: true, ran: false },
    ]);
    assert.equal(interpretCodeBuddyFrame({ type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } }).kind, 'ignored');
  });

  it('notes when a tool result carries the record of the tool having run', () => {
    // CodeBuddy attaches the tool's raw response (a shell's exitCode, …) to a
    // result it produced by running, on the block and, for one result, on the
    // frame. A refused call never ran.
    const onBlock = interpretCodeBuddyFrame({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'x',
        _meta: { rawResponse: { exitCode: 0, signal: null, interrupted: false } } }] },
    });
    assert.equal(onBlock.results[0].ran, true);
    const onFrame = interpretCodeBuddyFrame({
      type: 'user', _meta: { title: 'PowerShell', rawResponse: { exitCode: 0 } },
      message: { content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'x' }] },
    });
    assert.equal(onFrame.results[0].ran, true);
  });

  it('reads a failure that only the raw response records', () => {
    // A PowerShell command that exits 1: the outer is_error stays false.
    const ev = interpretCodeBuddyFrame({
      type: 'user',
      message: { content: [
        { type: 'tool_result', tool_use_id: 'a', is_error: false, content: 'boom',
          _meta: { rawResponse: { exitCode: 1, is_error: true, error: 'Command exited with code 1' } } },
        { type: 'tool_result', tool_use_id: 'b', is_error: false, content: 'x', _meta: { rawResponse: { exitCode: 2 } } },
        { type: 'tool_result', tool_use_id: 'c', is_error: false, content: 'x', _meta: { rawResponse: { exitCode: null, interrupted: true } } },
        { type: 'tool_result', tool_use_id: 'd', is_error: false, content: 'x', _meta: { rawResponse: { exitCode: 0, interrupted: false } } },
      ] },
    });
    assert.deepEqual(ev.results.map((r) => [r.toolUseId, r.isError, r.ran]),
      [['a', true, true], ['b', true, true], ['c', true, true], ['d', false, true]]);
  });

  it('takes the CLI\'s own verdict over the exit code', () => {
    // Robocopy exits 1 when it copied files; CodeBuddy calls that a success
    // (tool_error_code "0"). A code other than "0" is a failure even at exit 0.
    const ev = interpretCodeBuddyFrame({
      type: 'user',
      message: { content: [
        { type: 'tool_result', tool_use_id: 'robocopy', is_error: false, content: 'Files copied: 1',
          _meta: { rawResponse: { exitCode: 1, tool_error_code: '0' } } },
        { type: 'tool_result', tool_use_id: 'sandbox', is_error: false, content: 'blocked',
          _meta: { rawResponse: { exitCode: 0, tool_error_code: '2003', is_error: true } } },
        { type: 'tool_result', tool_use_id: 'flag-only', is_error: false, content: 'x',
          _meta: { rawResponse: { exitCode: 1, is_error: false } } },
      ] },
    });
    assert.deepEqual(ev.results.map((r) => [r.toolUseId, r.isError]),
      [['robocopy', false], ['sandbox', true], ['flag-only', false]]);
  });

  it('keeps the tool_use id and what the call acted on', () => {
    const ev = interpretCodeBuddyFrame({
      type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'c1', name: 'Write', input: { file_path: 'C:\\Work\\IP.xlsx', content: '…' } },
        { type: 'tool_use', id: 'c2', name: 'PowerShell', input: { command: 'Get-Item ip.xlsx' } },
        { type: 'tool_use', id: 'c3', name: 'ImageGen', input: { prompt: 'a cat' } },
      ] },
    });
    assert.equal(ev.tools[0].id, 'c1');
    assert.deepEqual(ev.tools.map((t) => t.target), [
      '{"content":"…","file_path":"c:/Work/IP.xlsx"}',
      '{"command":"Get-Item ip.xlsx"}',
      '{"prompt":"a cat"}',
    ]);
  });

  it('carries the result frame\'s own permission_denials', () => {
    const ev = interpretCodeBuddyFrame({
      type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: 's',
      permission_denials: [{ tool_name: 'Write', tool_use_id: 'w1', tool_input: { file_path: 'a.xlsx' } }, null, { nope: 1 }],
    });
    assert.deepEqual(ev.permissionDenials, [{ toolUseId: 'w1', toolName: 'Write' }]);
    assert.deepEqual(interpretCodeBuddyFrame({ type: 'result', result: 'x' }).permissionDenials, []);
  });

  it('shows compaction, which is slow enough to read as a hang', () => {
    const ev = interpretCodeBuddyFrame({ type: 'system', subtype: 'compact_boundary', message: 'Compacting…' });
    assert.equal(ev.kind, 'status');
    assert.equal(ev.text, 'Compacting…');
  });

  it('ignores the frames that carry no progress, and logs genuinely new ones', () => {
    for (const type of ['file-history-snapshot', 'user', 'stream_event']) {
      assert.equal(interpretCodeBuddyFrame({ type }).kind, 'ignored');
    }
    assert.equal(interpretCodeBuddyFrame({ type: 'system', subtype: 'status' }).kind, 'ignored');
    assert.equal(interpretCodeBuddyFrame({ type: 'brand_new_frame' }).kind, 'unknown');
  });

  it('survives malformed input instead of throwing mid-stream', () => {
    assert.equal(parseFrame('not json'), null);
    assert.equal(parseFrame(''), null);
    assert.equal(interpretCodeBuddyFrame(null).kind, 'ignored');
    assert.equal(interpretCodeBuddyFrame({ type: 'assistant', message: {} }).kind, 'ignored');
  });
});

describe('ToolDenialTracker', () => {
  const APPROVAL = 'Permission to use PowerShell has been denied because this tool requires approval but permission prompts are not available in non-interactive mode. To allow this tool, the user can either…';
  const result = (toolUseId, text, isError = false) => ({ toolUseId, text, isError });

  it('finds a refusal that is not marked as an error, and notes when it wanted approval', () => {
    const t = new ToolDenialTracker();
    t.noteToolUse('c1', 'PowerShell');
    const found = t.noteToolResults([result('c1', APPROVAL)]);
    assert.deepEqual(found.map((d) => [d.toolUseId, d.toolName, d.needsApproval]), [['c1', 'PowerShell', true]]);
    assert.equal(t.unresolved().length, 1);
  });

  it('reads every refusal wording the CLI has, by tool and by path', () => {
    const t = new ToolDenialTracker();
    t.noteToolUse('a', 'Bash');
    t.noteToolUse('b', 'CronDelete');
    t.noteToolUse('c', 'mcp__fs__write');
    t.noteToolUse('d', 'Read');
    t.noteToolUse('e', 'Write');
    t.noteToolResults([
      result('a', 'Permission to use Bash with command rm -rf build has been denied.'),
      result('b', 'Error: Permission to use CronDelete has been denied.'),
      result('c', 'Permission to use mcp__fs__write denied by policy'),
      result('d', 'Permission to read C:\\Users\\me\\.ssh\\id_rsa has been denied by a file rule.'),
      result('e', '<tool_use_error>Permission to edit /etc/hosts has been denied.'),
    ]);
    assert.deepEqual(t.unresolved().map((d) => d.toolName), ['Bash', 'CronDelete', 'mcp__fs__write', 'Read', 'Write']);
  });

  it('does not take a tool\'s ordinary output for a refusal, even when it quotes one', () => {
    const t = new ToolDenialTracker();
    t.noteToolUse('read-log', 'Read');
    t.noteToolUse('cat-log', 'Bash');
    t.noteToolUse('ps-log', 'PowerShell');
    t.noteToolUse('grep', 'Grep');
    const found = t.noteToolResults([
      // An old refusal at the top of a log the agent opened: names another tool.
      result('read-log', 'Permission to use Write has been denied because …\nretrying'),
      // Shell output that starts with a by-path refusal.
      result('cat-log', 'Permission to edit a.txt has been denied.\n'),
      result('ps-log', 'Permission to read b.txt has been denied.'),
      // The phrase deep inside a line.
      result('grep', 'docs/troubleshooting.md:42: if you see "Permission to use Write has been denied", check settings'),
    ]);
    assert.deepEqual(found, []);
    assert.deepEqual(t.unresolved(), []);
  });

  it('counts a refusal as made up for only when the same target later went through', () => {
    const t = new ToolDenialTracker();
    t.noteToolUse('w1', 'Write', 'c:/work/sheet.xlsx');
    t.noteToolResults([result('w1', 'Permission to edit C:\\work\\sheet.xlsx has been denied.')]);
    t.noteToolUse('w2', 'Write', 'c:/work/sheet.xlsx');
    t.noteToolResults([result('w2', 'File written: C:\\work\\sheet.xlsx')]);
    assert.equal(t.all().length, 1);
    assert.deepEqual(t.unresolved(), []);
  });

  it('does not let a write to another file stand in for the one refused', () => {
    // The agent saving a copy elsewhere is not the sheet the user asked about.
    const t = new ToolDenialTracker();
    t.noteToolUse('w1', 'Write', 'c:/locked/sheet.xlsx');
    t.noteToolResults([result('w1', 'Permission to edit C:\\locked\\sheet.xlsx has been denied.')]);
    t.noteToolUse('w2', 'Write', 'd:/work/sheet.xlsx');
    t.noteToolResults([result('w2', 'File written: D:\\work\\sheet.xlsx')]);
    assert.deepEqual(t.unresolved().map((d) => d.toolUseId), ['w1']);
  });

  it('does not count another edit of the same file, or a same-named file on Linux', () => {
    const t = new ToolDenialTracker();
    const editA = toolTarget({ file_path: '/srv/a.md', old_string: 'intro', new_string: 'Intro' });
    const editB = toolTarget({ file_path: '/srv/a.md', old_string: 'outro', new_string: 'Outro' });
    t.noteToolUse('e1', 'Edit', editA);
    t.noteToolResults([result('e1', 'Permission to edit /srv/a.md has been denied.')]);
    t.noteToolUse('e2', 'Edit', editB);
    t.noteToolResults([result('e2', 'The file /srv/a.md has been updated.')]);
    t.noteToolUse('w1', 'Write', toolTarget({ file_path: '/srv/Report.md', content: 'x' }));
    t.noteToolResults([result('w1', 'Permission to edit /srv/Report.md has been denied.')]);
    t.noteToolUse('w2', 'Write', toolTarget({ file_path: '/srv/report.md', content: 'x' }));
    t.noteToolResults([result('w2', 'File created successfully at /srv/report.md')]);
    assert.deepEqual(t.unresolved().map((d) => d.toolUseId), ['e1', 'w1']);
  });

  it('judges a retry on its last result, not on progress it sent first', () => {
    const t = new ToolDenialTracker();
    const view = toolTarget({ file_path: '/srv/chart.png' });
    t.noteToolUse('v1', 'ViewImage', view);
    t.noteToolResults([result('v1', 'Permission to read /srv/chart.png has been denied.')]);
    t.noteToolUse('v2', 'ViewImage', view);
    t.noteToolResults([result('v2', 'Loading image…')]);
    t.noteToolResults([result('v2', 'Could not decode image', true)]);
    assert.deepEqual(t.unresolved().map((d) => d.toolUseId), ['v1']);
    // The same progress, then a result that went through.
    t.noteToolUse('v3', 'ViewImage', view);
    t.noteToolResults([result('v3', 'Loading image…')]);
    t.noteToolResults([result('v3', '[image]')]);
    assert.deepEqual(t.unresolved(), []);
  });

  it('does not count a file whose name differs only in case, on Windows either', () => {
    const t = new ToolDenialTracker();
    t.noteToolUse('w1', 'Write', toolTarget({ file_path: 'C:\\Work\\Report.md', content: 'x' }));
    t.noteToolResults([result('w1', 'Permission to edit C:\\Work\\Report.md has been denied.')]);
    t.noteToolUse('w2', 'Write', toolTarget({ file_path: 'C:/Work/report.md', content: 'x' }));
    t.noteToolResults([result('w2', 'File created successfully at C:/Work/report.md')]);
    assert.deepEqual(t.unresolved().map((d) => d.toolUseId), ['w1']);
  });

  it('does not count a retry whose command failed', () => {
    const t = new ToolDenialTracker();
    const cmd = toolTarget({ command: 'Set-Content ip.csv x' });
    t.noteToolUse('p1', 'PowerShell', cmd);
    t.noteToolResults([result('p1', 'Permission to use PowerShell has been denied.')]);
    t.noteToolUse('p2', 'PowerShell', cmd);
    // Ran (raw response present) and failed (exit code 1): isError from interpretation.
    t.noteToolResults([{ toolUseId: 'p2', text: 'Access denied', isError: true, ran: true }]);
    assert.deepEqual(t.unresolved().map((d) => d.toolUseId), ['p1']);
  });

  it('does not take the output of a command that ran for a refusal, even of the same tool', () => {
    // PowerShell reading an old log that opens with a PowerShell refusal: the
    // name matches, but the call carries an exit code, so it ran.
    const t = new ToolDenialTracker();
    t.noteToolUse('p1', 'PowerShell', 'get-content agent.log');
    const found = t.noteToolResults([{ toolUseId: 'p1', isError: false, ran: true,
      text: 'Permission to use PowerShell has been denied because this tool requires approval.' }]);
    assert.deepEqual(found, []);
    assert.deepEqual(t.unresolved(), []);
  });

  it('does not count a call that failed, or one that ran before the refusal', () => {
    const t = new ToolDenialTracker();
    t.noteToolUse('p0', 'PowerShell');
    t.noteToolResults([result('p0', 'ok')]);
    t.noteToolUse('p1', 'PowerShell');
    t.noteToolResults([result('p1', APPROVAL)]);
    t.noteToolUse('p2', 'PowerShell');
    t.noteToolResults([result('p2', 'The term is not recognized', true)]);
    assert.deepEqual(t.unresolved().map((d) => d.toolUseId), ['p1']);
  });

  it('counts a refusal reported twice once, and keeps one never seen as a call', () => {
    const t = new ToolDenialTracker();
    t.noteToolUse('h1', 'Write');
    t.noteToolResults([result('h1', 'Permission to use Write has been denied.')]);
    t.noteResultDenials([{ toolUseId: 'h1', toolName: 'Write' }, { toolUseId: 'h2', toolName: 'ImageGen' }]);
    assert.deepEqual(t.unresolved().map((d) => d.toolName), ['Write', 'ImageGen']);
  });
});

describe('toolTarget', () => {
  it('folds only what names the same file on any system: Windows slashes and drive letter', () => {
    assert.equal(toolTarget({ file_path: 'C:\\Work\\IP.xlsx' }), toolTarget({ file_path: 'c:/Work/IP.xlsx' }));
    assert.equal(toolTarget({ file_path: '\\\\srv\\Share\\a.txt' }), toolTarget({ file_path: '//srv/Share/a.txt' }));
    // Case is kept everywhere: Linux, macOS, and Windows directories with
    // case sensitivity turned on hold Report.md and report.md side by side.
    assert.notEqual(toolTarget({ file_path: 'C:/Work/Report.md' }), toolTarget({ file_path: 'C:/Work/report.md' }));
    assert.notEqual(toolTarget({ file_path: '/srv/Report.md' }), toolTarget({ file_path: '/srv/report.md' }));
    assert.notEqual(toolTarget({ command: 'Get-Item A' }), toolTarget({ command: 'get-item a' }));
  });

  it('compares the whole change, not just the file, in any key order', () => {
    const edit = (oldString, newString) => toolTarget({ file_path: '/srv/a.md', old_string: oldString, new_string: newString });
    assert.equal(edit('x', 'y'), toolTarget({ new_string: 'y', old_string: 'x', file_path: '/srv/a.md' }));
    assert.notEqual(edit('x', 'y'), edit('p', 'q'));
  });
});

describe('permissionDenialNotice', () => {
  it('says nothing when no tool was refused', () => {
    assert.equal(permissionDenialNotice([]), null);
    assert.equal(permissionDenialNotice(undefined), null);
  });

  it('names each refused tool once, with a count', () => {
    const notice = permissionDenialNotice([
      { toolUseId: '1', toolName: 'PowerShell', needsApproval: false },
      { toolUseId: '2', toolName: 'PowerShell', needsApproval: false },
      { toolUseId: '3', toolName: 'Write', needsApproval: false },
    ]);
    assert.match(notice, /blocked `PowerShell` \(×2\), `Write` in this run/);
    assert.match(notice, /did not happen/);
    assert.doesNotMatch(notice, /approve/);
  });

  it('explains the approval case, which is the one a user can fix', () => {
    const notice = permissionDenialNotice([{ toolUseId: '1', toolName: 'Write', needsApproval: true }]);
    assert.match(notice, /no one to ask/);
    assert.match(notice, /permission settings on this computer/);
  });

  it('puts each tool name in a code span so its underscores stay literal', () => {
    const notice = permissionDenialNotice([
      { toolUseId: '1', toolName: 'mcp__server__do_thing', needsApproval: false },
      { toolUseId: '2', toolName: 'odd`name\nsecond line', needsApproval: false },
    ]);
    assert.match(notice, /blocked `mcp__server__do_thing`, `odd'name second line` in this run/);
    // No emphasis wrapper of its own, and one line: it is set off as a blockquote.
    assert.doesNotMatch(notice, /^_|_$/);
    assert.equal(blockquoteNotice(notice), `> ${notice}`);
    assert.equal(blockquoteNotice('a\nb'), '> a\n> b');
  });
});

describe('reportableDenials', () => {
  const denials = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'ExitPlanMode', 'mcp__s__t', 'Read', 'Grep']
    .map((toolName, i) => ({ toolUseId: String(i), toolName, needsApproval: false }));

  it('keeps every refusal outside plan mode', () => {
    for (const mode of ['bypassPermissions', 'default', 'acceptEdits', undefined]) {
      assert.deepEqual(reportableDenials(denials, mode), denials);
    }
  });

  it('keeps only refused reads in plan mode, where refusing the rest is the mode working', () => {
    assert.deepEqual(reportableDenials(denials, 'plan').map((d) => d.toolName), ['Read', 'Grep']);
    assert.equal(permissionDenialNotice(reportableDenials(denials.slice(0, 8), 'plan')), null);
  });

  it('takes a missing list as none', () => {
    assert.deepEqual(reportableDenials(undefined, 'plan'), []);
  });
});

describe('requestedPermissionMode', () => {
  it('reads the mode the argv asks for', () => {
    assert.equal(requestedPermissionMode(buildCodeBuddyArgs()), 'bypassPermissions');
    assert.equal(requestedPermissionMode(buildCodeBuddyArgs({ planMode: true })), 'plan');
    assert.equal(requestedPermissionMode(['-p']), 'default');
  });
});

describe('toolInputPreview', () => {
  it('prefers the field that says what the tool is doing', () => {
    assert.equal(toolInputPreview({ command: 'ls -la' }), 'ls -la');
    assert.equal(toolInputPreview({ pattern: '*.ts' }), '*.ts');
    assert.equal(toolInputPreview({ unknown_shape: 1 }), '{"unknown_shape":1}');
    assert.equal(toolInputPreview(null), '');
  });

  it('redacts secrets that ride in a tool argument', () => {
    assert.ok(!toolInputPreview({ command: 'curl -H "Authorization: Bearer sk-abcdefghijkl"' }).includes('sk-abcdefghijkl'));
  });
});

describe('classifyCodeBuddyRun', () => {
  it('trusts the result frame over the exit code', () => {
    // THE case this adapter exists to get right: CodeBuddy exits 0 on a run
    // whose model call failed. Reading the exit code would post an empty
    // answer over a provider outage.
    const verdict = classifyCodeBuddyRun({
      code: 0,
      result: {
        isError: true, text: '', errors: ['504 service_unavailable'],
        errorsInfo: [{ status: 504, category: 'network' }],
      },
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.kind, 'network');
  });

  it('names both sign-in paths on an auth failure', () => {
    // A bad key and a signed-out CLI are indistinguishable from out here, so
    // the message must not send the user down only one of them.
    const verdict = classifyCodeBuddyRun({
      code: 0,
      result: { isError: true, text: '', errors: [], errorsInfo: [{ status: 401, category: 'auth' }] },
    });
    assert.equal(verdict.kind, 'auth');
    assert.match(verdict.userMessage, /CODEBUDDY_API_KEY/);
    assert.match(verdict.userMessage, /login/i);
  });

  it('tells which model setting to change when the account has no such model', () => {
    // Field report (launcher 0.2.223): every run failed on the bare alias.
    const verdict = classifyCodeBuddyRun({
      code: 0,
      result: {
        isError: true, text: '',
        errors: ['400 model [default-model] service info not found (01a1c067c9007c4796ba1a407042d572/01a1c067-beff-78f5-b0a4-e4bfe1c0a527)\nCurrently supported models: glm-5.3, deepseek-v4.1'],
        errorsInfo: [],
      },
    });
    assert.equal(verdict.kind, 'model_unavailable');
    assert.match(verdict.userMessage, /"default-model"/);
    assert.match(verdict.userMessage, /CODEBUDDY_MODEL/);
    assert.match(verdict.userMessage, /glm-5\.3, deepseek-v4\.1/);
    assert.doesNotMatch(verdict.userMessage, /01a1c067/);
  });

  it('reports quota and model-service failures distinctly', () => {
    const quota = classifyCodeBuddyRun({
      code: 0, result: { isError: true, text: '', errors: [], errorsInfo: [{ status: 429, category: 'quota' }] },
    });
    assert.equal(quota.kind, 'quota');
    const server = classifyCodeBuddyRun({
      code: 0, result: { isError: true, text: '', errors: [], errorsInfo: [{ status: 500, category: 'model_service' }] },
    });
    assert.equal(server.kind, 'model_service');
  });

  it("falls back to the CLI's own text when it could not categorize the failure", () => {
    // That text is localized — a China-site account gets Chinese prose — so it
    // is passed through rather than matched against English patterns.
    const verdict = classifyCodeBuddyRun({
      code: 0,
      result: { isError: true, text: '', errors: ['模型服务返回异常'], errorsInfo: [] },
    });
    assert.equal(verdict.kind, 'run_error');
    assert.match(verdict.userMessage, /模型服务返回异常/);
  });

  it('treats a clean result frame as success', () => {
    const verdict = classifyCodeBuddyRun({ code: 0, result: { isError: false, text: 'ok', errors: [], errorsInfo: [] } });
    assert.deepEqual(verdict, { kind: 'success', ok: true, userMessage: null });
  });

  it('reads stderr only when no result frame arrived', () => {
    // A hard startup failure prints to stderr and STILL exits 0, so this is
    // the one path with nothing structured to read.
    const verdict = classifyCodeBuddyRun({ code: 0, result: null, stderr: '502 connection refused\nmore detail' });
    assert.equal(verdict.kind, 'startup_error');
    assert.match(verdict.userMessage, /502 connection refused/);
    assert.ok(!verdict.userMessage.includes('more detail'));
  });

  // Daily errors dashboard, 2026-11-23: on Windows without Git, CodeBuddy
  // opens every run with this notice, and it was quoted as the failure.
  const GIT_BASH_NOTICE = [
    '',
    'Note: Git Bash not detected. CodeBuddy Code will use PowerShell for shell commands.',
    'Git Bash-only features (/enter-worktree, POSIX shell snapshot) will be disabled.',
    'To enable Git Bash features, install Git for Windows (https://git-scm.com/downloads/win)',
    '  or set: CODEBUDDY_CODE_GIT_BASH_PATH=C:\\Program Files\\Git\\bin\\bash.exe',
    'Suppress this notice with: CODEBUDDY_SKIP_GIT_BASH_CHECK=1',
    '',
  ].join('\r\n');

  it('passes over the Git Bash notice to the error after it', () => {
    const verdict = classifyCodeBuddyRun({ code: 0, result: null, stderr: `${GIT_BASH_NOTICE}Error: connect ECONNREFUSED 127.0.0.1:443` });
    assert.equal(verdict.kind, 'startup_error');
    assert.match(verdict.userMessage, /ECONNREFUSED/);
    assert.doesNotMatch(verdict.userMessage, /Git Bash/);
  });

  it('does not take the Git Bash notice alone for a startup error', () => {
    const verdict = classifyCodeBuddyRun({ code: 1, result: null, stderr: GIT_BASH_NOTICE });
    assert.equal(verdict.kind, 'no_result');
  });

  it('reports a signal kill as an interruption, not a failure to explain', () => {
    const verdict = classifyCodeBuddyRun({ code: null, signal: 'SIGINT', result: null });
    assert.equal(verdict.kind, 'interrupted');
  });

  it('has a verdict for a silent exit with nothing at all', () => {
    const verdict = classifyCodeBuddyRun({ code: 1, result: null, stderr: '' });
    assert.equal(verdict.kind, 'no_result');
    assert.match(verdict.userMessage, /code 1/);
  });
});

describe('version gate', () => {
  it('blocks only a version it positively read as too old', () => {
    assert.equal(classifyCodeBuddyVersion('1.9.0').supported, false);
    assert.equal(classifyCodeBuddyVersion(`${CODEBUDDY_MIN_VERSION}`).supported, true);
    assert.equal(classifyCodeBuddyVersion('2.142.0 (CodeBuddy Code)').supported, true);
    // Unreadable → proceed leniently rather than block a CLI that is fine.
    assert.equal(classifyCodeBuddyVersion('nonsense').supported, null);
    assert.equal(classifyCodeBuddyVersion('').supported, null);
  });

  it('flags a version newer than the one behavior was verified against', () => {
    assert.equal(classifyCodeBuddyVersion('2.142.0').tested, true);
    assert.equal(classifyCodeBuddyVersion('3.0.0').tested, false);
  });
});

describe('redaction', () => {
  it('scrubs keys, bearer tokens and JWTs from anything logged', () => {
    const text = 'key=sk-abcdefghijklmn Bearer sk-zyxwvutsrqpon eyJhbGciOiJIUzI1NiJ9abcdefghij';
    const out = redactSecrets(text);
    assert.ok(!out.includes('sk-abcdefghijklmn'));
    assert.ok(!out.includes('sk-zyxwvutsrqpon'));
    assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9abcdefghij'));
  });

  it('hides the session id and the system prompt from a logged argv', () => {
    const args = buildCodeBuddyArgs({ appendSystemPrompt: 'secret identity', resumeSessionId: 's-9' });
    const shown = redactArgs(args).join(' ');
    assert.ok(!shown.includes('secret identity'));
    assert.ok(!shown.includes('s-9'));
    assert.ok(shown.includes('<system-prompt>'));
    assert.ok(shown.includes('<session-id>'));
  });
});
