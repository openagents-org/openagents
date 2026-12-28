'use strict';

// Before ./index so the daemon and every `agn` subprocess inherit the same
// no-stray-console-window default on Windows. See win-console.js.
require('./win-console').installWindowsHideDefault();

const path = require('path');
const { AgentConnector, Daemon } = require('./index');
const { hasCredentialMetadata, formatAuthGuidance } = require('./auth-guidance');
const { AUTH_MODE_KEY, CLI_LOGIN, isCliLogin } = require('./env');
const { loginCommandOf } = require('./agent-login');

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

// Flags that may be given more than once (`agn env x --set A=1 --set B=2`).
// They always parse to an array; every other flag keeps its last value.
const REPEATABLE_FLAGS = new Set(['set']);

function parseArgs(argv) {
  const args = argv.slice(2);
  const flags = {};
  const allPositional = [];
  const setFlag = (name, value) => {
    if (REPEATABLE_FLAGS.has(name)) (flags[name] = flags[name] || []).push(value);
    else flags[name] = value;
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        setFlag(a.slice(2, eq), a.slice(eq + 1));
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        setFlag(a.slice(2), args[i + 1]);
        i++;
      } else {
        setFlag(a.slice(2), true);
      }
    } else {
      allPositional.push(a);
    }
  }

  const cmd = allPositional[0] || 'status';
  const positional = allPositional.slice(1);

  return { cmd, flags, positional };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getConnector(flags) {
  const opts = {};
  if (flags.config) opts.configDir = flags.config;
  if (flags.endpoint || process.env.OPENAGENTS_ENDPOINT) {
    opts.workspaceEndpoint = flags.endpoint || process.env.OPENAGENTS_ENDPOINT;
  }
  return new AgentConnector(opts);
}

function print(msg) { process.stdout.write(msg + '\n'); }

// ---------------------------------------------------------------------------
// Banner — the OpenAgents wordmark (figlet "Small Slant", pure ASCII so it
// renders on every console including legacy Windows codepages). Colored with
// a cyan→violet gradient only on a real TTY; pipes and NO_COLOR get plain
// text. 47 columns wide, so it fits any 80-column terminal.
// ---------------------------------------------------------------------------
const OA_LOGO = [
  '  ____                ___                __    ',
  ' / __ \\___  ___ ___  / _ |___ ____ ___  / /____',
  '/ /_/ / _ \\/ -_) _ \\/ __ / _ `/ -_) _ \\/ __(_-<',
  '\\____/ .__/\\__/_//_/_/ |_\\_, /\\__/_//_/\\__/___/',
  '    /_/                 /___/                  ',
];

function printBanner() {
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  // 256-color gradient, one shade per row: cyan → azure → blue → violet.
  const shades = [51, 45, 39, 63, 99];
  let version = '';
  try { version = require('../package.json').version; } catch {}
  print('');
  OA_LOGO.forEach((line, i) => {
    print(useColor ? `\x1b[38;5;${shades[i]}m${line}\x1b[0m` : line);
  });
  const tag = `  v${version} · multi-agent orchestration for your machine`;
  print(useColor ? `\x1b[2m${tag}\x1b[0m` : tag);
  print('');
}

