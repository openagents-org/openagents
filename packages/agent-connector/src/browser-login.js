'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const quote = value => `'${String(value).replace(/'/g, `'"'"'`)}'`;
const stripAnsi = text => text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');

const host = (url, hosts, test) => !url.username && !url.password && !url.port && hosts.includes(url.hostname) && test(url.pathname);
const OPENAI_DEVICE = url => host(url, ['auth.openai.com'], p => p === '/codex/device');
const CURSOR_LOGIN = url => host(url, ['cursor.com', 'www.cursor.com'], p => p === '/loginDeepControl'
  || (p === '/api/auth/login' && (url.searchParams.get('redirect_uri') || '').startsWith('/loginDeepControl')));

/**
 * Every agent whose own CLI can sign in without a browser on the device.
 * `args` is the CLI's login, `link` accepts the only sign-in page it may
 * print, `deviceCode` means it also prints a one-time code to enter there,
 * `pasteCode` means the page hands back a code the CLI reads on stdin,
 * `answers` presses keys for prompts the CLI asks before it prints the link,
 * and `pipes` means the login prints its link and reads its code over plain
 * pipes, with no terminal — the only way it runs on Windows, which has no
 * `script`. Checked by running each one with its stdio piped (claude 2.1,
 * codex 0.172, opencode 1.17): GitHub Copilot's waits on a menu instead.
 */
const LOGIN_SPECS = {
  claude: { default: { args: ['auth', 'login'], link: url => host(url, ['claude.ai', 'claude.com'], p => p.endsWith('/oauth/authorize')), pasteCode: true, pipes: true } },
  codex: { default: { args: ['login', '--device-auth'], link: OPENAI_DEVICE, deviceCode: true, pipes: true } },
  // Grok Build (formerly Cursor), separate from its desktop app; the CLI polls
  // cursor.com until the page approves it. `grok login` prints
  // cursor.com/api/auth/login?redirect_uri=/loginDeepControl…, the legacy
  // `cursor-agent login` cursor.com/loginDeepControl?…. Both print the link and
  // wait over plain pipes (grok 2.0.21, cursor-agent 2026.12.04, on Windows).
  cursor: { default: { args: ['login'], link: CURSOR_LOGIN, pipes: true } },
  // `-p`/`-m` skip OpenCode's provider and method menus (1.17+).
  opencode: {
    chatgpt: { args: ['auth', 'login', '-p', 'openai', '-m', 'ChatGPT Pro/Plus (headless)'], link: OPENAI_DEVICE, deviceCode: true, pipes: true },
    copilot: { args: ['auth', 'login', '-p', 'github-copilot'], link: url => host(url, ['github.com'], p => p === '/login/device'), deviceCode: true,
      answers: [{ prompt: /GitHub deployment type/, keys: '\r' }] },
  },
};
const BROWSER_LOGIN_TYPES = Object.keys(LOGIN_SPECS);

function loginSpec(type, method) {
  const specs = LOGIN_SPECS[type];
  if (!specs) return null;
  return specs[method || 'default'] || specs[Object.keys(specs)[0]];
}

/**
 * Sign-in methods a type offers in the workspace: ['default'] when it has one.
 * On Windows only those that run over plain pipes.
 */
function loginMethods(type, platform = process.platform) {
  const specs = LOGIN_SPECS[type] || {};
  return Object.keys(specs).filter(m => platform !== 'win32' || specs[m].pipes);
}

function loginDetails(type, raw, method) {
  const spec = loginSpec(type, method);
  if (!spec) return {};
  const links = [...raw.matchAll(/\x1b\]8;[^;]*;(https:\/\/[^\x07\x1b]+)/g)].map(m => m[1]);
  const text = stripAnsi(raw);
  links.push(...(text.match(/https:\/\/[^\s<>]+/g) || []));
  const url = links.find(link => {
    try { return spec.link(new URL(link)); } catch { return false; }
  });
  return { url, code: spec.deviceCode ? (text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/) || [])[0] : undefined };
}

/** Native CLI owns OAuth and stores its credentials. Never relay its raw output. */
class BrowserLogin {
  /**
   * @param {object} [opts]
   * @param {(type: string) => Promise<boolean>} opts.verify - whether the type is signed in now
   * @param {(type: string) => void} [opts.onDone] - a sign-in finished signed in
   * @param {(type: string, status: string) => void} [opts.onEnd] - a sign-in ended,
   *   however it ended (done, failed, cancelled): what the device reports about
   *   the type may have changed — a CLI's login can remove the sign-in it had
   *   before (`codex login` deletes ~/.codex/auth.json as it starts).
   */
  constructor({ spawnProcess = spawn, verify, onDone = () => {}, onEnd = () => {} } = {}) {
    this.spawnProcess = spawnProcess;
    this.verify = verify;
    this.onDone = onDone;
    this.onEnd = onEnd;
    this.sessions = new Map();
  }

  start(owner, type, binary, env, platform = process.platform, method) {
    const windows = platform === 'win32';
    // On Windows a method that needs a terminal (Copilot) is not offered.
    const offered = loginMethods(type, platform);
    const chosen = method ? (offered.includes(method) ? method : null) : offered[0];
    const spec = windows ? (chosen ? loginSpec(type, chosen) : null) : loginSpec(type, method);
    if (!spec || !(['linux', 'darwin'].includes(platform) || (windows && spec.pipes))) throw new Error('Browser sign-in is not supported on this device.');
    if (!binary || !(windows ? path.win32.isAbsolute(binary) : binary.startsWith('/'))) throw new Error('Install this agent on the device before signing in.');
    for (const session of this.sessions.values()) {
      if (session.type === type && ['starting', 'waiting'].includes(session.status)) {
        if (session.owner !== owner) throw new Error('Another sign-in is already running on this device.');
        this.cancel(owner, session.id);
      }
    }
    const args = spec.args;
    const cleanEnv = windows
      ? { ...env, COLUMNS: '500' }
      : { ...env, BROWSER: '/usr/bin/false', COLUMNS: '500', LINES: '60', TERM: 'xterm-256color' };
    for (const key of Object.keys(cleanEnv)) if (/API_KEY|AUTH_TOKEN|OAUTH_TOKEN|BASE_URL/.test(key)) delete cleanEnv[key];
    let proc;
    if (windows) {
      // No pseudo-terminal: the CLI runs with its stdio piped, which the
      // `pipes` logins handle. An npm `.cmd` shim needs cmd.exe to run.
      const shim = /\.(cmd|bat)$/i.test(binary);
      const line = [binary, ...args].map(a => `"${String(a).replace(/"/g, '""')}"`).join(' ');
      proc = shim
        ? this.spawnProcess(env.ComSpec || env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true })
        : this.spawnProcess(binary, args, { env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } else {
      // CLI links must not wrap at the pseudo-terminal's default 80 columns.
      const command = `stty cols 500 rows 60; exec ${[binary, ...args].map(quote).join(' ')}`;
      const scriptArgs = platform === 'darwin' ? ['-q', '/dev/null', '/bin/sh', '-c', command]
        : ['-q', '-e', '-c', command, '/dev/null'];
      // Node implements stdin pipes as sockets on macOS. BSD script rejects
      // tcgetattr's ENOTSUP on those; cat gives it an ordinary POSIX pipe.
      const program = platform === 'darwin' ? '/bin/bash' : 'script';
      const programArgs = platform === 'darwin'
        ? ['-c', `exec ${['script', ...scriptArgs].map(quote).join(' ')} < <(cat)`] : scriptArgs;
      proc = this.spawnProcess(program, programArgs, { env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    }
    const session = { id: crypto.randomUUID(), owner, type, method: method && LOGIN_SPECS[type][method] ? method : undefined, spec, answered: 0, proc, windows, status: 'starting', raw: '', expiresAt: Date.now() + 10 * 60_000 };
    this.sessions.set(session.id, session);
    const finish = (status) => {
      session.status = status;
      session.raw = '';
      session.url = undefined;
      session.code = undefined;
      clearTimeout(session.timer);
      try { this.onEnd(type, status); } catch { /* reporting only */ }
    };
    const receive = chunk => {
      if (!['starting', 'waiting'].includes(session.status)) return;
      session.raw = (session.raw + chunk.toString()).slice(-64_000);
      const answer = (spec.answers || [])[session.answered];
      if (answer && answer.prompt.test(stripAnsi(session.raw))) {
        session.answered += 1;
        try { proc.stdin.write(answer.keys); } catch { /* exit/error handlers finish it */ }
      }
      const details = loginDetails(type, session.raw, session.method);
      if (details.url) Object.assign(session, details, { status: 'waiting' });
    };
    proc.stdout.on('data', receive);
    proc.stderr.on('data', receive);
    proc.on('error', () => finish('failed'));
    proc.stdin.on('error', () => finish('failed'));
    proc.on('exit', async code => {
      proc.stdin.destroy?.();
      if (!['starting', 'waiting'].includes(session.status)) return;
      try {
        const ready = code === 0 && await this.verify(type);
        if (!['starting', 'waiting'].includes(session.status)) return;
        finish(ready ? 'done' : 'failed');
        if (ready) this.onDone(type);
      } catch { finish('failed'); }
    });
    session.timer = setTimeout(() => this.cancel(owner, session.id), 10 * 60_000);
    session.timer.unref?.();
    const cleanup = setTimeout(() => { this.cancel(owner, session.id); this.sessions.delete(session.id); }, 15 * 60_000);
    cleanup.unref?.();
    return this.read(owner, session.id);
  }

  /**
   * A finished session for a type that is signed in already, with no login run:
   * a CLI's login can sign it out first (`codex login --device-auth` deletes
   * the credentials it finds), so it is never started over a sign-in in place.
   */
  alreadySignedIn(owner, type, method) {
    const session = { id: crypto.randomUUID(), owner, type, method: method && LOGIN_SPECS[type]?.[method] ? method : undefined, status: 'done', raw: '', expiresAt: Date.now() + 10 * 60_000 };
    this.sessions.set(session.id, session);
    const cleanup = setTimeout(() => this.sessions.delete(session.id), 15 * 60_000);
    cleanup.unref?.();
    return this.read(owner, session.id);
  }

  session(owner, id) {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) throw new Error('Sign-in expired. Start again.');
    return session;
  }

  read(owner, id) {
    const { type, method, status, url, code, expiresAt } = this.session(owner, id);
    return { sessionId: id, type, ...(method ? { method } : {}), status, url, code, expiresAt };
  }

  input(owner, id, code) {
    const session = this.session(owner, id);
    if (!session.spec.pasteCode || session.status !== 'waiting' || session.sent || typeof code !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(code)) throw new Error('Start a new sign-in and paste the complete authorization code.');
    session.sent = true;
    session.raw = '';
    session.proc.stdin.write(`${code}\r`);
    return this.read(owner, id);
  }

  cancel(owner, id) {
    const session = this.session(owner, id);
    if (['starting', 'waiting'].includes(session.status)) {
      session.status = 'cancelled';
      try { this.onEnd(session.type, 'cancelled'); } catch { /* reporting only */ }
      session.raw = ''; session.url = undefined; session.code = undefined;
      clearTimeout(session.timer);
      if (session.windows) {
        // The CLI can sit under cmd.exe (an npm shim): end the whole tree.
        try { spawnSync('taskkill', ['/pid', String(session.proc.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }); } catch { /* fall through */ }
        try { session.proc.kill(); } catch { /* already gone */ }
      } else {
        try { process.kill(-session.proc.pid, 'SIGTERM'); } catch { session.proc.kill(); }
      }
    }
    return this.read(owner, id);
  }

  close() { for (const session of this.sessions.values()) this.cancel(session.owner, session.id); }
}

module.exports = { BrowserLogin, BROWSER_LOGIN_TYPES, loginDetails, loginMethods, loginSpec };
