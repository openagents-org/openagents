'use strict';

/**
 * Connection-test messages quoted on the daily errors dashboard (2026-11)
 * where a harmless notice stood in for the reason the test failed.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { classifyFailure, failureMessage, probeAgentType, CODE } = require('../src/probe');
const { summarizeHtmlPages } = require('../src/adapters/utils');
const { buildGuidance } = require('../src/probe');

const msg = (res, code) => failureMessage({ code: 1, stdout: '', stderr: '', ...res }, code, 120000);

describe('connection test: the reason, not the notice before it', () => {
  it('Codex with no sign-in: drops the WebSocket notice and reads it as not signed in', () => {
    const stderr = 'warning: Falling back from WebSockets to HTTPS transport. unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: wss://api.openai.com/v1/responses';
    const code = classifyFailure(stderr);
    assert.equal(code, CODE.NOT_LOGGED_IN);
    assert.match(msg({ stderr }, code), /^unexpected status 401 Unauthorized: Missing bearer/);
    assert.equal(classifyFailure('warning: Falling back from WebSockets to HTTPS transport. workspace routing discovery unauthorized (401)'), CODE.NOT_LOGGED_IN);
  });

  it('Codex: a web page it was answered with reads as its title, on the line that names the request', () => {
    // codex-cli 0.172, signed in with ChatGPT, on a network chatgpt.com turns
    // away: the page came a line per line of markup after "…403 Forbidden: <html>".
    const stderr = [
      '2026-12-07T06:40:11.123456Z ERROR codex_models_manager::manager: failed to refresh available models: unexpected status 403 Forbidden: <html>',
      '<head><title>403 Forbidden</title></head>',
      '<body>',
      '<center><h1>403 Forbidden</h1></center>',
      '<hr><center>cloudflare</center>',
      '</body>',
      '</html>, url: https://chatgpt.com/backend-api/codex/models?client_version=0.172.0',
      'ERROR: Reconnecting... 5/5',
      'ERROR: workspace routing discovery failed',
    ].join('\n');
    const code = classifyFailure(stderr);
    assert.equal(code, CODE.REGION_BLOCKED);
    assert.equal(
      msg({ stderr }, code),
      'ERROR codex_models_manager::manager: failed to refresh available models: unexpected status 403 Forbidden: '
      + 'The endpoint answered with a web page (HTTP 403, "403 Forbidden") instead of an API response. '
      + 'That is usually a firewall, proxy or Cloudflare check on this network, or a base URL that points at a website instead of its API.',
    );
  });

  it('cuts each web page down to its title, and leaves other text alone', () => {
    assert.equal(summarizeHtmlPages('a <!DOCTYPE html><html><head><title> Access denied | chatgpt.com used Cloudflare to restrict access </title></head></html>, url: x'),
      'a <html><title>Access denied | chatgpt.com used Cloudflare to restrict access</title>…</html>, url: x');
    assert.equal(summarizeHtmlPages('403: <html><body>no title</body></html>'), '403: <html>…</html>');
    // A page whose end was cut off ends at its line.
    assert.equal(summarizeHtmlPages('403: <html><head><title>Blocked</title>\nnext line'), '403: <html><title>Blocked</title>…</html>\nnext line');
    assert.equal(summarizeHtmlPages('use <b>bold</b> and an html file'), 'use <b>bold</b> and an html file');
    assert.equal(summarizeHtmlPages(undefined), '');
  });

  it('Gemini: the error line, not the account record dumped before it', () => {
    const stderr = [
      "  tierId: 'free-tier',",
      "  tierName: 'Gemini Code Assist for individuals'",
      '  }',
      ' ]',
      '}',
      'Ripgrep is not available. Falling back to GrepTool.',
      'Skill conflict detected: "agents-sdk" from "C:\\Users\\o\\.agents\\skills\\agents-sdk\\SKILL.md" is overriding the same skill from "C:\\Users\\o\\.gemini\\skills\\agents-sdk\\SKILL.md".',
      'An unexpected critical error occurred:IneligibleTierError: This client is no longer supported for Gemini Code Assist for individuals.',
    ].join('\n');
    const code = classifyFailure(stderr);
    assert.equal(msg({ stderr }, code), 'An unexpected critical error occurred:IneligibleTierError: This client is no longer supported for Gemini Code Assist for individuals.');
  });

  it("Codex timeout: config notices aren't the reason", () => {
    const stderr = [
      'warning: Codex is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings.',
      'user (C:\\Users\\x\\.codex\\config.toml): `network_access` is ignored.',
      'user (C:\\Users\\x\\.codex\\config.toml): `windows_wsl_setup_acknowledged` is ignored.',
      'warning: Under-development features enabled: chronicle. Under-development features are incomplete and may behave unpredictably.',
      'hook: SessionStart',
    ].join('\n');
    const code = classifyFailure(stderr, { timedOut: true });
    assert.equal(code, CODE.TIMEOUT);
    assert.equal(msg({ stderr, timedOut: true }, code), 'Timed out after 120s');
  });

  it("Claude: the sign-in reminder isn't \"not logged in\"", () => {
    const stderr = 'Warning: this sign-in ends between 2026-11-15 and 2026-11-18 (in 3 days at the earliest). Renewing it does not move those dates. Run claude auth login before then.';
    const code = classifyFailure(stderr, { timedOut: true });
    assert.equal(code, CODE.TIMEOUT);
    assert.equal(msg({ stderr, timedOut: true }, code), 'Timed out after 120s');
  });

  it("Claude: the newer sign-in reminder isn't \"not logged in\" either", () => {
    const stderr = 'Warning: this sign-in can end at any time from now until 2026-11-25. Renewing it does not move that date. Run claude auth login now, or use claude setup-token and set CLAUDE_CODE_OAUTH_TOKEN.';
    const code = classifyFailure(stderr, { timedOut: true });
    assert.equal(code, CODE.TIMEOUT);
    assert.equal(msg({ stderr, timedOut: true }, code), 'Timed out after 120s');
  });

  it("Claude: the untrusted-folder notice isn't the reason", () => {
    const stderr = 'Ignoring 14 permissions.allow entries from .claude/settings.local.json: this workspace has not been trusted.\nAPI Error: 401 invalid x-api-key';
    const code = classifyFailure(stderr);
    assert.equal(code, CODE.INVALID_API_KEY);
    assert.equal(msg({ stderr }, code), 'API Error: 401 invalid x-api-key');
  });

  it('a clean exit with no reply says so, not "Exited with code 0"', () => {
    assert.equal(msg({ code: 0 }, CODE.EMPTY_RESPONSE), 'The CLI finished without replying');
    assert.equal(msg({ code: 3 }, CODE.CLI_ERROR), 'Exited with code 3');
  });
});

// Daily errors dashboard, 2026-12-10.
describe('connection test: local services, web pages, the Codex banner', () => {
  const { buildGuidance, localRefusal, htmlPageSummary, pageGuidance } = require('../src/probe');
  const entry = { name: 'claude', label: 'Claude Code', env_config: [] };

  const BASE = { LLM_BASE_URL: 'http://127.0.0.1:8400/v1' };

  it('a refused connection where the base URL points names that local service, not the network', () => {
    assert.deepEqual(localRefusal('connect ECONNREFUSED 127.0.0.1:8400', [BASE]),
      { where: '127.0.0.1:8400', key: 'LLM_BASE_URL', proxy: false });
    assert.equal(localRefusal('connect ECONNREFUSED ::1:11434; connect ECONNREFUSED 127.0.0.1:11434', [{ OLLAMA_HOST: 'localhost:11434' }]).where, '[::1]:11434');
    const g = buildGuidance(CODE.NETWORK, entry, BASE, { detail: 'connect ECONNREFUSED 127.0.0.1:8400' }).join(' ');
    assert.match(g, /Nothing is answering at 127\.0\.0\.1:8400 on this device, where the agent's base URL \(LLM_BASE_URL\) points/);
    const proxied = buildGuidance(CODE.NETWORK, entry, { HTTPS_PROXY: 'http://127.0.0.1:7890' }, { detail: 'connect ECONNREFUSED 127.0.0.1:7890' }).join(' ');
    assert.match(proxied, /proxy setting \(HTTPS_PROXY\)/);
  });

  it('a refusal no setting of the agent names keeps the network advice', () => {
    // A local MCP server that is down, on an agent that calls api.openai.com.
    assert.equal(localRefusal('mcp client failed: connect ECONNREFUSED 127.0.0.1:3000', [{ OPENAI_BASE_URL: 'https://api.openai.com/v1' }]), null);
    assert.equal(localRefusal('connect ECONNREFUSED 128.121.146.109:443', [BASE]), null);
    // A relay quoting its own upstream: that machine's localhost.
    assert.equal(localRefusal('HTTP 502: {"error":{"message":"proxy: upstream unavailable: connect ECONNREFUSED 127.0.0.1:8400"}}', [BASE]), null);
    // The agent's own setting wins over a stale one in the daemon's env.
    assert.equal(localRefusal('connect ECONNREFUSED 127.0.0.1:3000',
      [{ OPENAI_BASE_URL: 'https://api.openai.com/v1' }, { OPENAI_BASE_URL: 'http://localhost:3000/v1' }]), null);
    // NO_PROXY lists hosts to bypass, not a proxy.
    assert.equal(localRefusal('connect ECONNREFUSED 127.0.0.1:80', [{ NO_PROXY: 'localhost', no_proxy: 'localhost' }]), null);
    const g = buildGuidance(CODE.NETWORK, entry, {}, { detail: 'connect ECONNREFUSED 127.0.0.1:3000' }).join(' ');
    assert.match(g, /could not reach the model provider/);
    assert.match(buildGuidance(CODE.NETWORK, entry, {}).join(' '), /could not reach the model provider/);
  });

  it('a web page in place of an API answer is said in words, not quoted as markup', () => {
    const cut = '…3h_ctkfaeun7f.js" async=""></script><meta name="robots" content="noindex"/><title>OpenAI</title><link rel="icon" href="/favicon.ico">';
    const s = htmlPageSummary(cut);
    assert.match(s, /^The endpoint answered with a web page \("OpenAI"\) instead of an API response/);
    assert.doesNotMatch(s, /<|script/);
    assert.match(htmlPageSummary('ERROR: unexpected status 502 Bad Gateway: <html>'),
      /^ERROR: unexpected status 502 Bad Gateway: The endpoint answered with a web page \(HTTP 502\)/);
    assert.equal(htmlPageSummary('ERROR: You\'ve hit your usage limit.'), '');
    const m = msg({ stderr: `ERROR: unexpected status 403 Forbidden: <!DOCTYPE html><html><head><title>Just a moment...</title></head></html>` }, CODE.CLI_ERROR);
    assert.match(m, /HTTP 403, "Just a moment\.\.\."/);
    // The reason ahead of the page stays, quotes and all.
    assert.match(htmlPageSummary('ERROR: unexpected status 403 Forbidden: {"detail":"Your key is suspended"} <html><title>x</title></html>'),
      /^ERROR: unexpected status 403 Forbidden: \{"detail":"Your key is suspended"\}: The endpoint answered/);
    // Markup elsewhere in the output (an MCP side service's login page) does
    // not replace the reason.
    const side = msg({ stderr: 'Error: 401 {"error":"Invalid API key provided"}\nmcp: rmcp::transport returned <html><title>Login</title></html>' }, CODE.INVALID_API_KEY);
    assert.match(side, /Invalid API key/);
    assert.doesNotMatch(side, /web page/);
    // The status on one line and the page below it.
    const split = msg({ stderr: 'ERROR: unexpected status 403 Forbidden:\n<!DOCTYPE html>\n<html><head><title>Just a moment...</title></head></html>' }, CODE.INVALID_API_KEY);
    assert.match(split, /^ERROR: unexpected status 403 Forbidden: The endpoint answered with a web page \(HTTP 403, "Just a moment\.\.\."\)/);
  });

  it('a page gets page guidance, not "replace your key"', () => {
    const g = buildGuidance(CODE.INVALID_API_KEY, entry, {}, { page: true }).join(' ');
    assert.deepEqual(buildGuidance(CODE.INVALID_API_KEY, entry, {}, { page: true }), pageGuidance('Claude Code'));
    assert.doesNotMatch(g, /rejected|Replace it/);
    // The provider's own busy status still reads as busy.
    assert.match(buildGuidance(CODE.SERVICE_UNAVAILABLE, entry, {}, { page: true }).join(' '), /temporarily unavailable/);
  });

  it('a timed-out Codex probe does not quote its sandbox or a spaced workdir as the reason', () => {
    const stderr = [
      'OpenAI Codex v0.170.0', '--------',
      'workdir: C:\\Users\\Jay Dee\\AppData\\Local\\Temp\\probe',
      'model: gpt-5.5', 'provider: openai', 'approval: never',
      'sandbox: workspace-write [workdir, /tmp, $TMPDIR] (network access enabled)',
      'session id: 01a25d2b-10a4-77f2-9e6d-1630cc7d0000', '--------', 'user', 'hi',
    ].join('\n');
    assert.equal(msg({ stderr, timedOut: true }, CODE.TIMEOUT), 'Timed out after 120s');
    // A sandbox line that is an error is still the reason.
    assert.match(msg({ stderr: 'sandbox: Landlock failed: permission denied' }, CODE.CLI_ERROR), /Landlock failed/);
  });
});

// Daily errors dashboard, 2026-12-14.
describe('connection test: Node notices, a slow local service, a missing native program', () => {
  const { buildGuidance, localRefusal } = require('../src/probe');
  const entry = { name: 'codex', label: 'Codex', env_config: [] };
  const BASE = { OPENAI_BASE_URL: 'http://127.0.0.1:4000/v1' };

  it("Node's own deprecation notice is not the reason", () => {
    const stderr = [
      '(node:68748) [DEP0190] DeprecationWarning: Passing args to a child process with shell option true can lead to security vulnerabilities, as the arguments are not escaped, only concatenated.',
      '(Use `node --trace-deprecation ...` to show where the warning was created)',
      'ERROR: unexpected status 401 Unauthorized: Incorrect API key provided',
    ].join('\n');
    assert.match(msg({ stderr }, classifyFailure(stderr)), /^ERROR: unexpected status 401/);
    assert.equal(classifyFailure(stderr), CODE.INVALID_API_KEY);
  });

  it('a local service that timed out is named, with what to check', () => {
    const detail = 'Request to 127.0.0.1:4000 timed out after 30s';
    assert.deepEqual(localRefusal(detail, [BASE]),
      { where: '127.0.0.1:4000', key: 'OPENAI_BASE_URL', proxy: false, timedOutAfter: 30 });
    const g = buildGuidance(classifyFailure(detail), entry, BASE, { detail }).join(' ');
    assert.match(g, /The local service at 127\.0\.0\.1:4000 on this device, where the agent's base URL \(OPENAI_BASE_URL\) points, took the connection but did not answer within 30s/);
    // Another port, a proxy on that port, or a remote host: the network advice.
    assert.equal(localRefusal('Request to 127.0.0.1:8787 timed out after 30s', [BASE]), null);
    assert.equal(localRefusal('Request to 127.0.0.1:7890 timed out after 30s', [{ HTTPS_PROXY: 'http://127.0.0.1:7890' }]), null);
    assert.equal(localRefusal('Request to api.example.com timed out after 30s', [BASE]), null);
    assert.equal(localRefusal('Request to localhost timed out after 30s', [{ LLM_BASE_URL: 'http://localhost/v1' }]).where, 'localhost');
  });

  it("npm's .cmd shim pointing at a native program that is not there is an incomplete install", () => {
    const out = `'"C:\\Users\\p\\.openagents\\runtimes\\claude\\node_modules\\.bin\\\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"' is not recognized as an internal or external command,\noperable program or batch file.`;
    assert.equal(classifyFailure(out), CODE.INSTALL_INCOMPLETE);
    assert.notEqual(classifyFailure("'F:\\Program' is not recognized as an internal or external command,"), CODE.INSTALL_INCOMPLETE);
    const zh = `'"C:\\Users\\p\\.openagents\\runtimes\\claude\\node_modules\\.bin\\\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"' 不是内部或外部命令，也不是可运行的程序\n或批处理文件。`;
    assert.equal(classifyFailure(zh), CODE.INSTALL_INCOMPLETE);
  });
});

describe('connection test: window titles, a key no header can carry, a refusal with a list (2026-12-22)', () => {
  it('a window title is not quoted with its escape codes', () => {
    const title = '\x1b]0;claude · not logged in\x07\x1b]2;claude · not logged in\x07';
    const code = classifyFailure(title);
    assert.equal(code, CODE.NOT_LOGGED_IN);
    assert.equal(msg({ stdout: title }, code), 'claude · not logged in');
    assert.equal(msg({ stdout: `${title}Not logged in · Please run /login` }, code), 'Not logged in · Please run /login');
  });

  it('Chinese text in the key field is a bad key; the same error from another header is not', async () => {
    const said = 'Cannot convert argument to a ByteString because the character at index 7 has a value of 23567 which is greater than 255.';
    const utils = require('../src/utils');
    const real = utils.testLLMConnection;
    utils.testLLMConnection = async () => ({ success: false, error: said });
    const run = (key) => {
      const entry = { name: 'codex', label: 'Codex', env_config: [{ name: 'OPENAI_API_KEY', password: true }], probe: { skip_cli_with_key: true }, check_ready: {} };
      return probeAgentType({
        registry: { getEntry: () => entry, getResolveRules: () => [] },
        healthCheck: () => ({ installed: true, ready: true }),
        getAgentEnv: () => ({}), resolveAgentEnv: (_t, env) => env, installer: { which: () => null },
      }, 'codex', { agentEnv: { OPENAI_API_KEY: key, OPENAI_BASE_URL: 'https://relay.example/v1' } });
    };
    try {
      const bad = await run('小米 sk-abc');
      assert.equal(bad.code, CODE.INVALID_API_KEY, JSON.stringify(bad));
      assert.match(bad.message, /cannot be part of a key/);
      const other = await run('sk-abcdefgh12345');
      assert.notEqual(other.code, CODE.INVALID_API_KEY);
      assert.match(other.message, /ByteString/);
    } finally { utils.testLLMConnection = real; }
  });

  it('a long list of models does not push out the sentence before it', () => {
    const models = Array.from({ length: 40 }, (_, i) => `- some-model-name-${i}`);
    const said = msg({ stderr: ['Pick another model for your account:', ...models].join('\n') }, CODE.CLI_ERROR);
    assert.equal(said, 'Pick another model for your account:');
    // A short list may be the reason itself.
    assert.match(msg({ stderr: 'Needs:\n- git\n- node' }, CODE.CLI_ERROR), /- git\n- node/);
  });
});

describe('connection test: a proxy that drops the TLS handshake', () => {
  // What CodeBuddy 2.191.0 prints on stderr behind such a proxy, exiting 0:
  // the error, every proxy variable it found, then the host.
  const PROXY = '(proxy: http_proxy=http://127.0.0.1:7897; https_proxy=http://127.0.0.1:7897; HTTP_PROXY=http://127.0.0.1:7897; HTTPS_PROXY=http://127.0.0.1:7897; NO_PROXY=localhost,127.0.0.1,::1; no_proxy=localhost,127.0.0.1,::1 -> https://www.codebuddy.ai)';
  const TLS = '502 安全连接建立失败：可能被防火墙或代理拦截了 HTTPS 流量（Client network socket disconnected before secure TLS connection was established）';
  const stderr = `${TLS} ${PROXY} (0123456789abcdef0123456789abcdef/01a2327b-cf7a-7299-b878-9df74bda3971)`;

  it('reads it as a network failure, not a CLI to debug', () => {
    const code = classifyFailure(stderr);
    assert.equal(code, CODE.NETWORK);
    assert.equal(classifyFailure(stderr, { timedOut: true }), CODE.NETWORK);
    const guidance = buildGuidance(code, { label: 'WorkBuddy' }, {}, { detail: stderr }).join(' ');
    assert.match(guidance, /network, proxy, and firewall/);
    assert.doesNotMatch(guidance, /without producing a response/);
  });

  it('reads the error a CLI left on stderr even when it exits 0', async () => {
    const run = (script) => probeAgentType({
      registry: { getEntry: () => ({ name: 'codebuddy', label: 'WorkBuddy', probe: { args: ['-e', script], timeout_s: 30 } }) },
      getAgentEnv: () => ({}),
      resolveAgentEnv: (_t, e) => e,
      healthCheck: () => ({ installed: true, ready: true, binary: process.execPath }),
    }, 'codebuddy');
    const r = await run(`console.error(${JSON.stringify(stderr)})`);
    assert.equal(r.code, CODE.NETWORK, JSON.stringify(r));
    assert.ok(r.message.startsWith(TLS), r.message);
    assert.match(r.guidance.join(' '), /network, proxy, and firewall/);
    // Nothing a rule knows is still an empty reply.
    assert.equal((await run('console.error("bye")')).code, CODE.EMPTY_RESPONSE);
  });

  it('does not take a notice for the error when a CLI exits 0 having said nothing else', async () => {
    const run = (script) => probeAgentType({
      registry: { getEntry: () => ({ name: 'codebuddy', label: 'WorkBuddy', probe: { args: ['-e', script], timeout_s: 30 } }) },
      getAgentEnv: () => ({}),
      resolveAgentEnv: (_t, e) => e,
      healthCheck: () => ({ installed: true, ready: true, binary: process.execPath }),
    }, 'codebuddy');
    // Harmless lines that happen to hold a word a rule knows.
    for (const notice of [
      'hook: billing check answered 402 payment required',
      'mcp startup: failed: billing: 401 Unauthorized, invalid api key',
      'Warning: this sign-in ends between 2026-12-24 and 2026-12-26. Run claude auth login before then.',
    ]) {
      const r = await run(`console.error(${JSON.stringify(notice)})`);
      assert.equal(r.code, CODE.EMPTY_RESPONSE, `${notice} -> ${JSON.stringify(r)}`);
    }
    // The same words outside a notice are the reason.
    const told = await run('console.error("Error: 401 Unauthorized, invalid api key")');
    assert.notEqual(told.code, CODE.EMPTY_RESPONSE, JSON.stringify(told));
  });

  it('keeps the start of the reason and leaves the proxy settings out', () => {
    const message = msg({ stderr }, CODE.NETWORK);
    assert.ok(message.startsWith(TLS), message);
    assert.match(message, /\(via proxy -> https:\/\/www\.codebuddy\.ai\)/);
    assert.doesNotMatch(message, /7897|_proxy=/i);
  });

  it('leaves the word proxy alone where it is not a settings dump', () => {
    const relay = 'HTTP 502: {"error":{"message":"proxy: upstream unavailable (proxy: none)"}}';
    assert.equal(msg({ stderr: relay }, classifyFailure(relay)), relay);
    const plain = 'connect ECONNREFUSED 127.0.0.1:443 (proxy: http://127.0.0.1:7890)';
    assert.equal(msg({ stderr: plain }, classifyFailure(plain)), 'connect ECONNREFUSED 127.0.0.1:443 (via proxy)');
  });
});

// Daily errors dashboard, 2026-12-24.
describe('connection test: Codex approval notice, a proxy answering for Anthropic, a model the key may not use', () => {
  it("Codex's notice about approvals is not why it timed out", () => {
    const notice = [
      'WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.',
      '- To review requests yourself, run this turn from the TUI.',
      "- To change the thread's saved reviewer, pass `--approvals-reviewer auto-review` to `codex exec resume`.",
      "- To disable approval prompts for this and future turns, pass `--config 'approval_policy=\"never\"'` to `codex exec resume`.",
    ].join('\n');
    assert.equal(msg({ stderr: notice, timedOut: true }, CODE.TIMEOUT), 'Timed out after 120s');
    const more = `${notice}\nERROR: stream disconnected before completion: tls handshake eof`;
    assert.equal(classifyFailure(more, { timedOut: true }), CODE.NETWORK);
    assert.match(msg({ stderr: more, timedOut: true }, CODE.NETWORK), /^Timed out after 120s: ERROR: stream disconnected/);
  });

  it('a 403 that is not about the key does not read as a bad key', () => {
    assert.equal(classifyFailure("Claude Code couldn't load your organization's settings: the reply came from a network proxy, not Anthropic (HTTP 403, no request id)."), CODE.NETWORK);
    assert.equal(classifyFailure('HTTP 403: {"error":{"message":"权限不足，无法访问该资源","type":"team_model_access_denied","param":"model","code":"403"}}'), CODE.BAD_MODEL);
    assert.equal(classifyFailure('HTTP 403: {"error":{"message":"Forbidden","code":"403"}}'), CODE.INVALID_API_KEY);
  });
});

describe('connection test: a token count, permission notices, a sign-in that cannot be renewed (2026-12-31)', () => {
  const HELD_OPEN = 'user\nhi\ncodex\nHi! How can I help?\ntokens used\n10,403';

  it('does not read a Codex token count as HTTP 403', () => {
    assert.equal(classifyFailure(HELD_OPEN, { timedOut: true }), CODE.TIMEOUT);
    assert.equal(msg({ stderr: 'tokens used\n10,403', timedOut: true }, CODE.TIMEOUT), 'Timed out after 120s');
    assert.equal(classifyFailure('unexpected status 403 Forbidden: denied'), CODE.INVALID_API_KEY);
  });

  it('passes a Codex that answered and was then held open', async () => {
    const script = `process.stderr.write(${JSON.stringify(HELD_OPEN)}); setTimeout(() => {}, 30000);`;
    const connector = {
      registry: { getEntry: () => ({ name: 'codex', label: 'Codex', probe: { args: ['-e', script] } }) },
      healthCheck: () => ({ installed: true, ready: true, binary: process.execPath }),
      getAgentEnv: () => ({}),
      resolveAgentEnv: (_t, env) => env,
    };
    // Any type but codex would skip the transcript; its own -c flags are added
    // after the script, where Node ignores them.
    const r = await probeAgentType(connector, 'codex', { timeoutMs: 1500 });
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /did not exit/);
  });

  it('leaves out Claude Code notices about unknown permission rules', () => {
    const stderr = 'Permission deny rule "MultiEdit" matches no known tool \u2014 check for typos.\nPermission deny rule "ToolSearch" matches no known tool \u2014 check for typos.';
    assert.equal(msg({ stderr, timedOut: true }, CODE.TIMEOUT), 'Timed out after 120s');
  });

  it('reads a refused token refresh as an expired sign-in, an outage as not one', () => {
    assert.equal(classifyFailure('Failed to refresh token: 400 Bad Request'), CODE.SESSION_EXPIRED);
    assert.notEqual(classifyFailure('Failed to refresh token: 503 Service Unavailable'), CODE.SESSION_EXPIRED);
  });
});