function table(rows, headers) {
  if (rows.length === 0) return;
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i] || '').length))
  );
  print(headers.map((h, i) => h.padEnd(widths[i])).join('  '));
  print(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    print(row.map((c, i) => String(c || '').padEnd(widths[i])).join('  '));
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// `agn up` from inside an app's sandbox, while the daemon runs outside it.
const FOREIGN_DAEMON = (pid) => `Daemon already running on this computer, outside this sandbox (PID ${pid}); using it.`;

async function cmdUp(connector, flags) {
  if (flags.foreground) {
    // Run in foreground. daemonize() already guards its own child, but the
    // launcher spawns `up --foreground` DIRECTLY — bypassing that guard — so a
    // stale/empty pid file used to let it pile up dozens of daemons that each
    // join the workspace as the same agents (session wars, duplicate replies).
    // Enforce the singleton here using process-liveness from the pid OR status
    // file, so a clobbered pid file can't defeat it.
    const daemon = connector.createDaemon();
    const other = Daemon.runningDaemonPid(daemon.config.configDir);
    if (other) {
      print(`Daemon already running (PID ${other}); not starting another.`);
      return;
    }
    const hidden = await Daemon.foreignDaemonPid(daemon.config.configDir);
    if (hidden) { print(FOREIGN_DAEMON(hidden)); return; }
    await daemon.start();
  } else {
    const pid = connector.getDaemonPid();
    if (pid) {
      print(`Daemon already running (PID ${pid})`);
      return;
    }
    const hidden = await Daemon.foreignDaemonPid(connector._configDir);
    if (hidden) { print(FOREIGN_DAEMON(hidden)); return; }
    // Daemonize
    const foregroundArgs = [process.argv[1], 'up', '--foreground'];
    if (flags.config) foregroundArgs.push('--config', flags.config);
    connector.startDaemon(foregroundArgs);
  }
}

async function cmdDown(connector) {
  const stopped = connector.stopDaemon();
  if (stopped) {
    print('Daemon stopped');
  } else {
    print('Daemon is not running');
  }
}

async function cmdRestart(connector, flags) {
  // Stop then start. stopDaemon() already SIGTERM/SIGKILLs and waits for the
  // process to die, but poll getDaemonPid() (which checks liveness) until the
  // pid clears so the singleton guard in cmdUp can't trip on a not-yet-gone
  // daemon and refuse to start.
  const stopped = connector.stopDaemon();
  print(stopped ? 'Daemon stopped' : 'Daemon was not running');
  for (let i = 0; i < 25 && connector.getDaemonPid(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await cmdUp(connector, flags);
}

async function cmdStatus(connector) {
  const pid = connector.getDaemonPid();
  if (!pid) {
    print('Daemon is not running');
  } else {
    print(`Daemon running (PID ${pid})`);
  }

  const agents = connector.listAgents();
  if (agents.length === 0) {
    print('\nNo agents configured. Run: agn create <name> --type <type>');
    return;
  }

  const status = connector.getDaemonStatus();
  const rows = agents.map((a) => {
    const s = status[a.name] || {};
    const state = s.state || (pid ? 'stopped' : '-');
    const restarts = s.restarts || 0;
    return [a.name, a.type, state, a.network || '(local)', restarts > 0 ? `${restarts}` : ''];
  });
  print('');
  table(rows, ['NAME', 'TYPE', 'STATE', 'NETWORK', 'RESTARTS']);
}

async function cmdCreate(connector, flags, positional) {
  const name = positional[0];
  if (!name) { print('Usage: agn create <name> [--type <type>] [--install]'); return; }
  const type = flags.type || 'openclaw';
  const role = flags.role || 'worker';

  // Validate the runtime type BEFORE creating any local entry. A typo'd or
  // otherwise unknown type (e.g. "calude") must not leave a broken agent in
  // config — an uninstalled-but-valid type is fine and handled further down.
  if (!connector.registry.getEntry(type)) {
    const known = connector.registry.getCatalogSync().map((e) => e.name).sort();
    print(`Error: unknown agent type '${type}'.`);
    print(`Supported types: ${known.join(', ')}`);
    print('Run `agn search` to browse available agent types.');
    process.exitCode = 1;
    return;
  }

  try {
    // Stored absolute: a relative --path is relative to this shell, and the
    // daemon that later runs the agent has a different cwd.
    // An OpenCode agent needs a model on its command line. Nothing sets one
    // here (a jam's live agent is made this way), so keep the one the
    // person's own OpenCode uses; a model set for the agent later wins.
    let env;
    if (type === 'opencode') {
      try {
        const model = require('./join').opencodeModelForNewAgent();
        if (model) env = { OPENCODE_DEFAULT_MODEL: model };
      } catch {}
    }
    connector.addAgent({ name, type, role, path: flags.path ? path.resolve(String(flags.path)) : process.cwd(), ...(env ? { env } : {}) });

    // Signal daemon to pick up the new agent
    try { connector.sendDaemonCommand('reload'); } catch {}

    // Newly created agents are local-only until connected to a workspace.
    // Without a workspace connection they will not appear in the Workspace Dashboard.
    const created = connector.config.getAgent(name);
    if (created && !created.network) {
      print(`Created local agent: ${name} (type: ${type})`);
      print('');
      print('This agent is local-only and will not appear in Workspace Dashboard yet.');
      print('');
      print('To connect it to a Workspace, run:');
      // A paired device already holds the credential — point at the
      // pairing-first form instead of the deprecated manual-token one.
      let pairings = [];
      try { pairings = require('./node-config').listPairings().filter((p) => p && p.workspace_slug); } catch {}
      if (pairings.length) {
        for (const p of pairings.slice(0, 3)) {
          print(`  agn connect ${name} --workspace ${p.workspace_slug}${p.workspace_name ? `   (${p.workspace_name})` : ''}`);
        }
      } else {
        print(`  agn connect ${name} <workspace-token>`);
        print('Or pair this device first: agn device connect <pairing-code>');
      }
    } else {
      print(`Agent '${name}' created (type: ${type})`);
    }

    if (!connector.isInstalled(type)) {
      if (!flags.install) {
        print(`Runtime '${type}' is not installed. Run: agn install ${type}`);
        return;
      }

      print(`Installing ${type}...`);
      try {
        await connector.install(type);
        print(`${type} installed`);
      } catch (e) {
        print(`Warning: install failed: ${e.message}`);
      }
    } else if (flags.install) {
      // Installed only means found. A CLI whose program is missing (an old
      // codex of the user's own, its native build gone) was connected as it
      // was, and the agent's first message was its first failure. Put a
      // working copy where the agent looks first; the user's own is left alone.
      const check = await connector.installer.verifyCli(type);
      if (check.ok === false) {
        print(`${type} is installed (${check.binary || 'not found'}) but does not start: ${check.detail || check.code}`);
        print(`Installing a working copy of ${type}...`);
        try {
          await connector.installer.repairStreaming(type);
          print(`${type} installed`);
        } catch (e) {
          print(`Warning: install failed: ${e.message}`);
        }
      }
    }
  } catch (e) {
    print(`Error: ${e.message}`);
    process.exitCode = 1;
  }
}

async function cmdRemove(connector, _flags, positional) {
  const name = positional[0];
  if (!name) { print('Usage: agn remove <name>'); return; }
  const result = connector.removeAgent(name) || {};
  try { connector.sendDaemonCommand('reload'); } catch {}
  print(`Agent '${name}' removed`);
  const left = result.leftBehind || [];
  const unread = result.unreadable || [];
  if (left.length) {
    print(`Warning: ${left.length} session/cursor file(s) of '${name}' could not be deleted (in use by another program?):`);
    for (const file of left) print(`  ${file.path} (${file.code})`);
  }
  for (const dir of unread) {
    print(`Warning: could not read ${dir.path} (${dir.code}); session/cursor files of '${name}' there may be left behind.`);
  }
  for (const other of result.leftAlone || []) {
    print(`Note: left ${other} alone; it is named like a session/cursor file of '${name}' but is not one.`);
  }
  if (left.length || unread.length) {
    print(`An agent added again as '${name}' would pick them up; delete them first.`);
  }
}

async function cmdStart(connector, _flags, positional) {
  const name = positional[0];
  if (!name) { print('Usage: agn start <name>'); return; }
  // `start` must be idempotent — it ensures the agent is running, it does NOT
  // forcibly restart one that already is. Send `start:` (which the daemon
  // guards: relaunch only when not already running) rather than `restart:`.
  // A blind `restart:` tears down the workspace session the daemon already
  // joined on launch and re-joins as the same agent; the server revokes the
  // first session, so the agent stops the moment it next touches the workspace
  // (first user message → "thinking..." then silence). The launcher already
  // sends `start:`; this aligns the CLI with it.
  connector.sendDaemonCommand(`start:${name}`);
  print(`Sent start command for '${name}'`);
}

async function cmdStop(connector, _flags, positional) {
  const name = positional[0];
  if (!name) { print('Usage: agn stop <name>'); return; }
  connector.sendDaemonCommand(`stop:${name}`);
  print(`Sent stop command for '${name}'`);
}

async function cmdInstall(connector, _flags, positional) {
  const type = positional[0];
  if (!type) { print('Usage: agn install <type>'); return; }

  if (connector.isInstalled(type)) {
    print(`${type} is already installed`);
    return;
  }

  print(`Installing ${type}...`);
  try {
    const result = await connector.install(type);
    print(`${type} installed successfully`);
    if (result.output) print(result.output);
  } catch (e) {
    print(`Error: ${e.message}`);
    process.exitCode = 1;
  }
}

async function cmdUninstall(connector, _flags, positional) {
  const type = positional[0];
  if (!type) { print('Usage: agn uninstall <type>'); return; }

  print(`Uninstalling ${type}...`);
  try {
    const result = await connector.uninstall(type);
    print(`${type} uninstalled`);
    if (result.output) print(result.output);
  } catch (e) {
    print(`Error: ${e.message}`);
    process.exitCode = 1;
  }
}

async function cmdSearch(connector, flags, positional) {
  const query = positional[0] || '';
  let catalog;
  try {
    catalog = await connector.getCatalog();
  } catch {
    catalog = connector.registry.getCatalogSync().map((e) => {
      const info = connector.installer.getInstallInfo(e.name);
      return { ...e, installed: info.installed, managed: info.managed, location: info.location };
    });
  }

  if (query) {
    const q = query.toLowerCase();
    catalog = catalog.filter((e) =>
      e.name.includes(q) || (e.label || '').toLowerCase().includes(q) ||
      (e.description || '').toLowerCase().includes(q) ||
      (e.tags || []).some((t) => t.includes(q))
    );
  }

  if (catalog.length === 0) {
    print(query ? `No agents matching '${query}'` : 'No agents in catalog');
    return;
  }

  const rows = catalog.map((e) => [
    e.name,
    e.label || e.name,
    e.installed ? 'installed' : '',
    (e.description || '').slice(0, 50),
  ]);
  table(rows, ['NAME', 'LABEL', 'STATUS', 'DESCRIPTION']);
}

async function cmdList(connector) {
  const agents = connector.listAgents();
  if (agents.length === 0) {
    print('No agents configured');
    return;
  }
  const rows = agents.map((a) => [
    a.name, a.type, a.role, a.network || '(local)',
  ]);
  table(rows, ['NAME', 'TYPE', 'ROLE', 'NETWORK']);
}

async function cmdRuntimes(connector, flags) {
  // Machine-readable detection for every supported type: installed? logged-in?
  // Used by the daemon to report node runtimes to the workspace (Add-agent
  // gallery). Emits ONLY JSON on stdout.
  if (flags && flags.json) {
    // --types a,b,c limits the run to those entries: the daemon splits
    // detection over several of these so one slow CLI cannot hold up the rest.
    const only = typeof flags.types === 'string'
      ? new Set(flags.types.split(',').map((s) => s.trim()).filter(Boolean))
      : null;
    const catalog = connector.registry.getCatalogSync().filter((e) => !only || only.has(e.name));
    let agents = [];
    try { agents = connector.config.getAgents() || []; } catch {}
    const runtimes = catalog.map((e) => {
      let h;
      try { h = connector.healthCheck(e.name); } catch { h = {}; }
      // The workspace's Configure saves a key on the AGENT (daemon.yaml), never
      // in <type>.env, so judged on the type alone a Kimi or Pi agent that
      // answered fine read "Needs login" in the workspace while the launcher,
      // which judges the type again with its agents' env, said Ready. Judge it
      // the way the daemon launches it: a type is ready when one of its agents
      // is.
      //
      // That key is that agent's alone: a new agent of the type does not get
      // it. `typeReady` keeps the type's own answer (<type>.env, this
      // process's environment, the CLI's sign-in) for the add form, which
      // otherwise read Ready and added an agent with no key at all.
      const typeReady = !!h.ready;
      // Whether the CLI itself is signed in on this device, keys aside: what an
      // agent added on "the account signed in on the device" runs on, the add
      // form's only choice besides a key. Null for a type with no sign-in. A
      // type ready on a key never said whether it is signed in as well, so
      // only that case is asked again, with keys not counting.
      let signedIn = null;
      if (loginCommandOf(e)) {
        if (!h.installed || !h.ready) signedIn = false;
        else if (h.auth_mode === 'cli_login') signedIn = true;
        else {
          try { signedIn = !!connector.healthCheck(e.name, { cliLogin: true }).ready; } catch { signedIn = false; }
        }
      }
      let agentEnv = null;
      if (h.installed && !h.ready) {
        for (const a of agents) {
          if ((a.type || 'openclaw') !== e.name) continue;
          let ah;
          try { ah = connector.healthCheck(e.name, { cliLogin: isCliLogin(a.env), agentEnv: a.env || {} }); } catch { continue; }
          if (ah && ah.ready) { h = { ...h, ...ah, installed: true }; agentEnv = a.env || {}; break; }
        }
      }
      // Credential contract, upward half: STATUS goes up, the secret stays on
      // this device. `mode` says how the type authenticates today
      // (subscription = CLI/OAuth login, api_key = a stored key, none = not
      // configured); keyMasked shows only the key's tail.
      let keyMasked = null;
      try {
        const env = { ...(connector.env.load(e.name) || {}), ...(agentEnv || {}) };
        const key = env.LLM_API_KEY || null;
        if (key && key.length > 7) keyMasked = `…${key.slice(-4)}`;
        else if (key) keyMasked = '…';
      } catch {}
      const mode = !h.ready
        ? 'none'
        : h.auth_mode === 'cli_login'
          ? 'subscription'
          : h.auth_mode === 'api_key'
            ? 'api_key'
            : 'none';
      return {
        type: e.name,
        installed: !!h.installed,
        ready: !!h.ready,
        typeReady,
        signedIn,
        version: h.version || null,
        reason: h.reason || null,
        message: h.message || null,
        authStatus: h.auth_status || null,
        auth: { mode, keyMasked: mode === 'api_key' ? keyMasked : null },
      };
    });
    process.stdout.write(JSON.stringify(runtimes));
    return;
  }

  let catalog;
  try {
    catalog = await connector.getCatalog();
  } catch {
    catalog = connector.registry.getCatalogSync().map((e) => {
      const info = connector.installer.getInstallInfo(e.name);
      return { ...e, installed: info.installed, managed: info.managed, location: info.location };
    });
  }

  const installed = catalog.filter((e) => e.installed);
  if (installed.length === 0) {
    print('No agent runtimes installed');
    return;
  }

  const rows = installed.map((e) => {
    const binary = connector.installer.which(e.name) || '-';
    return [e.name, e.label || e.name, binary];
  });
  table(rows, ['NAME', 'LABEL', 'PATH']);
}

async function cmdConnect(connector, flags, positional) {
  const name = positional[0];
  // Token resolution order: positional arg / --token flag, then env vars.
  // OPENAGENTS_WORKSPACE_TOKEN is preferred; OA_WORKSPACE_TOKEN is supported
  // for compatibility with the existing mcp-server env var.
  const token = positional[1]
    || flags.token
    || process.env.OPENAGENTS_WORKSPACE_TOKEN
    || process.env.OA_WORKSPACE_TOKEN;

  if (!name) {
    print('Usage: agn connect <agent-name> <token>');
    print('       agn connect <agent-name> --workspace <slug>   (paired/known workspace, no token)');
    process.exitCode = 1;
    return;
  }

  // --workspace <slug|id>: bind to a workspace this device already knows —
  // a registered network or a device pairing. No token, no /v1/token/resolve,
  // no server round-trip; the credential is already on disk. This is the
  // pairing-first path; the token form below stays for manual connection.
  if (flags.workspace && typeof flags.workspace === 'string') {
    connectKnownWorkspace(connector, name, flags.workspace, flags.connection);
    return;
  }

  if (!token) {
    // No token supplied and none in the environment. Never prompt — keep
    // CI / non-interactive environments from hanging. Print a helpful error
    // explaining why the agent stays invisible and how to fix it.
    print('Workspace token is required.');
    print('Local-only agents do not appear in Workspace Dashboard until connected.');
    print('Run:');
    print(`  agn connect ${name} <workspace-token>`);
    process.exitCode = 1;
    return;
  }

  print(`Resolving workspace token...`);
  try {
    const info = await connector.resolveToken(token);
    const slug = info.slug || info.workspace_id;
    const wsName = info.name || slug;

    // Save network
    connector.config.addNetwork({
      id: info.workspace_id,
      slug,
      name: wsName,
      endpoint: info.endpoint || connector.workspace.endpoint,
      token,
    });

    // Connect agent
    connector.connectWorkspace(name, slug);
    print(`'${name}' connected to workspace '${wsName}'`);
    // Manual token connection is being retired in favor of device pairing.
    // It keeps working (backward compatibility is deliberate); this is the
    // CLI half of the dismissible launcher notice.
    if (!process.env.OPENAGENTS_NO_DEPRECATION_NOTES) {
      print('note: manual token connection is being retired in favor of device pairing.');
      print('      Pair once with `agn device connect <code>`, then `agn connect <agent> --workspace <slug>`.');
      print('      (Silence this note with OPENAGENTS_NO_DEPRECATION_NOTES=1.)');
    }

    // Signal daemon reload
    const pid = connector.getDaemonPid();
    if (pid) {
      connector.sendDaemonCommand(`restart:${name}`);
      print('Daemon notified');
    } else {
      print('Daemon is not running. Run `agn up` to bring this agent online.');
    }
  } catch (e) {
    print(`Error: ${e.message}`);
    process.exitCode = 1;
  }
}

/**
 * Bind an agent to a workspace already known to this device, by slug or id.
 * Sources, in order: registered networks (daemon.yaml), then device pairings
 * (node.json) — a pairing registers its network on the spot so the daemon can
 * pick up the token. Never touches the server.
 */
function connectKnownWorkspace(connector, name, ref, connectionId) {
  const matches = require('./node-config').listPairings().filter((p) => p.workspace_slug === ref || p.workspace_id === ref);
  if ((!connectionId && matches.length > 1) || (connectionId && !matches.some((p) => p.node_id === connectionId))) {
    throw new Error("Choose a device connection with --connection <id>");
  }
  const chosen = matches.find((p) => !connectionId || p.node_id === connectionId);
  const networks = connector.config.getNetworks() || [];
  let net = networks.find((n) => n.slug === ref || n.id === ref);

  if (!net) {
    const nodeCfg = require('./node-config');
    const pairing = (nodeCfg.listPairings() || []).find(
      (p) => p.workspace_slug === ref || p.workspace_id === ref,
    );
    if (pairing && pairing.token) {
      connector.config.addNetwork({
        id: pairing.workspace_id,
        slug: pairing.workspace_slug,
        name: pairing.workspace_name || pairing.workspace_slug,
        endpoint: pairing.endpoint || connector.workspace.endpoint,
        token: pairing.token,
      });
      net = { slug: pairing.workspace_slug, name: pairing.workspace_name };
    }
  }

  if (!net) {
    const known = [
      ...new Set([
        ...networks.map((n) => n.slug || n.id),
        ...(() => {
          try {
            return require('./node-config').listPairings().map((p) => p.workspace_slug);
          } catch { return []; }
        })(),
      ]),
    ].filter(Boolean);
    print(`No workspace '${ref}' is known on this device.`);
    if (known.length) print(`Known workspaces: ${known.join(', ')}`);
    print('Pair this device first (`agn device connect <code>`), or connect with a token.');
    process.exitCode = 1;
    return;
  }

  const slug = net.slug || ref;
  connector.connectWorkspace(name, slug);
  if (chosen) connector.config.updateAgent(name, { node_id: chosen.node_id });
  print(`'${name}' connected to workspace '${net.name || slug}'`);

  const pid = connector.getDaemonPid();
  if (pid) {
    connector.sendDaemonCommand(`restart:${name}`);
    print('Daemon notified');
  } else {
    print('Daemon is not running. Run `agn up` to bring this agent online.');
  }
}

const { workspaceWebUrl, pairDevice } = require('./join');

/**
 * `agn device <connect|status>` — pair this device (formerly "node") to a
 * workspace. `agn node`, `agn devices` and `agn nodes` are aliases so existing
 * scripts and older docs keep working; the product wording is "device".
 */
async function cmdNode(connector, flags, positional) {
  const sub = positional[0] || 'status';
  const nodeCfg = require('./node-config');

  if (sub === 'connect') {
    const code = positional[1] || flags.code;
    if (!code) {
      print('Usage: agn device connect <pairing-code>');
      print('Get a pairing code from your workspace: Devices → Connect a device.');
      process.exitCode = 1;
      return;
    }
    let info;
    try {
      info = nodeCfg.gatherDeviceInfo();
    } catch (e) {
      // Pairing on top of an unreadable node.json would replace the pairings
      // it holds; stop instead, so nothing is lost while it is sorted out.
      print(`Could not read ${nodeCfg.NODE_FILE}: ${e.message}`);
      print('Close anything that may have it open and try again.');
      process.exitCode = 1;
      return;
    }
    if (flags.type) info.deviceType = flags.type;   // server | laptop | desktop
    if (flags.name) info.name = flags.name;

    // Existing pairings up front, so a re-run shows where this device already
    // lives instead of looking like a first-time setup.
    const priorPairings = nodeCfg.listPairings().filter((p) => p.node_id);
    if (priorPairings.length) {
      print('This device is already paired with:');
      for (const p of priorPairings) {
        print(`  ${p.workspace_name || p.workspace_slug} — ${workspaceWebUrl(p.workspace_slug || p.workspace_id, p.endpoint)}`);
      }
      print('');
    }

    print('Connecting this device to your workspace...');
    try {
      const { res, alreadyPaired } = await pairDevice(connector, code, info, priorPairings);
      if (alreadyPaired) {
        print(`Already paired with '${res.workspaceName}' (${res.workspaceSlug}) — refreshed this device's credential.`);
      } else {
        print(`Device connected to workspace '${res.workspaceName}' (${res.workspaceSlug})`);
      }
      print(`  This device: ${info.hostname} (${info.deviceType})`);

      // (Re)start the daemon so it runs the CURRENT launcher build and loads
      // the new node identity. A daemon started before the connect-a-node
      // feature has no node-heartbeat loop, so reusing it would leave the node
      // showing offline — recycle it rather than reuse it.
      if (connector.getDaemonPid()) {
        print('  Restarting daemon...');
        connector.stopDaemon();
        for (let i = 0; i < 25 && connector.getDaemonPid(); i++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      } else {
        print('  Starting daemon...');
      }
      connector.startDaemon();
      print('');
      // The user came from the workspace's "Connect a Node" page — send them
      // straight back there with a clickable link, not more CLI homework.
      print('All set! Open your workspace to add and manage agents on this device:');
      print(`  ${workspaceWebUrl(res.workspaceSlug, connector.workspace.endpoint)}`);
    } catch (e) {
      print(`Error: ${e.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'status') {
    const pairings = nodeCfg.listPairings().filter((p) => p.node_id);
    if (!pairings.length) {
      print('No device connected. Run: agn device connect <pairing-code>');
      return;
    }
    print(`Device connected to ${pairings.length} workspace(s):`);
    for (const p of pairings) {
      const slug = p.workspace_slug || p.workspace_id;
      print(`  ${p.workspace_name || slug} (${slug}) — ${workspaceWebUrl(slug, p.endpoint)}`);
    }
    return;
  }

  print('Usage: agn device <connect|status> [pairing-code]   (alias: agn node)');
  process.exitCode = 1;
}

/**
 * `agn join <pairing-code>` — run from inside an agent (Claude Code, Codex,
 * ...): connect that agent to the workspace. See join.js.
 */
async function cmdJoin(connector, flags, positional) {
  const { join } = require('./join');
  process.exitCode = await join({
    code: positional[0] || flags.code,
    flags: { ...flags, autostart: flags['no-autostart'] ? false : flags.autostart },
    connector,
    print,
  });
}

async function cmdDisconnect(connector, _flags, positional) {
  const name = positional[0];
  if (!name) { print('Usage: agn disconnect <agent-name>'); return; }
  connector.disconnectWorkspace(name);
  print(`'${name}' disconnected from workspace`);

  const pid = connector.getDaemonPid();
  if (pid) {
    connector.sendDaemonCommand(`restart:${name}`);
  }
}

async function cmdLogs(connector, flags, positional) {
  const agent = positional[0] || flags.agent;
  const lines = parseInt(flags.lines || flags.n || '50', 10);
  const logLines = connector.getLogs(agent, lines);
  for (const line of logLines) {
    if (line) print(line);
  }
}

async function cmdAutostart(connector, flags) {
  const autostart = require('./autostart');
  if (flags.disable) {
    autostart.disable();
    print('Autostart disabled.');
  } else {
    const result = autostart.enable(connector._config ? connector._config.configDir : require('path').join(require('os').homedir(), '.openagents'));
    print(`Autostart enabled.${result.path ? ` Config: ${result.path}` : ''}`);
  }
}

async function cmdWorkspace(connector, flags, positional) {
  const sub = positional[0] || 'list';
  const subArgs = positional.slice(1);

  switch (sub) {
    case 'create': {
      const name = subArgs[0] || flags.name || 'My Workspace';
      print(`Creating workspace '${name}'...`);
      try {
        const result = await connector.createWorkspace({ name });
        print(`Workspace created: ${result.name}`);
        print(`  Slug:  ${result.slug}`);
        print(`  Token: ${result.token}`);
        print(`  URL:   ${result.url}`);
      } catch (e) {
        print(`Error: ${e.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'join': {
      const token = subArgs[0] || flags.token;
      if (!token) { print('Usage: agn workspace join <token>'); return; }
      try {
        const info = await connector.resolveToken(token);
        connector.config.addNetwork({
          id: info.workspace_id,
          slug: info.slug || info.workspace_id,
          name: info.name || info.slug,
          endpoint: info.endpoint || connector.workspace.endpoint,
          token,
        });
        print(`Joined workspace '${info.name || info.slug}'`);
      } catch (e) {
        print(`Error: ${e.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'list':
    default: {
      const workspaces = connector.listWorkspaces();
      if (workspaces.length === 0) {
        print('No workspaces configured');
        return;
      }
      const rows = workspaces.map((w) => [w.slug, w.name, w.endpoint || '-']);
      table(rows, ['SLUG', 'NAME', 'ENDPOINT']);
      break;
    }
  }
}

async function cmdEnv(connector, flags, positional) {
  const type = positional[0];
  if (!type) { print('Usage: agn env <type> [--set KEY=VALUE]'); return; }

  const setVals = flags.set || [];
  if (setVals.length) {
    // Validate every pair before saving any, so a typo in the last one does
    // not leave the first ones half-applied.
    const updates = {};
    for (const setVal of setVals) {
      const eq = typeof setVal === 'string' ? setVal.indexOf('=') : -1;
      if (eq < 1) { print('Usage: --set KEY=VALUE'); return; }
      updates[setVal.slice(0, eq)] = setVal.slice(eq + 1);
    }
    connector.saveAgentEnv(type, updates);
    try { connector.sendDaemonCommand('reload'); } catch {}
    print(`Saved ${Object.keys(updates).join(', ')} for ${type}`);
    return;
  }

  // Show current env
  const env = connector.getAgentEnv(type);
  const fields = connector.getEnvFields(type);

  if (fields.length > 0) {
    for (const field of fields) {
      const val = env[field.name];
      const display = field.password && val ? '***' : (val || '(not set)');
      print(`  ${field.name}: ${display}  ${field.required ? '(required)' : ''}`);
    }
    return;
  }

  // No env_config, but the agent may still require a sign-in/credential (e.g.
  // Gemini's OAuth login). Surface readiness + login guidance from the registry
  // check_ready rather than a misleading "No env vars configured". Gated on
  // credential metadata so plain no-config agents keep their existing output.
  const entry = connector.registry.getEntry(type);
  if (hasCredentialMetadata(entry && entry.check_ready)) {
    let health = null;
    try { health = connector.healthCheck(type); } catch {}
    const g = formatAuthGuidance(entry, health);
    print(`${entry.label || type} authentication status: ${g.ready ? 'Ready' : 'Not ready'}`);
    print('');
    for (const line of g.lines) print(line);
    return;
  }

  const entries = Object.entries(env);
  if (entries.length === 0) {
    print(`No env vars configured for ${type}`);
  } else {
    for (const [k, v] of entries) {
      print(`  ${k}: ${v}`);
    }
  }
}

async function cmdToolMode(connector, _flags, positional) {
  const first = positional[0];
  const second = positional[1];

  // agn tool-mode --all <mode>
  if (first === '--all') {
    const targetMode = second;
    if (!targetMode || (targetMode !== 'mcp' && targetMode !== 'skills')) {
      print("Usage: agn tool-mode --all <mcp|skills>");
      process.exitCode = 1;
      return;
    }
    const agents = connector.config.getAgents();
    if (agents.length === 0) { print('No agents configured'); return; }
    for (const a of agents) {
      connector.config.updateAgent(a.name, { tool_mode: targetMode });
      print(`  ${a.name}: ${a.tool_mode || 'skills'} → ${targetMode}`);
    }
    try { connector.sendDaemonCommand('reload'); } catch {}
    print(`\nSet all ${agents.length} agent(s) to '${targetMode}' mode.`);
    return;
  }

  if (!first) {
    // Show tool mode for all agents
    const agents = connector.config.getAgents();
    if (agents.length === 0) {
      print('No agents configured');
      return;
    }
    for (const a of agents) {
      print(`  ${a.name}: ${a.tool_mode || 'skills'}`);
    }
    print('\nUsage: agn tool-mode <agent|--all> <mcp|skills>');
    return;
  }

  if (!second) {
    // Show tool mode for specific agent
    const agent = connector.config.getAgent(first);
    if (!agent) { print(`Agent '${first}' not found`); process.exitCode = 1; return; }
    print(`${first}: ${agent.tool_mode || 'skills'}`);
    print('\nUsage: agn tool-mode <agent|--all> <mcp|skills>');
    return;
  }

  if (second !== 'mcp' && second !== 'skills') {
    print(`Invalid mode: ${second}. Must be 'mcp' or 'skills'.`);
    process.exitCode = 1;
    return;
  }

  connector.config.updateAgent(first, { tool_mode: second });
  try { connector.sendDaemonCommand('reload'); } catch {}
  print(`Set tool mode for ${first} to '${second}'`);
  if (second === 'skills') {
    print('Agent will use SKILL.md (Bash + curl) instead of MCP server for workspace tools.');
  } else {
    print('Agent will use MCP server for workspace tools (default).');
  }
}

async function cmdToolActivity(connector, _flags, positional) {
  const first = positional[0];
  const second = positional[1];
  const modes = require('./adapters/base').TOOL_ACTIVITY_MODES;
  const usage = 'Usage: agn tool-activity <agent|--all> <full|names-only|hidden>';

  // agn tool-activity --all <mode>
  if (first === '--all') {
    if (!modes.includes(second)) {
      print('Usage: agn tool-activity --all <full|names-only|hidden>');
      process.exitCode = 1;
      return;
    }
    const agents = connector.config.getAgents();
    if (agents.length === 0) { print('No agents configured'); return; }
    for (const a of agents) {
      connector.config.updateAgent(a.name, { tool_activity: second });
      print(`  ${a.name}: ${a.tool_activity || 'default'} → ${second}`);
    }
    try { connector.sendDaemonCommand('reload'); } catch {}
    print(`\nSet all ${agents.length} agent(s) to '${second}'.`);
    return;
  }

  if (!first) {
    // Show tool activity for all agents
    const agents = connector.config.getAgents();
    if (agents.length === 0) {
      print('No agents configured');
      return;
    }
    for (const a of agents) {
      print(`  ${a.name}: ${a.tool_activity || 'default'}`);
    }
    print(`\n${usage}`);
    return;
  }

  if (!second) {
    // Show tool activity for a specific agent
    const agent = connector.config.getAgent(first);
    if (!agent) { print(`Agent '${first}' not found`); process.exitCode = 1; return; }
    print(`${first}: ${agent.tool_activity || 'default'}`);
    print(`\n${usage}`);
    return;
  }

  if (!modes.includes(second)) {
    print(`Invalid mode: ${second}. Must be 'full', 'names-only' or 'hidden'.`);
    process.exitCode = 1;
    return;
  }

  connector.config.updateAgent(first, { tool_activity: second });
  try { connector.sendDaemonCommand('reload'); } catch {}
  print(`Set tool activity for ${first} to '${second}'`);
  if (second === 'hidden') {
    print('Tool calls will not be posted to the thread at all.');
  } else if (second === 'names-only') {
    print('Tool calls will show the tool name, never the arguments.');
  } else {
    print('Tool calls will show the tool name and a short argument preview.');
  }
}

async function cmdJam(flags, positional) {
  const jam = require('./jam-setup');
  const action = positional[0] || 'setup';
  if (action === 'remove') {
    const { removed } = jam.remove();
    if (!removed.length) { print('The OpenAgents Jam skill is not installed.'); return; }
    for (const r of removed) print(`Removed the skill from ${r.agent} (${r.folder})`);
    return;
  }
  if (action !== 'setup') { print('Usage: agn jam [setup|remove] [--endpoint <url>]'); process.exitCode = 1; return; }
  const endpoint = flags.endpoint || process.env.OPENAGENTS_ENDPOINT || jam.DEFAULT_ENDPOINT;
  const { installed, fromServer } = await jam.setup({ endpoint });
  for (const i of installed) print(`Installed the OpenAgents Jam skill for ${i.agent}: ${i.file}`);
  if (!fromServer) print(`(Couldn't reach ${endpoint}; installed the built-in copy, which points at the same address.)`);
  print('');
  print('Now, in Claude Code (or another agent above), say "start a jam" or type /openagents-jam.');
}

async function cmdSkills(connector, _flags, positional) {
  const { SKILL_CATALOG, getSkillDefaults } = require('./skill-catalog');
  const toggleable = SKILL_CATALOG.filter(s => s.toggleable);
  const first = positional[0];
  const second = positional[1];
  const third = positional[2];

  // agn skills → list skills for all agents
  if (!first) {
    const agents = connector.config.getAgents();
    if (agents.length === 0) { print('No agents configured'); return; }
    for (const a of agents) {
      const defaults = getSkillDefaults();
      const skills = a.skills || {};
      const parts = toggleable.map(s => {
        const enabled = skills[s.id] !== undefined ? skills[s.id] : defaults[s.id];
        return `${enabled ? '+' : '-'}${s.id}`;
      });
      print(`  ${a.name}: ${parts.join(' ')}`);
    }
    print('\nUsage: agn skills <agent> [enable|disable <skill>]');
    print('Available skills: ' + toggleable.map(s => s.id).join(', '));
    return;
  }

  // agn skills catalog → show full catalog
  if (first === 'catalog') {
    print('Skill Hub — Available Skills:\n');
    for (const s of SKILL_CATALOG) {
      const tag = s.toggleable ? (s.defaultEnabled ? '[on]' : '[off]') : '[always]';
      print(`  ${s.id.padEnd(16)} ${tag.padEnd(10)} ${s.name}`);
      print(`  ${''.padEnd(16)} ${''.padEnd(10)} ${s.description}`);
      print('');
    }
    return;
  }

  const agent = connector.config.getAgent(first);
  if (!agent) { print(`Agent '${first}' not found`); process.exitCode = 1; return; }

  // agn skills <agent> → show agent's skills
  if (!second) {
    const defaults = getSkillDefaults();
    const skills = agent.skills || {};
    print(`Skills for ${first}:\n`);
    for (const s of toggleable) {
      const enabled = skills[s.id] !== undefined ? skills[s.id] : defaults[s.id];
      const marker = enabled ? '  ✓' : '  ✗';
      print(`${marker} ${s.id.padEnd(14)} ${s.name} — ${s.description}`);
    }
    print('\nUsage: agn skills <agent> enable|disable <skill>');
    return;
  }

  // agn skills <agent> enable|disable <skill>
  if (second !== 'enable' && second !== 'disable') {
    print(`Unknown action: ${second}. Use 'enable' or 'disable'.`);
    process.exitCode = 1;
    return;
  }
  if (!third) {
    print(`Usage: agn skills ${first} ${second} <skill>`);
    print('Available skills: ' + toggleable.map(s => s.id).join(', '));
    process.exitCode = 1;
    return;
  }

  const skillDef = toggleable.find(s => s.id === third);
  if (!skillDef) {
    print(`Unknown skill: ${third}`);
    print('Available skills: ' + toggleable.map(s => s.id).join(', '));
    process.exitCode = 1;
    return;
  }

  const current = agent.skills || {};
  const updated = { ...current, [third]: second === 'enable' };
  connector.config.updateAgent(first, { skills: updated });
  try { connector.sendDaemonCommand('reload'); } catch {}
  const verb = second === 'enable' ? 'Enabled' : 'Disabled';
  print(`${verb} '${skillDef.name}' for ${first}`);
}

async function cmdTestLLM(connector, _flags, positional) {
  const type = positional[0];
  if (!type) { print('Usage: agn test-llm <type>'); return; }

  const env = connector.getAgentEnv(type);
  const resolved = connector.resolveAgentEnv(type, env);
  const effective = { ...env, ...resolved };

  print(`Testing LLM connection for ${type}...`);
  const result = await connector.testLLM(effective);
  if (result.success) {
    print(`Success! Model: ${result.model}, Response: ${result.response}`);
  } else {
    print(`Failed: ${result.error}`);
    process.exitCode = 1;
  }
}

/**
 * `agn verify-cli <type> [--binary <path>] [--timeout <ms>]`: whether the CLI
 * an agent of this type would run starts, as one JSON line (installer
 * verifyCli). Not listed in the help: the launcher runs it with the daemon's
 * Node and environment, so the CLI is found and started exactly as the
 * daemon's agent would find and start it.
 */
async function cmdVerifyCli(connector, flags, positional) {
  const type = positional[0];
  if (!type) { print('Usage: agn verify-cli <type> [--binary <path>] [--timeout <ms>]'); process.exitCode = 1; return; }
  const timeoutMs = Number.parseInt(flags.timeout, 10);
  const result = await connector.installer.verifyCli(type, {
    binary: typeof flags.binary === 'string' ? flags.binary : null,
    ...(timeoutMs > 0 ? { timeoutMs } : {}),
  });
  print(JSON.stringify(result));
}

async function cmdProbe(connector, flags, positional) {
  const target = positional[0];
  if (!target) { print('Usage: agn probe <type|agent> [--json] [--sign-in]'); return; }

  // Accept an agent name — probe its type on that agent's own env, so a
  // signed-in agent is tested on its sign-in rather than the type's key.
  // --sign-in (as for `agn models`): the target is a type, tested on the
  // device's own CLI sign-in with no key at all. A credentials file on disk
  // is not a working sign-in: `claude auth status` and `codex login status`
  // both say "logged in" for one that can no longer be renewed.
  let type = target;
  let agentEnv;
  if (flags && flags['sign-in']) {
    agentEnv = { [AUTH_MODE_KEY]: CLI_LOGIN };
  } else {
    try {
      const agent = connector.config.getAgent(target);
      if (agent) { type = agent.type || 'openclaw'; agentEnv = agent.env || {}; }
    } catch {}
  }

  const result = await connector.probeAgentType(type, { agentEnv });
  // The daemon probes by agent name: a name that is neither an agent here nor
  // a type is an agent that is gone, not a type the catalog lacks.
  if (!agentEnv && result.code === 'unknown_type') {
    result.message = `No agent named '${target}' on this device`;
  }

  if (flags && flags.json) {
    // Machine consumers (the daemon's probe_agent node command) read ONLY
    // stdout JSON — same contract as `agn runtimes --json`.
    process.stdout.write(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (result.ok) {
    print(`OK (${result.method}, ${result.durationMs}ms)${result.reply ? ` — ${result.reply}` : ''}`);
    if (result.code === 'static_only') print(result.message);
  } else if (result.ok === null) {
    // Nothing could be run and the sign-in could not be checked either.
    print(`UNVERIFIED ${result.message || ''}`.trim());
    process.exitCode = 1;
  } else {
    print(`FAILED [${result.code}] ${result.message || ''}`.trim());
    for (const line of result.guidance || []) print(`  → ${line}`);
    process.exitCode = 1;
  }
}

/**
 * `agn login <type|agent>` — run the agent CLI's own sign-in on this device.
 * See agent-login.js for why this is more than the bare login command.
 */
async function cmdLogin(connector, flags, positional) {
  const target = (positional[0] || '').trim();
  if (!target) {
    print('Usage: agn login <type|agent>');
    print("Signs the agent's own CLI in to its account on this device, e.g. agn login codex");
    process.exitCode = 1;
    return;
  }
  // A type first: the first agent of a type is often named after it.
  let type = target;
  let entry = connector.registry.getEntry(target);
  let agentEnv = null;
  if (!entry) {
    const agent = connector.config.getAgent(target);
    if (agent) {
      type = agent.type || 'openclaw';
      entry = connector.registry.getEntry(type);
      agentEnv = agent.env || {};
    }
  }
  if (!entry) {
    print(`Unknown agent type or agent '${target}'. See: agn search`);
    process.exitCode = 1;
    return;
  }
  const label = entry.label || type;
  const { loginPlan, loginEnvFor, loginInstructions } = require('./agent-login');
  const plan = loginPlan(entry);
  if (!plan) {
    print(`${label} has no sign-in of its own. Give it an API key instead, in the workspace or with: agn env ${type} --set <KEY>=<value>`);
    process.exitCode = 1;
    return;
  }
  const bin = connector.installer.which(type);
  if (!bin) {
    print(`${label} is not installed on this device. Install it first: agn install ${type}`);
    process.exitCode = 1;
    return;
  }

  // wsl.spawn: a CLI installed inside a WSL distro signs in over there.
  const { spawn } = require('./wsl');
  const { getEnhancedEnv } = require('./paths');
  const { shouldUseShellForBinary } = require('./adapters/health-status');
  const shell = shouldUseShellForBinary(bin);
  print(`Signing in ${label}: ${[plan.command.split(/\s+/)[0], ...plan.args].join(' ')}`);
  if (plan.headless && plan.args.includes('--device-auth')) {
    print('No browser on this machine: open the link below on any device and enter the code.');
  }
  if (!process.stdin.isTTY) {
    print('Warning: this is not an interactive terminal. The sign-in may need one to take input; if it stalls, run this command in a terminal.');
  }
  // The site the agent runs on, so the session the sign-in leaves is one it
  // can use (CodeBuddy's region). The agent's own env first, then its type's,
  // then — for a type — what the agents of that type agree on.
  let typeEnv = {};
  try { typeEnv = connector.getAgentEnv(type) || {}; } catch {}
  let siblingEnvs = [];
  if (!agentEnv) {
    try {
      siblingEnvs = (connector.config.getAgents() || [])
        .filter((a) => (a.type || 'openclaw') === type)
        .map((a) => ({ ...typeEnv, ...(a.env || {}) }));
    } catch {}
  }
  const loginEnv = loginEnvFor(type, [agentEnv, typeEnv], siblingEnvs);
  for (const line of loginInstructions(type, loginEnv)) print(line);
  print('');
  // The CLI owns the terminal until it is done. Ctrl+C reaches it too, and it
  // decides what that means; this process waits to report the result.
  const ignoreInterrupt = () => {};
  process.on('SIGINT', ignoreInterrupt);
  const code = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(shell ? `"${bin}"` : bin, plan.args, {
        stdio: 'inherit',
        env: { ...getEnhancedEnv(), ...loginEnv },
        shell,
      });
    } catch (e) {
      print(`Could not start ${bin}: ${e.message}`);
      resolve(1);
      return;
    }
    child.on('error', (e) => { print(`Could not start ${bin}: ${e.message}`); resolve(1); });
    child.on('exit', (c) => resolve(c == null ? 1 : c));
  });
  process.removeListener('SIGINT', ignoreInterrupt);

  // The CLI's word is not enough (some exit 0 on a cancelled login): ask the
  // same readiness check the daemon uses, with keys not counting.
  let ready = false;
  // On the agent's env where there is one, so a session for the other site
  // does not count (CodeBuddy).
  try {
    ready = !!connector.installer.healthCheck(type, agentEnv ? { cliLogin: true, agentEnv } : { cliLogin: true }).ready;
  } catch {}
  // Have a running daemon re-detect and report, so the workspace updates now.
  try { connector.sendDaemonCommand('detect'); } catch {}
  print('');
  if (ready) {
    print(`✓ ${label} is signed in on this device. The workspace will show it as ready shortly.`);
  } else {
    print(`✗ ${label} is still not signed in${code ? ` (the login exited with code ${code})` : ''}.`);
    process.exitCode = 1;
  }
}

async function cmdModels(connector, flags, positional) {
  const target = positional[0];
  if (!target) { print('Usage: agn models <type|agent> [--json] [--sign-in]'); return; }

  // Accept an agent name, as `agn probe` does: its CLI is asked on that
  // agent's own env, so a signed-in agent answers for its sign-in.
  // --sign-in: the target is a type, asked on the device's own sign-in with
  // no key at all, as an agent added with "sign in on the device" runs. Not
  // looked up as an agent: the first agent of a type is often named after it.
  let type = target;
  let agentEnv;
  let agentName;
  if (flags && flags['sign-in']) {
    agentEnv = { [AUTH_MODE_KEY]: CLI_LOGIN };
  } else {
    try {
      const agent = connector.config.getAgent(target);
      if (agent) { type = agent.type || 'openclaw'; agentEnv = agent.env || {}; agentName = agent.name; }
    } catch {}
  }

  const result = await connector.listCliModels(type, { agentEnv, agentName });

  if (flags && flags.json) {
    // Machine consumers (the daemon's model sweep) read ONLY stdout JSON —
    // same contract as `agn probe --json`.
    process.stdout.write(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (!result.ok) {
    print(`FAILED ${result.error || ''}`.trim());
    process.exitCode = 1;
    return;
  }
  for (const m of result.models) print(m.label === m.id ? m.id : `${m.id}  ${m.label}`);
}

async function cmdVersion() {
  const pkg = require('../package.json');
  print(`${pkg.name} v${pkg.version}`);
}

async function cmdUpdate(connector) {
  const { checkForUpdate, runUpdate, currentVersion } = require('./update-check');
  const info = await checkForUpdate();
  if (!info) {
    print('Could not reach the npm registry. Check your network.');
    process.exitCode = 1;
    return;
  }
  if (!info.isNewer) {
    print(`Already on the latest version (${currentVersion()}).`);
    return;
  }
  print(`Updating ${info.current} → ${info.latest}...`);
  const ok = runUpdate();
  if (!ok) {
    print('Update failed.');
    process.exitCode = 1;
    return;
  }
  print(`Updated to ${info.latest}.`);

  // Recycle a running daemon so the new build takes effect immediately. Without
  // this, a long-lived daemon keeps executing the OLD in-memory code (and misses
  // new features) until the next manual restart or reboot — the failure mode
  // that left a connected node showing offline after its launcher was upgraded.
  try {
    if (connector && connector.getDaemonPid()) {
      print('Restarting daemon to apply the update...');
      connector.stopDaemon();
      for (let i = 0; i < 25 && connector.getDaemonPid(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      connector.startDaemon();
    }
  } catch (e) {
    print(`Note: could not restart the daemon automatically (${e.message}). Run 'agn restart'.`);
  }
}

async function cmdHelp() {
  printBanner();
  print(`Usage: agn <command> [options]

Commands:
  up [--foreground]           Start daemon (background by default)
  down                        Stop daemon
  restart [--foreground]      Restart daemon (down + up)
  status                      Show agent status
  list                        List configured agents
  create <name> [--type T]    Create a new agent
  remove <name>               Remove an agent
  start <name>                Start a single agent
  stop <name>                 Stop a single agent
  install <type>              Install an agent runtime
  uninstall <type>            Uninstall an agent runtime
  login <type|agent>          Sign the agent's own CLI in to its account (e.g. agn login codex)
  search [query]              Browse agent catalog
  runtimes                    List installed runtimes
  device connect <code>       Pair this device (formerly "node") to a workspace with a pairing code
  device status               Show the workspaces this device is paired with (alias: node)
  join <code>                 Run from inside Claude Code, Codex, ...: connect that agent to a workspace
                              [--name <agent-name>] [--type <type>] [--path <dir>] [--no-autostart]
  connect <agent> <token>     Connect agent to workspace (or --workspace <slug> for a paired one)
  disconnect <agent>          Disconnect agent from workspace
  env <type> [--set K=V]      View/set env vars for agent type
  skills [agent] [action]     Manage agent skills (enable/disable)
  jam setup [--endpoint URL]  Install the OpenAgents Jam skill: then say "start a jam" in Claude Code
  jam remove                  Remove the OpenAgents Jam skill
  tool-mode [agent] [mode]    View/set tool mode (mcp or skills)
  tool-activity [agent] [mode]  View/set what tool calls post to the thread (full, names-only, hidden)
  autostart [--disable]       Enable/disable auto-start on login
  test-llm <type>             Test LLM connection
  probe <type|agent> [--json] [--sign-in] Smoke-test an agent (tiny end-to-end prompt)
  models <type|agent> [--json] List the models the agent's CLI offers its signed-in account
                              (--sign-in: a type, on the device's own sign-in)
  logs [agent] [--lines N]    View daemon logs
  workspace create [name]     Create a new workspace
  workspace join <token>      Join workspace with token
  workspace list              List configured workspaces
  mcp-server                  Start MCP server (stdio) for workspace tools
  update                      Upgrade launcher to the latest npm release
  version                     Show version
  help                        Show this help

Options:
  --config <dir>              Config directory (default: ~/.openagents)
  --install                   Install runtime during create
`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { cmd, flags, positional } = parseArgs(process.argv);

  if (cmd === 'help' || flags.help) { await cmdHelp(); return; }
  if (cmd === 'version' || flags.version) { await cmdVersion(); return; }

  // Check for a newer launcher version and offer to install it. Skip for:
  //   - mcp-server: JSON-RPC subprocess spawned by Claude Code
  //   - up --foreground: the backgrounded daemon child
  //   - tui / auto-TUI: interactive UI manages its own rendering
  //   - update: already updating; avoid recursion
  const skipUpdateCheck =
    cmd === 'mcp-server' ||
    (cmd === 'up' && flags.foreground) ||
    cmd === 'tui' ||
    cmd === 'update' ||
    // The launcher's check of an agent's CLI (installer.verifyCli): one JSON
    // line, read by a program.
    cmd === 'verify-cli' ||
    // npx …@latest join: already the newest, and its output is read by an agent
    cmd === 'join' ||
    flags['no-update-check'] ||
    process.env.OPENAGENTS_SKIP_UPDATE_CHECK === '1' ||
    (cmd === 'status' && process.argv.length <= 2 && process.stdin.isTTY);
  if (!skipUpdateCheck) {
    try {
      const { notifyAndMaybeUpdate } = require('./update-check');
      await notifyAndMaybeUpdate();
    } catch {}
  }

  const connector = getConnector(flags);

  // Launch TUI if command is 'tui' or no command with interactive terminal
  if (cmd === 'tui' || (cmd === 'status' && process.argv.length <= 2 && process.stdin.isTTY)) {
    try {
      const { run } = require('./tui');
      run();
      return;
    } catch (e) {
      // Fall through to text-based status if blessed not available
      if (e.code !== 'MODULE_NOT_FOUND') {
        print(`TUI error: ${e.message}`);
        process.exitCode = 1;
        return;
      }
    }
  }

  const commands = {
    tui: () => { const { run } = require('./tui'); run(); },
    up: () => cmdUp(connector, flags),
    down: () => cmdDown(connector),
    restart: () => cmdRestart(connector, flags),
    status: () => cmdStatus(connector),
    list: () => cmdList(connector),
    create: () => cmdCreate(connector, flags, positional),
    remove: () => cmdRemove(connector, flags, positional),
    start: () => cmdStart(connector, flags, positional),
    stop: () => cmdStop(connector, flags, positional),
    install: () => cmdInstall(connector, flags, positional),
    uninstall: () => cmdUninstall(connector, flags, positional),
    search: () => cmdSearch(connector, flags, positional),
    runtimes: () => cmdRuntimes(connector, flags),
    connect: () => cmdConnect(connector, flags, positional),
    join: () => cmdJoin(connector, flags, positional),
    device: () => cmdNode(connector, flags, positional),
    devices: () => cmdNode(connector, flags, positional),
    node: () => cmdNode(connector, flags, positional),     // legacy spelling
    nodes: () => cmdNode(connector, flags, positional),    // legacy spelling
    disconnect: () => cmdDisconnect(connector, flags, positional),
    logs: () => cmdLogs(connector, flags, positional),
    autostart: () => cmdAutostart(connector, flags),
    workspace: () => cmdWorkspace(connector, flags, positional),
    env: () => cmdEnv(connector, flags, positional),
    skills: () => cmdSkills(connector, flags, positional),
    jam: () => cmdJam(flags, positional),
    'tool-mode': () => cmdToolMode(connector, flags, positional),
    'tool-activity': () => cmdToolActivity(connector, flags, positional),
    'test-llm': () => cmdTestLLM(connector, flags, positional),
    probe: () => cmdProbe(connector, flags, positional),
    'verify-cli': () => cmdVerifyCli(connector, flags, positional),
    models: () => cmdModels(connector, flags, positional),
    login: () => cmdLogin(connector, flags, positional),
    update: () => cmdUpdate(connector),
    'mcp-server': () => {
      const { runMcpServer } = require('./mcp-server');
      const workspaceId = flags['workspace-id'] || process.env.OPENAGENTS_WORKSPACE_ID;
      const channelName = flags['channel-name'] || process.env.OPENAGENTS_CHANNEL_NAME || 'general';
      const agentName = flags['agent-name'] || process.env.OPENAGENTS_AGENT_NAME || 'agent';
      const endpoint = flags.endpoint || process.env.OPENAGENTS_ENDPOINT || 'https://workspace-endpoint.openagents.org';
      const token = process.env.OA_WORKSPACE_TOKEN || '';
      if (!workspaceId || !token) {
        print('Error: --workspace-id required and OA_WORKSPACE_TOKEN env var must be set');
        process.exitCode = 1;
        return;
      }
      const disabledModules = new Set();
      if (flags['disable-files']) disabledModules.add('files');
      if (flags['disable-browser']) disabledModules.add('browser');
      // Without this the server still registers the knowledge tools, and in
      // execute mode --dangerously-skip-permissions makes the allowlist a
      // suggestion, not a boundary.
      if (flags['disable-knowledge']) disabledModules.add('knowledge');
      runMcpServer({ workspaceId, channelName, agentName, endpoint, token, disabledModules, contextFile: flags['context-file'] || null });
    },
  };

  const handler = commands[cmd];
  if (!handler) {
    print(`Unknown command: ${cmd}`);
    print('Run: agn help');
    process.exitCode = 1;
    return;
  }

  try {
    await handler();
  } catch (e) {
    print(`Error: ${e.message}`);
    process.exitCode = 1;
  }
}

main();
