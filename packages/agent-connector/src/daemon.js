'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, execFileSync } = require('child_process');
// spawn() here is the WSL bridge from ./wsl: same signature as
// child_process.spawn, and a straight pass-through unless the resolved CLI
// lives on the other side of the Windows/WSL boundary.
const { spawn } = require('./wsl');
const os = require('os');
const { WorkspaceClient } = require('./workspace-client');
const { listEndpointModels } = require('./model-list');
const { supportsCliModels, cliModelsWithKey } = require('./cli-models');
const { agnLoginCommand, loginCommandOf } = require('./agent-login');
const {
  AUTH_MODE_KEY, CLI_LOGIN, MODEL_MODE_KEY, MODEL_DEFAULT, credentialKeys, isCliLogin, modelKeys, stripForCliLogin, typeEnvFor,
} = require('./env');
const { configuredModel } = require('./agent-model');
const { windowsCrash } = require('./windows-crash');
const { getEnhancedEnv, refreshLoginShellDirs, whichBinary, IS_WINDOWS, defaultAgentWorkdir, resolveAgentWorkdir } = require('./paths');
const { hostFreeEnv } = require('./host-agent');
const { LogWriter } = require('./log-writer');
const { redactDiagnostic } = require('./adapters/health-status');
const { installCommandFor } = require('./probe');
const { deviceCredentialKey, decryptCredentials } = require('./credential-envelope');
const { BrowserLogin, BROWSER_LOGIN_TYPES, loginMethods } = require('./browser-login');
const {
  PROVABLE_SIGN_INS, SIGN_IN_PROOF_TIMEOUT_MS, signInFingerprint, signInVerdict, proofIsCurrent, withSignInProof, needsSignInProof,
} = require('./sign-in-proof');

/** Types whose endpoint is one device-wide config file of their own. None
 *  left: OpenClaw gives each keyed agent a private store (adapters/openclaw.js)
 *  and Hermes a provider of its own in its config.yaml (adapters/hermes.js). */
const SHARED_NATIVE_CONFIG = new Set();

// A signed-in agent's model list is asked for again after this long. What a
// CLI is offered changes when the CLI is upgraded (a vendor holds new models
// back from old versions), so the upgrade should show within the hour.
const CLI_MODELS_MAX_AGE_MS = 3600 * 1000;
// A sign-in whose CLI has never answered is asked again sooner: the first ask
// may have failed for a passing reason (a slow start, an update mid-way). A
// little under the 10-minute sweep, so the next pass retries it.
const CLI_MODELS_RETRY_MS = 9 * 60 * 1000;
// Runtime detection runs as this many CLI children side by side, each checking
// its share of the catalog, and a child still running after the limit is
// stopped. A few rather than one per type: each child loads the whole core.
const RUNTIME_DETECT_GROUPS = 4;
const RUNTIME_DETECT_TIMEOUT_MS = 90 * 1000;
// Probe results that mean the setup was never finished (no key, no sign-in,
// not installed). Time alone does not change them, and re-running them every
// hour re-reported the same failure all day; they are swept daily, and again
// as soon as detection sees the type installed or signed in.
const SETUP_INCOMPLETE = new Set(['not_ready', 'not_logged_in', 'missing_api_key', 'not_installed', 'install_failed', 'install_incomplete']);
const SETUP_INCOMPLETE_MAX_AGE_MS = 24 * 3600 * 1000;
// Probe results only the user can fix: sign in again, replace the key, pick
// another model or endpoint. Waiting does not change them either, and testing
// them hourly re-reported one expired Claude sign-in or rejected key every hour
// for as long as the agent sat unused (daily errors dashboard, 2026-12-01).
// Swept daily like an unfinished setup; a reply the agent then gets through in
// chat tests it again at once (see _noteAgentReplied).
const NEEDS_USER_ACTION = new Set([
  'session_expired', 'invalid_api_key', 'account_ineligible', 'bad_model',
  'region_blocked', 'endpoint_incompatible', 'version_incompatible',
]);
// Any other failure (no network, a timeout, a provider outage or a plan limit)
// can clear by itself, so it is tested again sooner, but the wait doubles with
// each time it fails the same way: 1h, 2h, 4h … up to a day. The steps are
// approximate: the sweep runs hourly, and a result just short of its limit
// waits for the next sweep.
const PROBE_BACKOFF_MAX_MS = 24 * 3600 * 1000;
// An agent whose last test passed is tested again once a day. Every test is a
// real model call (a Codex "hi" is about 20,000 tokens of the user's plan), and
// hourly tests of a working agent spent some two million tokens a week on one
// device. A key or sign-in that breaks in between shows in the next chat run.
const PROBE_PASSED_MAX_AGE_MS = 24 * 3600 * 1000;
// A reply in chat re-tests a failing agent no sooner than this after its last
// test, and once per failure: see _noteAgentReplied.
const REPLY_REPROBE_MIN_AGE_MS = 10 * 60 * 1000;

/** Whether a stored probe result is a failure (not a pass, nor unconfirmed). */
function probeFailed(p) {
  return !!p && p.ok === false && p.code !== 'static_only';
}

/**
 * Carry a failure's start over to the next result that fails the same way:
 * `since` is when this failure began and `failures` how many tests in a row
 * have found it. Anything reading the roster counts one broken agent once
 * instead of once per test, and the sweep's backoff reads `failures`.
 */
function withFailureStreak(result, prev) {
  const { since, failures, replyRetested, ...rest } = result; // eslint-disable-line no-unused-vars
  if (!probeFailed(result)) return rest;
  const at = result.at || new Date().toISOString();
  if (probeFailed(prev) && prev.code === result.code) {
    return {
      ...rest,
      since: prev.since || prev.at || at,
      failures: (Number(prev.failures) || 1) + 1,
      // A reply already re-tested this failure and the test still found it.
      ...(prev.replyRetested ? { replyRetested: true } : {}),
    };
  }
  return { ...rest, since: at, failures: 1 };
}

/**
 * How old the last result may grow before the sweep tests the agent again.
 */
function probeMaxAge(last, maxAgeMs) {
  if (!last) return maxAgeMs;
  if (SETUP_INCOMPLETE.has(last.code) || NEEDS_USER_ACTION.has(last.code)) {
    return Math.max(maxAgeMs, SETUP_INCOMPLETE_MAX_AGE_MS);
  }
  if (last.ok === true) return Math.max(maxAgeMs, PROBE_PASSED_MAX_AGE_MS);
  if (!probeFailed(last)) return maxAgeMs;
  const failures = Math.max(1, Math.min(Number(last.failures) || 1, 16));
  return Math.max(maxAgeMs, Math.min(PROBE_BACKOFF_MAX_MS, maxAgeMs * 2 ** (failures - 1)));
}
// Probe results a runtime reinstall fixes: tested again as soon as one succeeds.
const REPROBE_AFTER_REPAIR = new Set(['version_incompatible', 'install_incomplete']);
// What a connection test on a CLI that was out of date can have said; a key or
// a sign-in it lacks is not fixed by updating it.
const REPROBE_AFTER_UPDATE = new Set([...REPROBE_AFTER_REPAIR,
  'not_installed', 'service_unavailable', 'cli_error', 'empty_response', 'timeout']);
// How long an agent's start waits for an update of its CLI under way, and how
// long after a failed update the next agent start tries again.
const RUNTIME_UPDATE_START_WAIT_MS = 10 * 60 * 1000;
const RUNTIME_UPDATE_RETRY_MS = 60 * 60 * 1000;

/**
 * Mask an API key for display (same shape the workspace backend uses for
 * cloud agents): enough to recognize which key it is, never enough to use it.
 * The partial reveal needs a real remainder to hide: first4+last4 of a
 * 9-to-12-char key would expose most of it, so anything that short is
 * fully masked.
 */
function maskApiKey(key) {
  if (!key || key.length <= 12) return '****';
  return key.slice(0, 4) + '...' + key.slice(-4);
}

/**
 * Top-level filesystem locations the workspace folder picker can jump to.
 * Windows has one root per mounted drive; POSIX systems have a single root.
 * Keeping this as a small pure helper makes the Windows behaviour testable on
 * every CI platform.
 */
function filesystemRoots(platform = os.platform(), exists = fs.existsSync) {
  if (platform !== 'win32') return ['/'];

  const roots = [];
  for (let code = 'A'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      if (exists(root)) roots.push(root);
    } catch {
      // A disconnected or unreadable mapped drive should not break heartbeat.
    }
  }
  return roots;
}

/**
 * Hostname of a configured base URL, or null when there is none. The roster
 * carries only this: a relay URL can hold a credential in its userinfo or
 * path. A value written without a scheme (`localhost:4000`) still names a host.
 */
function endpointHost(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  for (const candidate of [raw, `http://${raw}`]) {
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (host) return host;
    } catch {}
  }
  return null;
}

/**
 * Agent process lifecycle manager.
 *
 * Spawns agent subprocesses, monitors them with auto-restart + backoff,
 * writes status to disk, processes commands from daemon.cmd, and handles
 * graceful shutdown.
 *
 * Compatible with the Python SDK's daemon — reads the same config files,
 * writes the same status format, and supports the same command protocol.
 */
/**
 * Whether a node command carries a key for the agent. A blank key is no key:
 * saving one would leave the agent not-ready, and clearing the sign-in
 * marker on its account would flip a signed-in agent to key mode with
 * nothing to run on. `useDeviceCredentials` means the device already holds
 * the key — nothing to write.
 */
function _sentKey(args) {
  const key = args && args.apiKey;
  const present = typeof key === 'string' ? key.trim().length > 0 : !!key;
  return present && !args.useDeviceCredentials;
}

/**
 * The reason `agn create --install` gave for a failed runtime install, or null.
 * The create itself still succeeds (exit 0) — the agent exists either way.
 */
function installFailureOf(stdout) {
  const m = /Warning: install failed: ([\s\S]*)$/.exec(String(stdout || ''));
  return m ? m[1].trim() || 'unknown error' : null;
}

/**
 * One line that says why a crashed `agn probe` child died. Node's stack dump
 * starts with "node:internal/modules/cjs/loader:1433 / throw err; / ^", which
 * is all a 400-char head of it ever showed; the line that names the problem
 * ("Error: Cannot find module '…'") comes after.
 */
function probeCrashSummary(stderr, { code = null, signal = null } = {}) {
  // Node's own notices never say why it died: "[DEP0190] DeprecationWarning:
  // Passing args to a child process with shell option true …" stood in for the
  // exit code (daily errors dashboard, 2026-12-24).
  const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !/^\(node:\d+\) (?:\[\w+\] )?\w*Warning:|^\(Use `node --trace-/.test(l));
  const telling = lines.find((l) => /^\w*Error\b|Cannot find module/.test(l));
  const said = telling || lines.join('\n');
  // A child that was killed (or died without a word) used to read as just
  // "probe failed".
  const ended = signal
    ? `The test process was stopped (${signal}) before it reported a result`
    : (said ? '' : code == null
      ? 'The test process ended before it reported a result'
      : `The test process exited with code ${code}${crashNote(code)} before it reported a result`);
  return [ended, said].filter(Boolean).join(': ');
}

function crashNote(code) {
  const crash = windowsCrash(code);
  return crash ? ` (${crash.hex}: ${crash.what})` : '';
}

/**
 * The JSON verdict `agn probe --json` printed, or null. It is the last line
 * of stdout: anything a dependency printed first (a deprecation notice) left
 * the whole of stdout unparseable, and a real verdict was reported as a crash.
 */
function parseProbeOutput(stdout) {
  const text = String(stdout || '').trim();
  try { return JSON.parse(text); } catch {}
  const last = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  if (!last || last[0] !== '{') return null;
  try { return JSON.parse(last); } catch { return null; }
}

/**
 * Whether a node heartbeat failure is the workspace saying the node is gone:
 * a 404 carrying the backend's own message (routers/nodes.py), not any 404.
 */
const NODE_GONE_MESSAGES = new Set(['Node not found', 'Workspace not found']);
function _nodeGone(err) {
  return !!err && err.status === 404 && NODE_GONE_MESSAGES.has(err.message);
}

class Daemon {
  constructor(config, envManager, registry) {
    this.config = config;
    this.envManager = envManager;
    this.registry = registry;

    // State
    this._processes = {};     // agentName → { proc, state, restarts, startedAt, lastError }
    this._adapters = {};      // agentName → adapter instance
    this._stoppedAgents = new Set();
    this._shuttingDown = false;
    this._statusInterval = null;
    this._cmdInterval = null;
    this._nodeHeartbeatInterval = null;  // device-level heartbeat (connect-a-node)
    this._displayNameInterval = null;    // pulls workspace-side renames back
    this._nodeClients = new Map();       // node_id -> WorkspaceClient, one per private connection
    this._runningCommands = new Set();   // node-command ids currently executing
    this._runtimes = [];                 // detected agent runtimes for the node view
    this._signInProofs = new Map();      // type -> { fingerprint, verdict, at }: does the CLI's sign-in really work (sign-in-proof.js)
    this._signInChecks = new Map();      // type -> in-flight proof
    this._runtimesInterval = null;
    this._probes = this._loadProbes();   // type → last smoke-test result (persisted)
    this._probeInterval = null;
    this._probeStartupTimer = null;
    this._probeInFlight = new Set();     // types being probed right now
    this._cliModels = {};                // sign-in key → { models, askedAt } from the agents' own CLI
    this._cliModelsInFlight = new Set(); // sign-in keys whose CLI is being asked right now
    this._cliModelsStartupTimer = null;
    this._cliModelsInterval = null;
    // _reload and restartAgent run one at a time, in arrival order (see
    // _exclusive). Each launch they make is recorded with a sequence number
    // and the full config it ran on, so a restart can tell it was already
    // served by a reload queued before it.
    this._lifecycleTail = Promise.resolve();
    this._lifecycleSeq = 0;
    this._launchedAs = {};
    this._runtimeRepairs = new Map(); // agent type → in-flight reinstall of its supported version
    this._runtimeUpgrades = new Map(); // agent type → in-flight background update of a runtime that still runs
    this._runtimeUpgradeFailedAt = new Map(); // agent type → when its last background update failed
  }

  // ── Agent smoke tests (probes) ─────────────────────────────────────────
  // A probe runs one tiny end-to-end prompt through an AGENT (see probe.js)
  // — the check that catches "connected but never answers". Results are
  // keyed by agent name (a probe belongs to a configured agent, never to a
  // bare agent type), persisted so a daemon restart doesn't re-spend LLM
  // calls, and reported per agent on the node heartbeat's roster.

  _probesFile() {
    return path.join(os.homedir(), '.openagents', 'probes.json');
  }

  _loadProbes() {
    try {
      const data = JSON.parse(fs.readFileSync(this._probesFile(), 'utf-8'));
      // v2 shape: { agents: { <name>: result } }. The v1 file was keyed by
      // type — discard it rather than misattribute results to agents.
      if (data && typeof data.agents === 'object') return data.agents;
      return {};
    } catch { return {}; }
  }

  _saveProbes() {
    try {
      fs.mkdirSync(path.dirname(this._probesFile()), { recursive: true });
      fs.writeFileSync(this._probesFile(), JSON.stringify({ agents: this._probes }, null, 2), 'utf-8');
    } catch {}
  }

  /**
   * Probe one configured agent via a child `agn probe <type> --json` (same
   * off-event-loop pattern as _refreshRuntimes; a probe can block for its
   * full timeout). The check exercises the agent's type runtime with the
   * same env the agent runs with; the result is stored under the agent name.
   */
  async _probeAgent(name) {
    if (this._probeInFlight.has(name)) return this._probes[name] || null;
    let agent = this.config.getAgent(name);
    if (!agent) return null;
    // The test runs the agent's CLI: not while npm replaces it (a running
    // opencode.exe fails the update on Windows), and not to report a CLI
    // missing that is only being swapped. It runs on the new one after.
    const updating = this._runtimeUpgrades.get(agent.type || 'openclaw');
    if (updating) {
      await this._waitForRuntimeUpdate(updating.job);
      agent = this.config.getAgent(name);
      if (!agent || this._probeInFlight.has(name)) return this._probes[name] || null;
    }
    const type = agent.type || 'openclaw';
    this._probeInFlight.add(name);
    try {
      // By agent name, not type: the probe runs on this agent's own env, so a
      // signed-in agent is tested on its sign-in, not the type's saved key.
      let parsed = null;
      let r;
      for (let attempt = 0; attempt < 2; attempt++) {
        r = await this._runAgn(['probe', name, '--json']);
        parsed = parseProbeOutput(r.stdout);
        // The child found no agent of that name while this daemon has one: it
        // read daemon.yaml mid-save (Windows). Ask once more instead of
        // keeping "No agent named '<name>' on this device" for an hour.
        const unseen = parsed && parsed.code === 'unknown_type' && this.config.getAgent(name);
        if (!unseen || attempt > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!parsed || typeof parsed !== 'object') {
        // The probe process itself died before it could answer — a fault on
        // this device's OpenAgents install, not in the agent.
        parsed = {
          type, ok: false, method: 'none', code: 'probe_error',
          message: redactDiagnostic(probeCrashSummary(r.stderr, r), 400),
          guidance: [
            r.signal
              ? 'The test was stopped before it finished, usually because OpenAgents was restarting or quitting. Test again.'
              : windowsCrash(r.code)
                ? `The agent itself was not tested. ${windowsCrash(r.code).fix}`
                : 'The OpenAgents test could not start on this device. Restart OpenAgents and test again; if it keeps failing, reinstall OpenAgents.',
          ],
          at: new Date().toISOString(),
        };
      }
      // Still not installed after a failed install: keep the reason the
      // install gave, which says far more than "Not installed".
      const prev = this._probes[name];
      if (parsed.code === 'not_installed' && prev && prev.code === 'install_failed') {
        parsed = { ...prev, at: parsed.at || new Date().toISOString() };
      }
      parsed = withFailureStreak(parsed, prev);
      parsed.agent = name;
      this._probes[name] = parsed;
      this._saveProbes();
      return parsed;
    } finally {
      this._probeInFlight.delete(name);
    }
  }

  /**
   * A sign-in done in a terminal, or an install, changes no agent config, so
   * nothing re-probes on its own and the daily sweep is far off. Re-probe the
   * unfinished agents of a type as soon as detection sees it become installed
   * or signed in.
   */
  _probeNewlyReady(previous) {
    const became = new Set((this._runtimes || []).filter((rt) => {
      const before = previous.get(rt.type);
      return before && ((rt.installed && !before.installed) || (rt.ready && !before.ready));
    }).map((rt) => rt.type));
    if (!became.size) return;
    const due = this.config.getAgents().filter((a) => became.has(a.type)
      && this._probes[a.name] && SETUP_INCOMPLETE.has(this._probes[a.name].code));
    if (!due.length) return;
    (async () => {
      for (const a of due) {
        try { await this._probeAgent(a.name); } catch {}
      }
      this._nodeHeartbeat();
    })();
  }

  /**
   * The connection test of an agent whose runtime was the wrong version ran
   * before the repair (or at creation, while it was under way) and said
   * "<version> is not supported"; nothing tested it again until the hourly
   * sweep, so the device card kept that error for an agent that now worked.
   */
  _reprobeAfterRepair(agentType, failed = (p) => REPROBE_AFTER_REPAIR.has(p.code)) {
    const due = this.config.getAgents().filter((a) => (a.type || 'openclaw') === agentType
      && this._probes[a.name] && failed(this._probes[a.name]));
    if (!due.length) return;
    (async () => {
      for (const a of due) {
        try { await this._probeAgent(a.name); } catch {}
      }
      this._nodeHeartbeat();
    })();
  }

  /** Report a runtime install that failed while creating `name`, as its probe result. */
  _recordInstallFailure(name, type, error) {
    let install = null;
    try {
      const entry = this.registry && this.registry.getEntry(type);
      install = entry ? installCommandFor(entry) : null;
    } catch {}
    this._probes[name] = withFailureStreak({
      type, agent: name, ok: false, method: 'install', code: 'install_failed',
      message: redactDiagnostic(error, 400),
      guidance: [
        'Installing the agent on this device failed. Install it from the launcher\'s Install page to see the full log.',
        ...(install ? [`Or install manually: ${install}`] : []),
      ],
      at: new Date().toISOString(),
    }, this._probes[name]);
    this._saveProbes();
  }

  /**
   * Periodic sweep: probe each configured agent whose last result is missing
   * or stale. Sequential on purpose — probes cost a (tiny) model call each;
   * there is no hurry.
   */
  async _probeConfiguredAgents(maxAgeMs) {
    for (const a of this.config.getAgents()) {
      const last = this._probes[a.name];
      const age = last && last.at ? Date.now() - Date.parse(last.at) : Infinity;
      if (age < probeMaxAge(last, maxAgeMs)) continue;
      try { await this._probeAgent(a.name); } catch {}
    }
    this._nodeHeartbeat();
  }

  /**
   * An agent just delivered a finished reply in chat, so whatever its last
   * test found no longer holds. A failing result is tested again now rather
   * than at the next daily or backed-off sweep, so the device card and the
   * chat banner clear once the user has fixed the sign-in or the key.
   */
  _noteAgentReplied(name) {
    const last = this._probes[name];
    if (!probeFailed(last) || this._probeInFlight.has(name)) return;
    // Once per failure: when a test that a reply set off still fails the same
    // way, the test disagrees with chat (a different model or route), and
    // re-testing after every reply would re-report it every few minutes. The
    // sweep's schedule takes over until the failure changes.
    if (last.replyRetested) return;
    const age = last.at ? Date.now() - Date.parse(last.at) : Infinity;
    if (age < REPLY_REPROBE_MIN_AGE_MS) return;
    (async () => {
      try { await this._probeAgent(name); } catch {}
      const now = this._probes[name];
      if (probeFailed(now) && now.code === last.code) {
        now.replyRetested = true;
        this._saveProbes();
      }
      this._nodeHeartbeat();
    })();
  }

  // ── Models a signed-in agent's account is offered ──────────────────────
  // An agent on a subscription sign-in has no endpoint whose models can be
  // listed, so its own CLI is asked (see cli-models.js). The answer rides the
  // heartbeat's roster as agents[].cliModels, which puts it in front of the
  // workspace's model picker without a command round trip. Kept in memory
  // only: asking again after a restart costs a CLI start, not a model call.

  /**
   * Whether this agent runs on its CLI's own sign-in: a type whose CLI can
   * say what the account is offered, calling that CLI's default endpoint,
   * with no key the CLI would be handed instead.
   */
  _onCliSignIn(a) {
    if (!supportsCliModels(a.type)) return false;
    // A Qoder token IS the account: the CLI lists the same models either way.
    if (cliModelsWithKey(a.type)) return true;
    const endpoint = this._agentEndpoint(a);
    return !endpoint.baseUrl && !endpoint.apiKey;
  }

  /**
   * One key per sign-in. Agents of a type run one CLI on one account unless
   * their own env says otherwise (a token or a config dir of their own), so
   * those with the same env share an answer: a device with nine Claude agents
   * starts the CLI once, not nine times. The model each runs is left out, it
   * does not change what the account is offered, and so is the sign-in
   * marker: an agent is only asked while it runs on the sign-in, marked or
   * not, and then its CLI gets the same env either way. Hashed, since that
   * env can hold a token.
   */
  _cliModelsKey(a) {
    const skip = modelKeys(a.type, this.registry);
    skip.add(AUTH_MODE_KEY);
    const own = Object.entries(a.env || {})
      .filter(([k]) => !skip.has(k))
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
    const identity = [a.type, own];
    if (a.type === 'hermes' && a.name) {
      const profile = require('./adapters/hermes').prototype._resolveProfile(null, a.name);
      if (profile !== 'default') identity.push(profile);
    }
    return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  }

  /**
   * The agent the workspace's add form creates for `type` when "sign in on
   * the device" is picked: none of its own env but the sign-in marker. It
   * does not exist yet, so the form has no roster entry to read a list from;
   * its list rides the runtime entry for the type instead (see
   * _heartbeatRuntimes). Every agent on the device's sign-in shares its key.
   */
  _signInAgent(type) {
    return { name: null, type, env: { [AUTH_MODE_KEY]: CLI_LOGIN } };
  }

  /** Whether this device is paired to any workspace, whose add form could ask. */
  _isPaired() {
    try {
      return require('./node-config').listPairings().some((p) => p && p.node_id && p.token);
    } catch {
      return false;
    }
  }

  /**
   * Types whose CLI is installed here and can list what its sign-in is
   * offered. Only on a paired device: nothing else reads these lists.
   */
  _signInTypes() {
    const installed = (this._runtimes || [])
      .filter((rt) => rt && rt.installed && supportsCliModels(rt.type))
      .map((rt) => rt.type);
    return installed.length && this._isPaired() ? installed : [];
  }

  /** Whether the list kept under `key` is missing or has aged out. */
  _cliModelsStale(key) {
    const last = this._cliModels[key];
    if (!last) return true;
    const maxAge = last.models ? CLI_MODELS_MAX_AGE_MS : CLI_MODELS_RETRY_MS;
    return Date.now() - last.askedAt >= maxAge;
  }

  /**
   * Ask an agent's CLI for its models via a child `agn models <name> --json`
   * (off the event loop, and on that agent's own env, like a probe), or for
   * a type's device sign-in (`_signInAgent`) via `agn models <type> --json
   * --sign-in`. Resolves true when the list it keeps for that sign-in changed.
   */
  async _listCliModels(a) {
    const key = this._cliModelsKey(a);
    if (this._cliModelsInFlight.has(key)) return false;
    this._cliModelsInFlight.add(key);
    try {
      const args = a.name ? ['models', a.name, '--json'] : ['models', a.type, '--json', '--sign-in'];
      const r = await this._runAgn(args);
      let parsed = null;
      try { parsed = JSON.parse(r.stdout.trim()); } catch {}
      const models = parsed && parsed.ok && Array.isArray(parsed.models) ? parsed.models : [];
      const last = this._cliModels[key];
      // A CLI that would not answer keeps the list it last gave: that is
      // still the best answer there is.
      const kept = models.length ? models : ((last && last.models) || null);
      this._cliModels[key] = { models: kept, askedAt: Date.now() };
      return JSON.stringify(kept) !== JSON.stringify((last && last.models) || null);
    } finally {
      this._cliModelsInFlight.delete(key);
    }
  }

  /** Ask in the background for an agent that was just created or reconfigured. */
  _askCliModels(name) {
    let agent = null;
    try { agent = this.config.getAgent(name); } catch {}
    if (!agent || !this._onCliSignIn(agent)) return;
    // A changed list goes out on a heartbeat now, not on the next tick.
    this._listCliModels(agent)
      .then((changed) => (changed ? this._nodeHeartbeat() : undefined))
      .catch(() => {});
  }

  /**
   * Periodic sweep: ask for every sign-in whose list is missing or has aged
   * out, and forget the ones no agent is on any more. Besides the agents',
   * that is each installed type's device sign-in, which the add form shows
   * before an agent exists. Sequential, like the probe sweep: there is no
   * hurry.
   */
  async _refreshCliModels() {
    const signIns = new Set();
    const ask = async (a) => {
      const key = this._cliModelsKey(a);
      if (signIns.has(key)) return;
      signIns.add(key);
      if (!this._cliModelsStale(key)) return;
      try { await this._listCliModels(a); } catch {}
    };
    for (const a of this.config.getAgents()) {
      if (!a.network || !this._onCliSignIn(a)) continue;
      await ask(a);
    }
    for (const type of this._signInTypes()) await ask(this._signInAgent(type));
    for (const key of Object.keys(this._cliModels)) {
      if (!signIns.has(key)) delete this._cliModels[key];
    }
  }

  /**
   * Re-ask a type's device sign-in once its CLI was installed, upgraded,
   * signed in or out: what it is offered changes with each (Claude Code
   * lists four aliases signed out and eleven models on a Max account; an
   * older Codex is not offered the newest ones), and the add form should not show
   * the old answer for the next hour. The list on hand stays until the new
   * one is in.
   */
  _cliModelsAfterDetection(previous) {
    const sig = (rt) => (rt ? JSON.stringify([
      !!rt.installed, rt.version || null, !!rt.ready, rt.authStatus || null, (rt.auth && rt.auth.mode) || null,
    ]) : null);
    let changed = false;
    for (const rt of this._runtimes || []) {
      if (!rt || !supportsCliModels(rt.type) || sig(rt) === sig(previous.get(rt.type))) continue;
      const kept = this._cliModels[this._cliModelsKey(this._signInAgent(rt.type))];
      if (kept) kept.askedAt = 0;
      changed = true;
    }
    if (changed) this._refreshCliModels().catch(() => {});
  }

  /**
   * The runtime list as the heartbeat sends it: each type whose CLI can list
   * its sign-in's models carries that list, for the add form's model picker.
   * Null until the CLI has answered, and from devices too old to ask, where
   * the form keeps the catalog's list.
   *
   * A type with a sign-in of its own also carries `loginCommand`, the command
   * to run on this device (`agn login codex`). Its presence is how the
   * workspace knows this device has `agn login`; for an older device it shows
   * the CLI's own login command instead.
   */
  /** Install a missing CLI before its native browser sign-in, without creating an agent. */
  async _prepareBrowserLogin(type) {
    if (!BROWSER_LOGIN_TYPES.includes(type) || !loginMethods(type, process.platform).length
      || !['linux', 'darwin', 'win32'].includes(process.platform)) {
      throw new Error('Browser sign-in is not supported for this agent or device.');
    }
    const { Installer } = require('./installer');
    const installer = new Installer(this.registry, this.config.configDir);
    const existing = installer.which(type);
    if (existing) return existing;
    this._loginInstalls ??= new Map();
    if (!this._loginInstalls.has(type)) {
      const installing = (async () => {
        const result = await this._runAgn(['install', type], { timeoutMs: 300_000 });
        const binary = result.code === 0 && installer.which(type);
        if (!binary) throw new Error('Could not install the agent for browser sign-in. Please retry.');
        this._refreshRuntimes().then(() => this._nodeHeartbeat()).catch(() => {});
        return binary;
      })();
      this._loginInstalls.set(type, installing);
    }
    try { return await this._loginInstalls.get(type); }
    finally { this._loginInstalls.delete(type); }
  }

  _heartbeatRuntimes() {
    return (this._runtimes || []).map((detected) => {
      if (!detected) return detected;
      // A credentials file is not a working sign-in: say what the check found.
      const rt = PROVABLE_SIGN_INS.includes(detected.type)
        ? withSignInProof(detected, this._signInProofs.get(detected.type), signInFingerprint(detected.type), this._signInChecks.has(detected.type))
        : detected;
      // Whatever `agn login` can sign in, which is wider than _hasCliSignIn:
      // OpenCode signs in without the registry marking it a sign-in agent.
      const out = this._agnLoginFor(rt.type) ? { ...rt, loginCommand: agnLoginCommand(rt.type) } : rt;
      // Linux and macOS run the login in a pseudo-terminal (`script`); Windows
      // runs the logins that work over plain pipes (see browser-login.js).
      const methods = BROWSER_LOGIN_TYPES.includes(rt.type) ? loginMethods(rt.type, process.platform) : [];
      if (methods.length && ['linux', 'darwin', 'win32'].includes(process.platform)) {
        if (process.platform !== 'win32') this._browserLoginSupported ??= !!whichBinary('script');
        if (process.platform === 'win32' || this._browserLoginSupported) {
          out.browserLogin = true;
          // A type with a choice of accounts (OpenCode: ChatGPT or Copilot) names them.
          if (methods.length > 1) out.browserLoginMethods = methods;
        }
      }
      if (!out.installed || !supportsCliModels(rt.type)) return out;
      const listed = this._cliModels[this._cliModelsKey(this._signInAgent(rt.type))];
      return { ...out, cliModels: (listed && listed.models) || null };
    });
  }

  /**
   * Heartbeat this device (node) to EVERY workspace it is paired to,
   * independent of any agent, so each workspace's "connected devices" view
   * stays live even with zero agents there.
   *
   * One device legitimately belongs to several workspaces at once — the node
   * row is per (workspace, device) — so this iterates the pairing list rather
   * than the single top-level record. Each pairing gets its own roster, scoped
   * to that workspace's agents. Best-effort: node liveness is non-critical to
   * agent operation, and one workspace being unreachable must not stop the
   * others from reporting, so the pairings are heartbeated concurrently and
   * failures are contained per pairing.
   */
  async _nodeHeartbeat() {
    const nodeCfg = require('./node-config');
    const pairings = nodeCfg.listPairings().filter((p) => p && p.node_id && p.token);
    if (!pairings.length) return;  // no node connected
    // deviceInfo, not gatherDeviceInfo: the heartbeat sends no device key, and
    // must never be the thing that writes node.json.
    const info = { ...nodeCfg.deviceInfo(), runtimes: this._heartbeatRuntimes(), fs: this._buildFs() };
    await Promise.all(pairings.map((p) => this._nodeHeartbeatOne(nodeCfg, p, info)));
  }

  /**
   * Restart any adapter whose workspace credential has rotated on disk.
   *
   * Re-pairing a device (launcher, CLI, or the workspace's own reconnect flow)
   * writes a fresh token to node.json / daemon.yaml and the server revokes the
   * old one. An adapter launched before that keeps its stale token in memory
   * and every join/poll/heartbeat 401s until someone manually restarts it —
   * the dashboard meanwhile shows the agent stuck on "Spinning up…". This
   * watch closes that gap: credentials are re-resolved from disk (pairing
   * first, saved network as fallback — same order as launch) and a changed
   * token triggers an in-process restart, which picks the new credential up.
   */
  _reconcileAdapterCredentials() {
    if (this._shuttingDown) return;
    for (const [name, info] of Object.entries(this._processes || {})) {
      if (!info || !info.networkRef || info._credRestartPending) continue;
      if (!this._adapters || !this._adapters[name]) continue;
      let fresh = null;
      try { fresh = this._resolveAgentNetwork(info.networkRef, info.connectionId); } catch { /* keep running on the current token */ }
      if (!fresh || !fresh.token || fresh.token === info.credentialToken) continue;
      // Flag on the CURRENT info object: restartAgent replaces it with a fresh
      // one on relaunch, so the flag cannot wedge the watch permanently.
      info._credRestartPending = true;
      this._log(`${name}: workspace credential for '${info.networkRef}' rotated (device re-paired) — restarting to pick up the new token`);
      this.restartAgent(name).catch((e) => {
        info._credRestartPending = false;
        this._log(`${name}: credential-rotation restart failed: ${e.message}`, 'warn');
      });
    }
  }

  /** The WorkspaceClient for one pairing, created on first use and reused. */
  _nodeClientFor(n) {
    let client = this._nodeClients.get(n.node_id);
    if (!client) {
      client = new WorkspaceClient(n.endpoint);
      this._nodeClients.set(n.node_id, client);
    }
    return client;
  }

  /** One pairing's heartbeat. Never throws — see _nodeHeartbeat. */
  async _nodeHeartbeatOne(nodeCfg, n, info) {
    let resp;
    try {
      resp = await this._nodeClientFor(n).nodeHeartbeat(n.node_id, n.token, { ...info, agents: this._buildRoster(n) });
    } catch (err) {
      // A 404 is the workspace's definitive word that this node (or that whole
      // workspace) no longer exists — an owner unpaired the device. Nothing
      // local can revive it, so forget THAT pairing: keep the device key for a
      // future re-pair, and leave every other workspace's pairing alone.
      // Without this the launcher kept showing "connected" long after a remote
      // removal, since node.json was only ever reconciled by the UI on demand.
      // Transient failures (timeouts, 5xx, auth blips) say nothing about the
      // row's existence, so those are swallowed and retried next tick. So is a
      // 404 the backend did not write: the hosting platform answers every
      // request with its own 404 ("Application not found") while the service
      // is unreachable, and taking that as the workspace's word unpaired every
      // workspace on the device at once.
      if (_nodeGone(err)) {
        try { nodeCfg.clearPairing(n.workspace_id, n.node_id); } catch {}
        this._nodeClients.delete(n.node_id);
        this._log(`node ${n.node_id} no longer recognized by workspace ${n.workspace_slug || n.workspace_id} — pairing cleared`);
      }
      return;  // nothing more to do for this pairing this tick
    }
    // The heartbeat response is our push channel: run any queued remote
    // agent-management commands the workspace enqueued for this node. Fire
    // them off without blocking the heartbeat loop (an install can take
    // minutes — awaiting here would stall liveness and stack up commands).
    const commands = (resp && resp.commands) || [];
    for (const cmd of commands) {
      const id = cmd.commandId;
      if (!id || this._runningCommands.has(id)) continue;
      this._runningCommands.add(id);
      this._runNodeCommand(n, cmd).finally(() => this._runningCommands.delete(id));
    }
  }

  /**
   * Reflect workspace-side renames back onto this device.
   *
   * The workspace is treated as authoritative for the label, which needs no
   * timestamps to be correct: a rename started on the device writes to the
   * workspace FIRST and only then to local config (see
   * AgentConnector.setAgentDisplayName), so by the time this reads, the
   * workspace already holds whatever the device just set. Anything different
   * from local therefore came from the workspace and should win.
   *
   * Never throws — a workspace that is unreachable simply leaves the labels
   * as they are until the next pass.
   */
  async _syncDisplayNames() {
    let pairings = [];
    try {
      pairings = require('./node-config').listPairings();
    } catch { return; }

    for (const n of pairings) {
      if (!n.workspace_id || !n.token) continue;
      let members = [];
      try {
        members = await this._nodeClientFor(n).getAgents(n.workspace_id, n.token);
      } catch { continue; }

      const byName = new Map(members.map((m) => [m.agentName, m]));
      for (const a of this.config.getAgents()) {
        // Scoped to this pairing's workspace, like _buildRoster: an agent in
        // another workspace must never be relabelled from this one.
        if (!this._agentOnNodeWorkspace(a, n)) continue;
        const remote = byName.get(a.name);
        if (!remote) continue;
        const local = a.display_name || null;
        const wanted = remote.displayName || null;
        if (local === wanted) continue;
        try {
          this.config.updateAgent(a.name, { display_name: wanted || undefined });
          this._log(`display name for ${a.name} updated from workspace`);
        } catch {}
      }
    }
  }

  /**
   * import_local_session: upload one of the owner's local CLI sessions as a
   * workspace thread, in batches (the first creates the thread), and, when
   * `agent` is an agent of the same tool on this device, record the import so
   * the agent continues the real session on that thread from a copy.
   * Returns {channel, title, resumable}.
   */
  async _importLocalSession(n, args, commandId) {
    // One import at a time: several picked at once would all read and upload
    // together.
    const run = () => this._importOne(n, args, commandId);
    const next = (this._importQueue || Promise.resolve()).then(run, run);
    this._importQueue = next.catch(() => {});
    return next;
  }

  async _importOne(n, args, commandId) {
    const { runLocalSessions } = require('./local-sessions-worker');
    const type = String(args.type || '');
    const session = await runLocalSessions('readLocalSession', [type, String(args.id || '')]);
    if (!session) throw new Error('That session is no longer on this device');
    if (!session.messages.length) throw new Error('There are no messages to import in this session');
    const agentName = String(args.agent || '').trim();
    const client = this._nodeClientFor(n);
    const BATCH = Daemon.IMPORT_BATCH;
    // The workspace takes the session, tool and agent from the command the
    // owner started; every call names it.
    const head = { command_id: commandId, title: session.title, cwd: session.cwd, truncated: session.truncated, total: session.total };
    const batches = [];
    for (let i = 0; i < session.messages.length; i += BATCH) batches.push(session.messages.slice(i, i + BATCH));
    const first = await client.importSession(n.node_id, n.token, { ...head, messages: batches[0], final: batches.length === 1 });
    const channel = first && first.channel;
    if (!channel) throw new Error('The workspace did not create a thread for the import');
    if (first.existing) return { channel, title: first.title || session.title, resumable: false, existing: true };
    for (let i = 1; i < batches.length; i++) {
      await client.importSession(n.node_id, n.token, { command_id: commandId, channel, messages: batches[i], final: i === batches.length - 1 });
    }
    // Native continuation: Claude Code forks the session, Codex resumes a
    // copy under a new id. OpenCode gets the full transcript as context on the
    // first turn (forking its sessions breaks Anthropic models' thinking
    // blocks). Hermes can only resume by writing into the original session,
    // so it works from the thread's history instead.
    let resumable = false;
    const agentCfg = agentName ? this.config.getAgent(agentName) : null;
    if (agentCfg && this._agentOnNodeWorkspace(agentCfg, n) && (agentCfg.type || 'openclaw') === type
        && Daemon.RESUMABLE_IMPORTS.has(type)) {
      require('./session-imports').recordImport(n.workspace_id, agentName, channel, { type, session_id: session.id, file: session.file });
      resumable = true;
    }
    return { channel, title: (first && first.title) || session.title, resumable };
  }

  /**
   * True if agent `a` is bound to the node's currently-connected workspace.
   * A missing network never matches (guards against undefined === undefined
   * leaking local-only agents when a node field is also unset).
   */
  _agentOnNodeWorkspace(a, node) {
    if (!a || !a.network || !node) return false;
    if (a.network !== node.workspace_slug && a.network !== node.workspace_id) return false;
    if (a.node_id) return a.node_id === node.node_id;
    // Legacy agents may bind automatically only when the workspace is unambiguous.
    const candidates = require('./node-config').listPairings().filter(
      (p) => p.workspace_id === node.workspace_id && p.workspace_id,
    );
    return candidates.length <= 1;
  }

  /**
   * Roster of agents this node hosts, for the workspace's node view. Sourced
   * from config (the source of truth for what's configured) and augmented with
   * live process state, so a removed agent drops off immediately rather than
   * lingering as a stale 'stopped' process entry.
   *
   * SECURITY: scoped to the node's currently-connected workspace. An agent
   * connected to a DIFFERENT workspace (or a local-only agent with no network)
   * must never leak into — or be controllable from — a workspace it was never
   * added to. Each agent belongs to exactly one workspace; this node reports
   * only the agents that belong to the one it's paired with right now.
   */
  _buildRoster(node) {
    const roster = [];
    try {
      for (const a of this.config.getAgents()) {
        if (!this._agentOnNodeWorkspace(a, node)) continue;
        const proc = this._processes[a.name];
        // Model/key: what the agent is launched on (its own env over the
        // type's), read where its adapter reads them. LLM_MODEL/LLM_API_KEY
        // alone missed every agent set up in the launcher, which saves
        // CODEX_MODEL and OPENAI_API_KEY: its edit form showed no model and
        // no key, and a save from it wiped the model it never showed. Both
        // power the workspace agent cards; the key goes out MASKED only, so
        // the edit form can show a key is configured without the secret ever
        // leaving the device. The endpoint goes out as a hostname, so the
        // workspace can tell a relay from the vendor its model list is for.
        let typeEnv = {};
        try { typeEnv = typeEnvFor(a.type, this.envManager.load(a.type) || {}, this.registry, a.env); } catch {}
        let env = {};
        try { env = this._buildAgentEnv(a); } catch {}
        const model = configuredModel(a.type, env, this.registry);
        const apiKey = this._agentKey(a.type, env);
        // What the agent's own CLI says its signed-in account can run. Null
        // for an agent on a key or a relay, and until its CLI has answered.
        const listed = supportsCliModels(a.type) ? this._cliModels[this._cliModelsKey(a)] : null;
        roster.push({
          name: a.name,
          type: a.type || 'unknown',
          status: (proc && proc.state) || 'stopped',
          model: model || null,
          workingDir: resolveAgentWorkdir(a.path),
          apiKeyMasked: apiKey ? maskApiKey(apiKey) : null,
          authMode: this._agentAuthMode(a, apiKey),
          baseUrlHost: endpointHost(this._configuredBaseUrl(a, typeEnv)),
          codexWireApi: a.type === 'codex' ? ((a.env && a.env.CODEX_WIRE_API) || typeEnv.CODEX_WIRE_API || 'chat') : null,
          cliModels: listed && listed.models && this._onCliSignIn(a) ? listed.models : null,
          probe: this._probes[a.name] || null,
        });
      }
    } catch {
      // best-effort
    }
    return roster;
  }

  /**
   * The key an agent runs on, from the env it is launched on: any of its
   * type's key variables (OPENAI_API_KEY for codex, KIMI_API_KEY, …), not
   * LLM_API_KEY alone. Empty for a signed-in agent, whose env has none.
   */
  _agentKey(type, env) {
    let keys = [];
    try { keys = [...credentialKeys(type, this.registry)].filter((k) => !/BASE_URL$/.test(k)); } catch {}
    const found = keys.find((k) => String((env && env[k]) || '').trim());
    return found ? String(env[found]).trim() : '';
  }

  /**
   * How an agent authenticates, for the workspace to show: 'api_key' when it
   * runs on a key, 'cli_login' when it runs on its CLI's own sign-in (marked
   * so, or keyless on a type that has one), null for neither. A device holds
   * one sign-in per CLI and any number of keys, and "which one is this agent
   * on" could only be answered from daemon.log.
   */
  _agentAuthMode(a, apiKey) {
    if (isCliLogin(a.env)) return CLI_LOGIN;
    if (apiKey) return 'api_key';
    return this._hasCliSignIn(a.type) ? CLI_LOGIN : null;
  }

  /**
   * Whether a key, endpoint, model and the type's own credential fields the
   * workspace sends for one agent stay on that agent alone, rather than also
   * going to <type>.env, which every agent of the type without settings of
   * its own runs on. Sharing turned signed-in agents into key agents (add a
   * codex agent on a relay key, and every keyless codex agent ran on that key
   * from its next restart, tool-less, in direct mode), and it moved agents
   * set up in the launcher onto another one's key, endpoint and model: add a
   * second DeepSeek or CodeArts agent from the workspace, and the first one
   * ran on the new one's settings from its next restart.
   * OpenClaw writes each keyed agent's private openclaw.json, and Hermes each
   * keyed agent's own provider, from the agent's own env when it runs, so
   * both keep their keys on the agent like the rest.
   */
  _keepsKeysPerAgent(type) {
    return !SHARED_NATIVE_CONFIG.has(type);
  }

  /**
   * Whether `agn login <type>` has a sign-in to run for this type. Remembered
   * per type: the heartbeat asks for every runtime every 10s, and each
   * getEntry() re-reads and parses the bundled registry (~25ms for all types).
   */
  _agnLoginFor(type) {
    if (!this._agnLoginTypes) this._agnLoginTypes = new Map();
    if (this._agnLoginTypes.has(type)) return this._agnLoginTypes.get(type);
    let has = false;
    try {
      has = !!loginCommandOf(this.registry.getEntry(type));
    } catch {
      return false; // not remembered: a registry that failed to load can recover
    }
    this._agnLoginTypes.set(type, has);
    return has;
  }

  /** Whether this type's CLI has a sign-in of its own (`codex login`, …). */
  _hasCliSignIn(type) {
    try {
      const entry = this.registry.getEntry(type);
      return !!(entry && entry.check_ready && entry.check_ready.login_command);
    } catch {
      return false;
    }
  }

  /**
   * The base URL this agent's CLI is pointed at, found the way _buildAgentEnv
   * builds its env: LLM_BASE_URL or a provider variable (OPENAI_BASE_URL,
   * ANTHROPIC_BASE_URL, …) saved for it or mapped by resolve_env, and failing
   * those, the daemon's own environment for the provider variable this type's
   * LLM_BASE_URL maps to, which the spawned CLI inherits. A signed-in agent
   * has none: _buildAgentEnv drops every saved endpoint for it.
   */
  _configuredBaseUrl(a, typeEnv) {
    if (isCliLogin(a.env)) return null;
    const saved = { ...typeEnv, ...(a.env || {}) };
    let env = saved;
    try { env = { ...saved, ...this.envManager.resolve(a.type, saved, this.registry) }; } catch {}
    const set = (v) => String(v || '').trim();
    if (set(env.LLM_BASE_URL)) return env.LLM_BASE_URL;
    const key = Object.keys(env).find((k) => /_BASE_URL$/.test(k) && set(env[k]));
    if (key) return env[key];
    let rules = [];
    try { rules = (this.registry && this.registry.getResolveRules(a.type)) || []; } catch {}
    const inherited = rules.find((r) => r && r.from === 'LLM_BASE_URL' && r.to && set(process.env[r.to]));
    return inherited ? process.env[inherited.to] : null;
  }

  /**
   * Where this agent's CLI sends requests and with which key, for listing that
   * endpoint's models. The key is looked up the way the CLI would find it: the
   * protocol's own variables for an Anthropic-protocol agent, else LLM_API_KEY
   * or the variable resolve_env maps it to, inherited from the daemon or not.
   */
  /** An endpoint typed into the add-agent form, read the way the agent would use it. */
  _typedEndpoint(type, baseUrl, apiKey) {
    let entry = null;
    try { entry = this.registry.getEntry(type); } catch {}
    if (type === 'deepseek') {
      const { dshModelsEndpoint } = require('./adapters/deepseek-runtime');
      return { ...dshModelsEndpoint(baseUrl), apiKey };
    }
    const protocol = (entry && entry.protocol) || 'openai';
    // No endpoint typed: the provider the agent uses by default, so a plain
    // API key can be tested and its models listed too.
    if (!baseUrl) {
      const declared = ((entry && entry.env_config) || []).find((f) => f && /_BASE_URL$/.test(f.name || '') && f.default);
      baseUrl = declared ? declared.default
        : type === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta/openai'
        : protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1';
    }
    return { baseUrl, apiKey, protocol };
  }

  /**
   * The models a Grok Build key (or, without one, the CLI's own sign-in) can
   * use. `agentEnv` is the env an existing agent runs on. For a key typed in
   * the form there is none, and a Grok Build key or token in the daemon's own
   * environment is left out — an xAI key too, when one was typed: the test is
   * of the key typed.
   */
  async _listCursorModels({ apiKey = '', agentEnv = {} } = {}) {
    const { Installer } = require('./installer');
    const { runCommand } = require('./probe');
    const { shouldUseShellForBinary } = require('./adapters/health-status');
    const { listCursorModels } = require('./cursor-models');
    const binary = new Installer(this.registry, this.config.configDir).which('cursor');
    const env = getEnhancedEnv();
    delete env.CURSOR_API_KEY;
    delete env.GROK_BUILD_API_KEY;
    delete env.CURSOR_AUTH_TOKEN;
    if (apiKey) delete env.XAI_API_KEY;
    Object.assign(env, agentEnv);
    // The CLI reads CURSOR_API_KEY only; listCursorModels sets it from apiKey.
    delete env.GROK_BUILD_API_KEY;
    return listCursorModels({
      binary,
      apiKey,
      env,
      run: runCommand,
      shell: !!binary && shouldUseShellForBinary(binary),
    });
  }

  _agentEndpoint(a) {
    let typeEnv = {};
    try { typeEnv = this.envManager.load(a.type) || {}; } catch {}
    const env = this._buildAgentEnv(a);
    let entry = null;
    try { entry = this.registry.getEntry(a.type); } catch {}
    const protocol = (entry && entry.protocol) || 'openai';
    const rules = (entry && entry.resolve_env && entry.resolve_env.rules) || [];
    const keyVars = protocol === 'anthropic'
      ? ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'LLM_API_KEY']
      : ['LLM_API_KEY', ...rules.filter((r) => r && r.from === 'LLM_API_KEY').map((r) => r.to), 'OPENAI_API_KEY'];
    const keyVar = keyVars.find((k) => k && String(env[k] || '').trim());
    const apiKey = keyVar ? String(env[keyVar]).trim() : '';
    const baseUrl = this._configuredBaseUrl(a, typeEnv);
    if (a.type === 'deepseek') {
      // dsh's URL names its Messages API, or is blank for DeepSeek's own; the
      // model list lives elsewhere, so list where that endpoint keeps it.
      const { dshModelsEndpoint } = require('./adapters/deepseek-runtime');
      return { ...dshModelsEndpoint(baseUrl), apiKey };
    }
    return { baseUrl, apiKey, protocol };
  }

  /**
   * Filesystem hint for the working-directory picker: home, its immediate
   * (non-hidden) subfolders, and the device's filesystem roots. Roots let a
   * Windows user switch drives instead of being trapped on the home drive.
   */
  _buildFs() {
    try {
      const home = os.homedir();
      const dirs = fs.readdirSync(home, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 100);
      return { home, dirs, roots: filesystemRoots() };
    } catch {
      return {};
    }
  }

  /** List the (non-hidden) subfolders of a directory, for on-demand browsing. */
  _listDir(dir) {
    const target = dir && String(dir).trim() ? String(dir) : os.homedir();
    const dirs = fs.readdirSync(target, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 500);
    const parent = path.dirname(target);
    return { path: target, parent: parent === target ? null : parent, dirs };
  }

  /**
   * Detect, for every supported agent type, whether its runtime is installed and
   * logged-in/ready on this device. Runs `agn runtimes --json` in a CHILD process
   * so the (synchronous, execSync-heavy) version/login probes never block the
   * daemon's event loop. Result is reported to the workspace on the heartbeat.
   */
  /**
   * Persist an agent's model. Sets the generic LLM_MODEL (used by LLM-direct
   * adapters) plus the env var the agent's own CLI reads, so a model picked in
   * the workspace actually takes effect (e.g. Claude reads ANTHROPIC_MODEL).
   */
  async _setModelEnv(type, model) {
    const val = String(model || '');
    await this._runAgn(['env', type, '--set', `LLM_MODEL=${val}`]);
    const nativeVar = { claude: 'ANTHROPIC_MODEL', gemini: 'GEMINI_MODEL' }[type] || this._nativeModelVar(type);
    if (nativeVar) await this._runAgn(['env', type, '--set', `${nativeVar}=${val}`]);
  }

  /**
   * A node command targets one agent. The launcher may already have saved an
   * instance-level model/key/URL, which wins over the type env written above.
   * Mirror the command onto that instance so the running adapter and the
   * launcher's "This Computer" row both see the requested settings.
   */
  _saveNodeAgentEnv(name, type, args) {
    const changes = {};
    if (type === 'codex' && args.codexWireApi !== undefined) {
      if (!['responses', 'chat'].includes(args.codexWireApi)) {
        throw new Error('Choose Responses or Chat Completions for Codex');
      }
      changes.CODEX_WIRE_API = args.codexWireApi;
    }
    if (_sentKey(args)) {
      changes.LLM_API_KEY = args.apiKey;
      // A key sent for the agent means it runs on that key: a sign-in marker
      // left from the launcher would strip it again at launch.
      changes[AUTH_MODE_KEY] = '';
    }
    if (args.baseUrl !== undefined) changes.LLM_BASE_URL = args.baseUrl;
    if (!_sentKey(args) && args.authMode === CLI_LOGIN && this._hasCliSignIn(type)) {
      // "Sign in on the device" in the workspace form. Marked, the agent
      // takes no key from <type>.env or the daemon's environment (env.js),
      // so a key saved for its type no longer turns it into a key agent.
      // Unmarked it did, from its next restart: the workspace offered the
      // sign-in, and the agent quietly ran on whatever key the device held.
      // An agent switching over from a key gives up what came with it: the
      // key and endpoint, and a model it is not being sent now (a relay's
      // model id, which the account behind the sign-in does not serve). One
      // already signed in keeps its own model; this only pins the marker.
      const existing = this.config.getAgent(name) || {};
      const own = existing.env || {};
      let hadKey = false;
      try { hadKey = !isCliLogin(own) && !!this._agentKey(type, this._buildAgentEnv(existing)); } catch {}
      changes[AUTH_MODE_KEY] = CLI_LOGIN;
      for (const key of credentialKeys(type, this.registry)) {
        if (key in own || key in changes) changes[key] = '';
      }
      if (hadKey && args.model === undefined) {
        for (const key of Object.keys(own)) {
          if (key === 'MODEL' || key.endsWith('_MODEL')) changes[key] = '';
        }
      }
    }
    if (args.model !== undefined) {
      const existing = this.config.getAgent(name);
      if (!existing) throw new Error(`Agent '${name}' not found after create`);
      // Old instance-level native model keys can outrank LLM_MODEL in the
      // launcher's display and in CLIs without a resolve_env model rule.
      for (const key of Object.keys(existing.env || {})) {
        if (key === 'MODEL' || key.endsWith('_MODEL')) changes[key] = '';
      }
      changes.LLM_MODEL = String(args.model || '');
      const nativeVar = { claude: 'ANTHROPIC_MODEL', gemini: 'GEMINI_MODEL' }[type] || this._nativeModelVar(type);
      if (nativeVar) changes[nativeVar] = String(args.model || '');
      // Cleared means the CLI's default, not whatever <type>.env still holds.
      changes[MODEL_MODE_KEY] = String(args.model || '').trim() ? '' : MODEL_DEFAULT;
    }
    if (Object.keys(changes).length) this.config.updateAgentEnv(name, changes);
    // Hermes reads its endpoint from config.yaml, not the agent env: without
    // this a Hermes agent moved to the sign-in kept calling the relay
    // (AgentConnector._configureAgentNativeAuth does the same for agn).
    if (type === 'hermes' && changes[AUTH_MODE_KEY] === CLI_LOGIN) {
      try { require('./adapters/hermes').restoreNativeAuth(); } catch {}
    }
  }

  /**
   * The agent's own model setting, for a type whose registry declares one and
   * does not map LLM_MODEL onto anything itself (CodeArts reads CODEARTS_MODEL
   * and nothing else). A type with a resolve_env rule for LLM_MODEL already
   * gets there through env resolution, so it is left alone.
   */
  _nativeModelVar(type) {
    try {
      const entry = this.registry.getEntry(type);
      if (!entry) return null;
      const rules = (entry.resolve_env && entry.resolve_env.rules) || [];
      if (rules.some((r) => r && r.from === 'LLM_MODEL')) return null;
      const field = (entry.env_config || []).find(
        (f) => f && /_MODEL$/.test(f.name || '') && f.name !== 'LLM_MODEL',
      );
      return field ? field.name : null;
    } catch {
      return null;
    }
  }

  /**
   * Re-detect the installed/logged-in runtimes. A call made while one is
   * already running joins it, so start-up, the periodic refresh and a
   * workspace's Re-detect never run side by side.
   */
  _refreshRuntimes() {
    if (!this._runtimesInFlight) {
      this._runtimesInFlight = this._detectRuntimes()
        .catch(() => {})
        .finally(() => { this._runtimesInFlight = null; });
    }
    return this._runtimesInFlight;
  }

  /**
   * Detection checks each type with blocking CLI calls (--version, a login
   * check), one after another. Run over the whole catalog in one child, a
   * single CLI that hung held every result back, and the workspace sat on
   * "Detecting…". The catalog is split over a few children run side by side,
   * each with a time limit; a group that runs out keeps its last results.
   */
  async _detectRuntimes() {
    let types = [];
    try { types = this.registry.getCatalogSync().map((e) => e.name); } catch {}
    const groups = types.length
      ? Array.from({ length: Math.min(RUNTIME_DETECT_GROUPS, types.length) }, (_, i) =>
        types.filter((_, j) => j % RUNTIME_DETECT_GROUPS === i))
      : [null];
    // Ask the login shell for PATH here, once, when the shared answer has
    // aged out — otherwise each of the children below starts a shell of its own.
    try { await refreshLoginShellDirs(); } catch {}
    const found = new Map();
    await Promise.all(groups.map(async (group) => {
      const args = group ? ['runtimes', '--json', '--types', group.join(',')] : ['runtimes', '--json'];
      try {
        const r = await this._runAgn(args, { timeoutMs: RUNTIME_DETECT_TIMEOUT_MS });
        if (r.code !== 0 || !r.stdout) return;
        const parsed = JSON.parse(r.stdout.trim());
        if (Array.isArray(parsed)) for (const rt of parsed) if (rt && rt.type) found.set(rt.type, rt);
      } catch {
        // this group keeps its previous snapshot
      }
    }));
    if (!found.size) return;
    const previous = new Map((this._runtimes || []).map((rt) => [rt.type, rt]));
    const order = types.length ? types : [...found.keys()];
    this._runtimes = order.map((type) => found.get(type) || previous.get(type)).filter(Boolean);
    this._cliModelsAfterDetection(previous);
    this._probeNewlyReady(previous);
    this._proveSignIns();
  }

  /**
   * Whether `type`'s sign-in on this device really works: a tiny prompt on the
   * CLI's own login (`agn probe <type> --sign-in`). 'valid', 'invalid' or
   * 'unknown' (no network, rate limit: nothing said against it). Kept per
   * credentials file, so it runs again only for a new sign-in or on a recheck.
   */
  async _proveSignIn(type, { retryUnknown = false } = {}) {
    if (!PROVABLE_SIGN_INS.includes(type)) return 'unknown';
    const known = this._signInProofs.get(type);
    if (proofIsCurrent(known, signInFingerprint(type)) && !(retryUnknown && known.verdict === 'unknown')) return known.verdict;
    if (this._signInChecks.has(type)) return this._signInChecks.get(type);
    const check = (async () => {
      let verdict = 'unknown';
      try {
        const r = await this._runAgn(['probe', type, '--sign-in', '--json'], { timeoutMs: SIGN_IN_PROOF_TIMEOUT_MS });
        verdict = signInVerdict(parseProbeOutput(r.stdout));
      } catch {}
      // The file as the check left it: Claude Code rewrites its credentials
      // while it tries to renew a dead sign-in, and a verdict filed under the
      // file from before matched nothing, so the dead sign-in read signed in.
      this._signInProofs.set(type, { fingerprint: signInFingerprint(type), verdict, at: Date.now() });
      return verdict;
    })().finally(() => this._signInChecks.delete(type));
    this._signInChecks.set(type, check);
    return check;
  }

  /**
   * Check, in the background, each sign-in detection calls
   * signed in that has no current proof. The workspace hears "checking" while
   * it runs and "not signed in" if the sign-in turns out dead.
   */
  _proveSignIns() {
    const due = (this._runtimes || []).filter((rt) => needsSignInProof(rt)
      && !proofIsCurrent(this._signInProofs.get(rt.type), signInFingerprint(rt.type)))
      .map((rt) => rt.type);
    if (!due.length || this._provingSignIns) return;
    this._provingSignIns = (async () => {
      // All at once (two types at most), so each reads "checking" until it answers.
      const checks = due.map((type) => {
        const before = this._signInProofs.get(type);
        return this._proveSignIn(type).catch(() => 'unknown').then((verdict) => {
          if (!before || before.verdict !== verdict) this._log(`Sign-in check for ${type}: ${verdict}`);
        });
      });
      this._nodeHeartbeat().catch(() => {});
      await Promise.all(checks);
      await this._nodeHeartbeat();
    })().catch(() => {}).finally(() => { this._provingSignIns = null; });
  }

  /**
   * Execute one remote command by shelling out to this same launcher's CLI, so
   * all of create/install/connect/start/stop/remove reuses the exact code path a
   * local `agn` invocation would — then report the outcome back to the workspace.
   */
    /**
   * Apply a workspace-sent config map, ALLOWLISTED to the agent type's own
   * registry env_config keys. Arbitrary env is refused — a workspace admin
   * must not be able to push NODE_OPTIONS-class variables onto a device.
   * (Credential contract: config flows down transiently, secrets persist
   * only here, in the device's env store.)
   */
  async _applyConfigMap(type, config, name) {
    // Returns the keys saved to <type>.env. A type that keeps them on the
    // agent (_keepsKeysPerAgent) gets them on `name` instead, and none back.
    const applied = [];
    const own = {};
    const perAgent = !!name && this._keepsKeysPerAgent(type);
    if (!config || typeof config !== 'object') return applied;
    let allowed = null;
    try {
      const entry = this.registry.getEntry(type);
      allowed = new Set(
        ((entry && entry.env_config) || []).map((f) => f.name).filter(Boolean)
      );
    } catch {
      return applied; // no registry entry — refuse everything rather than guess
    }
    for (const [key, value] of Object.entries(config)) {
      if (!allowed.has(key)) {
        this._log(`config for '${type}': refused non-env_config key '${key}'`, 'warn');
        continue;
      }
      if (value === null || value === undefined) continue;
      if (perAgent) { own[key] = String(value); continue; }
      const r = await this._runAgn(['env', type, '--set', `${key}=${String(value)}`]);
      // Stop here rather than count it: the caller drops the agent's own copy
      // of what was applied, which would leave it with no credential at all.
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || `Could not save ${key}`);
      applied.push(key);
    }
    if (Object.keys(own).length) this.config.updateAgentEnv(name, own);
    return applied;
  }

async _runNodeCommand(n, cmd) {
    const action = cmd.action;
    let args = cmd.args || {};
    const name = (args.name || '').trim();
    let ok = false;
    let message = '';
    let data = null;
    // An agent this create_agent wrote to config but did not finish setting up.
    let halfCreated = null;
    // SECURITY: a workspace may only act on agents bound to it. Reject commands
    // that target an existing agent connected to a different workspace, so a
    // newly-paired workspace can't start/stop/remove/reconfigure agents that
    // belong to another one (they surface in no roster of ours either).
    const AGENT_SCOPED = new Set(['start_agent', 'stop_agent', 'remove_agent', 'configure_agent']);
    try {
      args = decryptCredentials(this.config.configDir, n.node_id, action, args);
      if (AGENT_SCOPED.has(action)) {
        const existing = this.config.getAgent(name);
        if (!existing || !this._agentOnNodeWorkspace(existing, n)) {
          throw new Error(`Agent '${name}' is not managed by this workspace`);
        }
      }
      if (action === 'create_agent') {
        const type = (args.type || '').trim();
        // Working directory: use the one the user picked, else a managed folder
        // under the launcher home so every remote-created agent has a clean,
        // predictable home without the user typing a path.
        // A relative path ("my-project") is taken from the home directory —
        // stored as typed, it resolved against the daemon's cwd and every run
        // failed (see resolveAgentWorkdir).
        let workingDir = resolveAgentWorkdir(args.workingDir);
        if (!workingDir) workingDir = path.join(os.homedir(), '.openagents', 'agents', name);
        try { fs.mkdirSync(workingDir, { recursive: true }); } catch {}
        const r1 = await this._runAgn(['create', name, '--type', type, '--install', '--path', workingDir]);
        if (r1.code !== 0) throw new Error(r1.stderr || r1.stdout || 'create failed');
        const installError = installFailureOf(r1.stdout);
        halfCreated = name;
        // Optional credentials for API-key agents (generic → provider mapping
        // happens in env resolution). `useDeviceCredentials` means the device
        // already holds them — nothing to write.
        if (!this._keepsKeysPerAgent(type)) {
          if (_sentKey(args))
            await this._runAgn(['env', type, '--set', `LLM_API_KEY=${args.apiKey}`]);
          if (args.model) await this._setModelEnv(type, args.model);
          if (args.baseUrl) await this._runAgn(['env', type, '--set', `LLM_BASE_URL=${args.baseUrl}`]);
        }
        await this._applyConfigMap(type, args.config, name);
        this._saveNodeAgentEnv(name, type, args);
        // Attach to this node's workspace BY SLUG: the daemon already knows
        // which workspace this command came from, so there is no token to
        // pass and no /v1/token/resolve round-trip to fail (the outage class
        // that used to break remote installs).
        const r2 = await this._runAgn([
          'connect', name, '--workspace', n.workspace_slug || n.workspace_id, '--connection', n.node_id,
        ]);
        if (r2.code !== 0) throw new Error(r2.stderr || r2.stdout || 'connect failed');
        halfCreated = null;
        ok = true;
        message = `Agent '${name}' created`;
        if (installError) {
          // The agent exists and is connected, but its runtime did not install.
          // Say why on the card: a probe now could only answer "Not installed".
          message = `Agent '${name}' created, but installing ${type} failed: ${installError}`;
          this._recordInstallFailure(name, type, installError);
          this._nodeHeartbeat();
        } else {
          // First-connect smoke test, in the background (a probe can take its
          // full timeout — never hold the create result hostage). The outcome
          // reaches the workspace via the heartbeat's agents[].probe.
          this._probeAgent(name).then(() => this._nodeHeartbeat()).catch(() => {});
        }
        this._askCliModels(name);
      } else if (action === 'start_agent' || action === 'stop_agent') {
        // In-process, not via `agn start|stop`: that spawned a whole CLI just to
        // drop a line into daemon.cmd for THIS process to poll back up, and the
        // new state then waited for the next 10s heartbeat. A Stop clicked in
        // the workspace could sit at "running" for half a minute. Report the
        // new state as soon as it is set instead; stopAgent flips it to
        // 'stopped' before it starts waiting on the agent to exit.
        const settled = action === 'stop_agent' ? this.stopAgent(name) : this._startAgentIfIdle(name);
        this._nodeHeartbeat();
        await settled;
        this._nodeHeartbeat();
        ok = true;
        message = `Agent '${name}' ${action === 'stop_agent' ? 'stopped' : 'started'}`;
      } else if (action === 'remove_agent') {
        const r = await this._runAgn(['remove', name]);
        ok = r.code === 0;
        message = ok ? `Agent '${name}' removed` : (r.stderr || r.stdout || 'remove failed');
      } else if (action === 'configure_agent') {
        // Reconfigure an existing agent: update model/key (type-level env), then
        // restart it so the change takes effect. Working-dir changes require a
        // recreate (agn has no in-place path change) at the new path.
        const type = (args.type || '').trim();
        if (!this._keepsKeysPerAgent(type)) {
          if (_sentKey(args))
            await this._runAgn(['env', type, '--set', `LLM_API_KEY=${args.apiKey}`]);
          if (args.model !== undefined) await this._setModelEnv(type, args.model);
          if (args.baseUrl !== undefined) await this._runAgn(['env', type, '--set', `LLM_BASE_URL=${args.baseUrl}`]);
        }
        const applied = await this._applyConfigMap(type, args.config, name);
        // Those just went to the type env (Hermes, OpenClaw), which a copy on
        // the agent itself (one the launcher saved) outranks at launch: drop
        // that copy, or the agent keeps running on the old key while the save
        // says ok.
        const unshadow = Object.fromEntries(applied.map((key) => [key, '']));
        const newDir = resolveAgentWorkdir(args.workingDir);
        if (newDir && newDir !== (resolveAgentWorkdir(args.currentWorkingDir) || '')) {
          try { fs.mkdirSync(newDir, { recursive: true }); } catch {}
          // The agent's own env goes with the entry remove/create replace, and
          // for a type that keeps its key on the agent that is the key, the
          // endpoint and the model. The form sends only what changed, so carry
          // the rest over before applying this command.
          const ownEnv = { ...((this.config.getAgent(name) || {}).env || {}) };
          await this._runAgn(['remove', name]);
          const rc = await this._runAgn(['create', name, '--type', type, '--install', '--path', newDir]);
          if (rc.code !== 0) throw new Error(rc.stderr || rc.stdout || 'recreate failed');
          if (Object.keys(ownEnv).length) this.config.updateAgentEnv(name, { ...ownEnv, ...unshadow });
          this._saveNodeAgentEnv(name, type, args);
          const rc2 = await this._runAgn([
            'connect', name, '--workspace', n.workspace_slug || n.workspace_id, '--connection', n.node_id,
          ]);
          if (rc2.code !== 0) throw new Error(rc2.stderr || rc2.stdout || 'connect failed');
        } else {
          // Restart in-process. `agn stop` + `agn start` both round-trip
          // through daemon.cmd, and the pair can interleave with the poll so
          // the agent stops and never restarts.
          if (applied.length) this.config.updateAgentEnv(name, unshadow);
          this._saveNodeAgentEnv(name, type, args);
          await this.restartAgent(name);
        }
        ok = true;
        message = `Agent '${name}' reconfigured`;
        // A reconfigure changes credentials/model — re-verify in the
        // background so the workspace sees the new state without a manual test.
        this._probeAgent(name).then(() => this._nodeHeartbeat()).catch(() => {});
        this._askCliModels(name);
      } else if (action === 'probe_agent') {
        // Smoke-test on demand ("Re-test" in the workspace). Probes belong to
        // configured agents (by name); the result rides agents[].probe.
        if (!name) throw new Error('Missing agent name');
        const agent = this.config.getAgent(name);
        if (!agent || !this._agentOnNodeWorkspace(agent, n)) {
          throw new Error(`Agent '${name}' is not managed by this workspace`);
        }
        const probe = await this._probeAgent(name);
        ok = !!(probe && probe.ok);
        message = (probe && probe.message) || (ok ? 'Smoke test passed' : 'Smoke test failed');
        data = { probe };
        // Push the fresh result right away (same pattern as detect_runtimes).
        this._nodeHeartbeat();
      } else if (['login_start', 'login_status', 'login_input', 'login_cancel'].includes(action)) {
        if (!this._browserLogins) this._browserLogins = new BrowserLogin({
          verify: async (type) => {
            const result = await this._runAgn(['runtimes', '--json', '--types', type], { timeoutMs: 30_000 });
            return result.code === 0 && JSON.parse(result.stdout).some(rt => rt.type === type && rt.signedIn === true);
          },
          // However a sign-in ends, report the type again at once: the page must
          // not keep a "signed in" read from before the login touched its files.
          onEnd: () => { this._refreshRuntimes().then(() => this._nodeHeartbeat()).catch(() => {}); },
          // A new sign-in: whatever was proven about the old one no longer applies.
          onDone: (type) => { this._signInProofs.delete(type); },
        });
        const owner = `${n.workspace_id}:${n.node_id}`;
        if (action === 'login_start') {
          const type = args.type;
          const binary = await this._prepareBrowserLogin(type);
          const method = typeof args.method === 'string' ? args.method : undefined;
          // Never run a CLI's login over a sign-in already in place: `codex
          // login --device-auth` deletes ~/.codex/auth.json as it starts, so a
          // device with an existing Codex login was signed out by the very
          // sign-in meant to confirm it — and the page, shown "signed in" by the
          // detection that ran just before, then created an agent with no login.
          // Only for a type with one way to sign in (counted on every platform):
          // OpenCode's ChatGPT and Copilot logins are separate accounts.
          // "Signed in" on disk is checked for real first (sign-in-proof.js): a
          // sign-in that can no longer be renewed is still a file, and both CLIs
          // call it logged in. Only one proven dead gets the login.
          if (loginMethods(type, 'linux').length <= 1 && await this._browserLogins.verify(type).catch(() => false)
            && await this._proveSignIn(type, { retryUnknown: true }).catch(() => 'unknown') !== 'invalid') {
            data = this._browserLogins.alreadySignedIn(owner, type, method);
            this._refreshRuntimes().then(() => this._nodeHeartbeat()).catch(() => {});
          } else {
            data = this._browserLogins.start(owner, type, binary, getEnhancedEnv(), process.platform, method);
          }
        } else if (action === 'login_input') {
          if (!cmd.args?.encryptedCredentials) throw new Error('Authorization codes must be encrypted for this device.');
          data = this._browserLogins.input(owner, args.sessionId, args.config?.code);
        } else if (action === 'login_cancel') data = this._browserLogins.cancel(owner, args.sessionId);
        else data = this._browserLogins.read(owner, args.sessionId);
        ok = true;
        message = 'Sign-in status updated';
      } else if (action === 'credential_key') {
        const { privateKey, ...publicKey } = deviceCredentialKey(this.config.configDir);
        data = publicKey;
        ok = true;
        message = 'Device encryption ready';
      } else if (action === 'detect_runtimes') {
        await this._refreshRuntimes();
        // Push the fresh detection right away rather than waiting for the next
        // heartbeat, so the workspace's Add-agent gallery updates promptly.
        this._nodeHeartbeat();
        ok = true;
        message = `Detected ${this._runtimes.length} runtime(s)`;
      } else if (action === 'list_models') {
        // The model picker asks what the agent's own endpoint serves. The
        // request needs the key, which is why it runs here. Before the agent
        // exists (the add-agent form), the endpoint comes with the command and
        // the key sealed for this device.
        let endpoint;
        let listed;
        const agent = name ? this.config.getAgent(name) : null;
        if (name && (!agent || !this._agentOnNodeWorkspace(agent, n))) {
          throw new Error(`Agent '${name}' is not managed by this workspace`);
        }
        if (!name && !args.type) throw new Error('Missing agent name');
        if ((agent ? agent.type : args.type) === 'cursor') {
          // A Grok Build (formerly Cursor) key is for its own service, not a model API: its CLI
          // tests it and lists the account's models (src/cursor-models.js).
          // An existing agent is tested on the env it runs on (_buildAgentEnv:
          // its settings over the daemon's, a signed-in agent's keys dropped);
          // before it exists, on the key the form typed. A typed endpoint is
          // not used: the Grok Build agent has nowhere to keep one.
          const agentEnv = agent ? this._buildAgentEnv(agent) : {};
          listed = await this._listCursorModels({
            // GROK_BUILD_API_KEY is the agent's own; CURSOR_API_KEY (the name
            // grok reads) can still come from the daemon's environment.
            apiKey: String((agent ? (agentEnv.GROK_BUILD_API_KEY || agentEnv.CURSOR_API_KEY) : args.apiKey) || '').trim(),
            agentEnv,
          });
        } else {
          if (agent) {
            endpoint = this._agentEndpoint(agent);
            if (!endpoint.baseUrl) throw new Error(`Agent '${name}' uses its CLI's default endpoint`);
          } else {
            endpoint = this._typedEndpoint(args.type, String(args.baseUrl || '').trim(), String(args.apiKey || '').trim());
          }
          listed = await listEndpointModels(endpoint);
        }
        ok = listed.models.length > 0;
        message = ok ? `Listed ${listed.models.length} model(s)` : listed.error;
        data = { models: listed.models };
      } else if (action === 'list_dir') {
        data = this._listDir(args.path);
        ok = true;
        message = `Listed ${data.dirs.length} folder(s)`;
      } else if (action === 'list_local_sessions') {
        // The owner's own past CLI sessions, for the workspace's import
        // picker (src/local-sessions.js). Titles only.
        const { runLocalSessions } = require('./local-sessions-worker');
        const sessions = await runLocalSessions('listLocalSessions', [args.type, {
          limit: Number(args.limit) || 200,
        }], { timeoutMs: 40000 });
        // What the list can't show and why (OpenCode 2.x sessions, for now).
        // Never fails the listing.
        const notices = await runLocalSessions('localSessionNotices', [args.type], { timeoutMs: 10000 }).catch(() => ({}));
        data = { type: args.type, sessions, notices };
        ok = true;
        message = `Found ${sessions.length} session(s)`;
      } else if (action === 'import_local_session') {
        data = await this._importLocalSession(n, args, cmd.commandId);
        ok = true;
        message = `Imported "${data.title}"`;
      } else {
        message = `Unknown action '${action}'`;
      }
    } catch (e) {
      ok = false;
      message = cmd.args?.encryptedCredentials ? 'Encrypted setup failed. Check the agent on the device and try again.' : e.message || String(e);
      // Undo a create that failed after `agn create`: the entry stays in config
      // without this workspace's binding, so no roster here shows it, the
      // workspace's failed card cannot remove it, and every retry under the
      // same name hit "Agent '…' already exists". Only an entry this command
      // made is removed — a create refused for a taken name never sets it.
      if (halfCreated) await this._runAgn(['remove', halfCreated]);
    }
    try {
      // Report back to the workspace that issued the command — with several
      // pairings live, the result must not go out over another one's client.
      await this._nodeClientFor(n).nodeCommandResult(cmd.commandId, n.token, { ok, message, data });
    } catch {
      // best-effort; the command stays 'running' if we can't report back
    }
  }

  /**
   * Run this launcher's own CLI as a child process, capturing output. With
   * `timeoutMs`, a child still running then is killed and reported as failed.
   */
  _runAgn(cliArgs, { timeoutMs } = {}) {
    return new Promise((resolve) => {
      let bin;
      try {
        bin = require.resolve('../bin/agent-connector.js');
      } catch {
        bin = process.argv[1];
      }
      const child = spawn(process.execPath, [bin, ...cliArgs], {
        env: { ...getEnhancedEnv(), OPENAGENTS_SKIP_UPDATE_CHECK: '1' },
        // Run from home so a created agent's default working dir is sensible
        // (not the ~/.openagents config dir).
        cwd: os.homedir(),
        // A timed detection owns its process group, so its CLI descendants
        // can be stopped too without signalling the daemon itself.
        detached: !!timeoutMs && !IS_WINDOWS,
        // The daemon has no console of its own (it is spawned DETACHED), so a
        // child without this gets a fresh console window — the blank black box
        // that used to appear every time _refreshRuntimes() ran.
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = timeoutMs ? setTimeout(() => {
        if (IS_WINDOWS && child.pid) {
          // Killing only node.exe leaves the CLI (and its shell) running.
          const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
            windowsHide: true, stdio: 'ignore', timeout: 5000,
          });
          const fallback = () => { try { child.kill('SIGKILL'); } catch {} };
          killer.on('error', fallback);
          killer.on('close', (code) => { if (code !== 0) fallback(); });
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { try { child.kill('SIGKILL'); } catch {} }
        }
        finish({ code: 1, stdout, stderr: `${stderr}timed out after ${timeoutMs}ms`, timedOut: true });
      }, timeoutMs) : null;
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('error', (e) => finish({ code: 1, stdout, stderr: stderr || e.message }));
      child.on('close', (code, signal) => finish({ code, signal, stdout, stderr }));
    });
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Start all configured agents and block until shutdown.
   * Call this from the foreground daemon process.
   */
  async start() {
    const agents = this.config.getAgents();
    for (const agent of agents) {
      this._launchAgent(agent);
    }

    // Install signal handlers
    const shutdown = () => this.stop();
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    if (!IS_WINDOWS && process.on) {
      try { process.on('SIGHUP', () => this._reload()); } catch {}
    }

    // Crash guards. A bug in one adapter — a rejected fire-and-forget promise,
    // an EBADF from a double fs.closeSync in a child-process callback, a throw
    // inside a stream/'exit' handler — must NEVER take down the whole daemon
    // and every other agent with it. Node ≥15 terminates the process on an
    // unhandled rejection by default, so without these the daemon silently
    // dies and the launcher shows "Daemon stopped". Log loudly, keep
    // supervising; per-agent failures are already isolated in _adapterLoop.
    if (!this._crashGuardsInstalled) {
      this._crashGuardsInstalled = true;
      process.on('unhandledRejection', (reason) => {
        const msg = reason && reason.stack ? reason.stack : String(reason);
        this._log(`UNHANDLED REJECTION (daemon kept alive): ${msg}`, 'error');
      });
      process.on('uncaughtException', (err) => {
        const msg = err && err.stack ? err.stack : String(err);
        this._log(`UNCAUGHT EXCEPTION (daemon kept alive): ${msg}`, 'error');
      });
    }

    // Write PID file
    this._writePid();

    // Periodic status (heavy: JSON serialize + write) every 5s.
    this._statusInterval = setInterval(() => {
      if (this._stillOwnsDevice()) this._writeStatus();
    }, 5000);

    // Command file poll (cheap: existsSync on a tiny file) every 200ms so
    // start/stop/restart from the launcher feels responsive. With a 5s
    // combined interval, users saw up to 5s before the daemon even noticed
    // a Stop click — this was especially painful on Windows where there's
    // no SIGHUP shortcut and Stop landed near the end of a tick.
    this._cmdInterval = setInterval(() => {
      this._processCommands();
    }, 200);

    // Device-level heartbeat (connect-a-node), independent of agents. Also the
    // delivery channel for remote agent-management commands, so keep it brisk
    // (10s) — the request is tiny and it bounds remote-command pickup latency.
    this._nodeHeartbeat();
    this._nodeHeartbeatInterval = setInterval(() => this._nodeHeartbeat(), 10000);

    // Credential-rotation watch. Re-pairing a device rotates the workspace
    // token (and revokes the old one) while adapters holding the old token
    // keep 401-ing forever — the "agent stuck spinning up after re-pair"
    // failure. Pairings are re-read from disk on every pass, so a re-pair done
    // by the launcher, the CLI or a remote command is picked up within a tick.
    this._credReconcileInterval = setInterval(
      () => this._reconcileAdapterCredentials(),
      15000,
    );

    // Pull display-name renames made in the workspace back onto the device, so
    // the two sides agree whichever one the user typed into. Separate from the
    // 10s heartbeat on purpose: a label changes rarely and this is an extra
    // request per paired workspace, so it runs a sixth as often.
    this._displayNameInterval = setInterval(
      () => this._syncDisplayNames(),
      60000,
    );

    // Detect installed/logged-in agent runtimes for the Add-agent gallery. Runs
    // in a child process (off the event loop), refreshed periodically. The
    // first result goes up at once rather than on the next 10s heartbeat.
    this._refreshRuntimes().then(() => this._nodeHeartbeat()).catch(() => {});
    this._runtimesInterval = setInterval(() => this._refreshRuntimes(), 120000);

    // Smoke-test configured agent types periodically (each probe spends one
    // tiny model call, so: only types with agents, only when the last result
    // is a day old, and a few minutes after startup so install/login churn
    // settles first). Persisted results keep restarts from re-spending calls.
    // Hourly per-agent sweep, but what it tests depends on the last result
    // (probeMaxAge): a passing agent once a day, a failing one sooner so a
    // fixed key clears within the hour. Create/reconfigure probe immediately,
    // so the sweep only tops up agents whose last result has aged out.
    const PROBE_MAX_AGE_MS = 3600 * 1000;
    this._probeStartupTimer = setTimeout(
      () => this._probeConfiguredAgents(PROBE_MAX_AGE_MS).catch(() => {}),
      3 * 60 * 1000,
    );
    this._probeInterval = setInterval(
      () => this._probeConfiguredAgents(PROBE_MAX_AGE_MS).catch(() => {}),
      3600 * 1000,
    );

    // What each signed-in agent's account is offered, for the workspace's
    // model picker. Asking costs a CLI start and no model call. The pass is
    // frequent so an agent added on the device is picked up soon; it only
    // asks for a list that is missing or an hour old.
    this._cliModelsStartupTimer = setTimeout(
      () => this._refreshCliModels().catch(() => {}),
      20 * 1000,
    );
    this._cliModelsInterval = setInterval(
      () => this._refreshCliModels().catch(() => {}),
      10 * 60 * 1000,
    );

    // Watch config file for hot-reload
    this._watchConfig();

    this._writeStatus();
    this._cachedAgentNames = new Set(agents.map(a => a.name));
    this._cachedAgentConfigs = {};
    for (const a of agents) this._cachedAgentConfigs[a.name] = this._agentConfigFingerprint(a);
    this._log(`Daemon started with ${agents.length} agent(s)`);

    // Block until shutdown
    await new Promise((resolve) => {
      this._shutdownResolve = resolve;
    });
  }

  /**
   * Gracefully stop all agents and exit.
   */
  async stop() {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    this._browserLogins?.close();
    this._log('Shutting down...');

    if (this._statusInterval) clearInterval(this._statusInterval);
    if (this._cmdInterval) clearInterval(this._cmdInterval);
    if (this._nodeHeartbeatInterval) clearInterval(this._nodeHeartbeatInterval);
    if (this._credReconcileInterval) clearInterval(this._credReconcileInterval);
    if (this._runtimesInterval) clearInterval(this._runtimesInterval);
    if (this._displayNameInterval) clearInterval(this._displayNameInterval);
    if (this._probeStartupTimer) clearTimeout(this._probeStartupTimer);
    if (this._probeInterval) clearInterval(this._probeInterval);
    if (this._cliModelsStartupTimer) clearTimeout(this._cliModelsStartupTimer);
    if (this._cliModelsInterval) clearInterval(this._cliModelsInterval);
    if (this._configWatcher) { try { this._configWatcher.close(); } catch {} }

    // Kill all child processes
    const kills = Object.keys(this._processes).map((name) =>
      this._killAgent(name, 5000)
    );
    await Promise.all(kills);

    // A daemon that stepped down leaves both files alone: they describe the
    // daemon that took over.
    if (!this._superseded) {
      this._writeStatus();
      this._cleanupPid();
    }
    this._log('Daemon stopped');
    if (this._logWriter) await this._logWriter.flush();

    if (this._shutdownResolve) this._shutdownResolve();
  }

  /**
   * Stop a single agent by name.
   */
  async stopAgent(agentName) {
    this._stoppedAgents.add(agentName);
    // Its launch record no longer describes a running agent (stopped, or
    // removed from the config); a restart or reload records a new one.
    delete this._launchedAs[agentName];
    // Mark state as stopped immediately
    if (this._processes[agentName]) {
      this._processes[agentName].state = 'stopped';
    }
    this._writeStatus();
    // Stop the adapter directly if running
    if (this._adapters && this._adapters[agentName]) {
      this._adapters[agentName].stop();
    }
    await this._killAgent(agentName, 5000);
    // Wait for adapter loop to actually exit
    for (let i = 0; i < 10; i++) {
      if (!this._adapters || !this._adapters[agentName]) break;
      await new Promise(r => setTimeout(r, 500));
    }
    // Force-clear the adapter slot if it's still hanging. Without this,
    // a hung adapter.run() promise prevents the slot from ever being
    // released, and subsequent start/restart commands see "already running".
    if (this._adapters && this._adapters[agentName]) {
      this._log(`WARNING: ${agentName} adapter did not exit after stop — force-releasing slot`, 'warn');
      try { this._adapters[agentName].stop(); } catch {}
      delete this._adapters[agentName];
    }
    this._writeStatus();
  }

  /**
   * Clear a removed agent's session maps and cursor once it has stopped.
   * Removal clears them too (AgentConnector.removeAgent), but the launcher's
   * stop only queues a command, and a reply still running then writes its
   * session map or cursor back.
   *
   * Skipped when an agent of the same name is running by now: it was added
   * again and started while the old one stopped, and what is there is its
   * own. Until a new one starts, only the old run can have written there.
   */
  _forgetRemovedAgent(name, remaining) {
    try {
      if (this._isAgentRunning(name)) {
        this._log(`Reload: '${name}' was added again and is running; its session/cursor files are left alone`);
        return;
      }
      const { forgetAgentLocalState } = require('./agent-local-state');
      const keep = remaining.map((a) => ({ name: a.name, type: a.type }));
      const { removed, failed, unreadable, leftAlone } = forgetAgentLocalState(name, { keep, root: this.config.configDir });
      if (removed.length) this._log(`Reload: cleared ${removed.length} session/cursor file(s) of removed agent '${name}'`);
      if (failed.length) this._log(`Reload: could not delete ${failed.map((f) => `${f.path} (${f.code})`).join(', ')} (in use?)`, 'warn');
      if (unreadable.length) this._log(`Reload: could not read ${unreadable.map((d) => `${d.path} (${d.code})`).join(', ')}; files of '${name}' there may be left`, 'warn');
      if (leftAlone.length) this._log(`Reload: left ${leftAlone.join(', ')} alone (not a session/cursor file)`);
    } catch {}
  }

  /**
   * Start an agent unless it is already running.
   *
   * 'start' must be idempotent. The launcher sends start:<name> right after
   * (re)spawning the daemon, but the daemon's own start() already launched
   * every configured agent. A blind restart here tears down the just-joined
   * workspace session and re-joins as the same agent; the server revokes the
   * first session and the agent then stops the moment it next touches the
   * workspace (e.g. the first user message → "thinking..." status). Only
   * (re)launch when it isn't running.
   */
  async _startAgentIfIdle(agentName) {
    const running =
      (this._adapters && this._adapters[agentName]) ||
      ['running', 'starting'].includes(
        this._processes[agentName] && this._processes[agentName].state
      );
    if (running) {
      this._log(`Command: start ${agentName} — already running, skipping`);
      return;
    }
    this._log(`Command: start ${agentName}`);
    await this.restartAgent(agentName);
  }

  /**
   * Rebind an agent to another workspace on the same server and restart it
   * there (OpenAgents Share: a shared conversation was added to one of the
   * person's workspaces). The restart runs after the adapter's control
   * handler returns, so the adapter isn't waiting on its own shutdown.
   */
  _relocateAgent(agentName, target) {
    const current = this.config.getAgent(agentName);
    const networks = this.config.getNetworks ? this.config.getNetworks() : [];
    const old = current && networks.find((n) => n.slug === current.network || n.id === current.network);
    if (old && old.endpoint && target.endpoint && old.endpoint !== target.endpoint) {
      this._log(`relocate ${agentName}: refused, different server (${target.endpoint})`, 'error');
      return;
    }
    this.config.addNetwork({ id: target.workspaceId, slug: target.slug, name: target.name,
      endpoint: target.endpoint || (old && old.endpoint), token: target.token });
    this.config.setAgentNetwork(agentName, target.slug);
    this._log(`relocate ${agentName}: now in workspace ${target.slug}`);
    setTimeout(() => { this.restartAgent(agentName).catch((e) => this._log(`relocate restart failed: ${e.message}`, 'error')); }, 0);
  }

  /**
   * Restart a single agent by name.
   */
  async restartAgent(agentName) {
    const requestedAt = ++this._lifecycleSeq;
    return this._exclusive(() => this._restartAgentUnsafe(agentName, requestedAt));
  }

  async _restartAgentUnsafe(agentName, requestedAt) {
    // A reload or another restart that ran while this restart waited already
    // relaunched the agent on the config it would launch now (`agn connect`
    // and reconfigure both write daemon.yaml and restart, and the watch may
    // get there first; two restarts can also queue up back to back).
    // Restarting again would kill the run it has just picked up.
    // The whole config is compared, not the reload's fingerprint: that one
    // leaves out path and node_id, which a restart must still pick up.
    const launched = this._launchedAs[agentName];
    if (launched && launched.seq > requestedAt && this._isAgentRunning(agentName)) {
      this.config.load();
      const agent = this.config.getAgent(agentName);
      if (agent && JSON.stringify(agent) === launched.config) {
        this._log(`Restart ${agentName}: already relaunched on this config, skipping`);
        return;
      }
    }

    // Set state to 'starting' immediately so UI never sees 'stopped' during restart
    if (this._processes[agentName]) {
      this._processes[agentName].state = 'starting';
      this._writeStatus();
    }

    await this.stopAgent(agentName);

    // stopAgent only waits 5s for `_adapters[name]` to disappear, but
    // graceful adapter shutdown can take longer (control-poller cleanup,
    // disconnect, in-flight CLI subprocess kill). If the adapter is still
    // there when we reach _launchAgent, the duplicate-launch guard bails
    // and the agent stays stuck in 'stopped'. Wait up to 20s so the
    // launch sees a clean slate.
    for (let i = 0; i < 40; i++) {
      if (!this._adapters || !this._adapters[agentName]) break;
      await new Promise(r => setTimeout(r, 500));
    }

    this._stoppedAgents.delete(agentName);

    // Reload config in case it changed
    this.config.load();

    const agent = this.config.getAgent(agentName);
    if (agent) {
      this._launchAgent(agent);
      this._noteLaunch(agent);
      // The reload's record of this agent is now what it runs on. Left
      // stale, the config-watch reload that follows the same write (`agn
      // connect` saves the workspace AND sends restart:<name>) found it
      // "changed" and restarted the agent again about a second after it came
      // online — killing the first message it had already picked up.
      if (this._cachedAgentNames) this._cachedAgentNames.add(agentName);
      if (this._cachedAgentConfigs) this._cachedAgentConfigs[agentName] = this._agentConfigFingerprint(agent);
      this._writeStatus();
    }
  }

  /**
   * Get current status of all agents.
   */
  getStatus() {
    const result = {};
    for (const [name, info] of Object.entries(this._processes)) {
      result[name] = {
        state: info.state,
        type: info.type || 'unknown',
        network: info.network || '(local)',
        restarts: info.restarts,
        started_at: info.startedAt || null,
        last_error: info.lastError || null,
        error_reason: info.errorReason || null,
      };
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Daemonize — launch as background process
  // ---------------------------------------------------------------------------

  /**
   * Launch the daemon as a background process.
   * The parent process prints info and exits; the child runs `start()`.
   * @param {string[]} foregroundArgs - CLI args for the foreground child process
   */
  static daemonize(configDir, foregroundArgs, execPath) {
    const logFile = path.join(configDir, 'daemon.log');
    const pidFile = path.join(configDir, 'daemon.pid');
    const bin = execPath || process.execPath;

    fs.mkdirSync(configDir, { recursive: true });

    // Refuse to start if an existing daemon is already running.
    // Without this check, repeated `agn up` invocations would spawn
    // multiple daemons that each process the same message → duplicate
    // bot replies. Check BOTH the pid file and the status file (a live daemon
    // rewrites the latter every 5s with its own pid): a clobbered/stale pid
    // file must not let a duplicate slip past this guard.
    const existingPid = Daemon.runningDaemonPid(configDir);
    if (existingPid) {
      console.error(`Daemon already running (PID ${existingPid}).`);
      console.error(`Run 'agn down' first, or 'agn status' to check.`);
      process.exit(1);
    }
    // A daemon on this computer that this process can't see (we run inside an
    // app's sandbox) already runs the agents: a second one would take them
    // over and then die with the sandbox.
    const hiddenPid = Daemon.foreignDaemonPidSync(configDir);
    if (hiddenPid) {
      console.error(`Daemon already running on this computer, outside this sandbox (PID ${hiddenPid}); using it.`);
      return null;
    }
    // Stale pid file — clean up before spawning fresh
    if (Daemon._readPid(pidFile)) {
      try { fs.unlinkSync(pidFile); } catch {}
    }

    const logFd = fs.openSync(logFile, 'a');

    // Build env with enhanced PATH (ensures node/npm are findable). Started
    // from inside an agent's chat (`agn join`), the daemon must not carry
    // that chat's session variables on to the agents it spawns.
    const env = getEnhancedEnv(hostFreeEnv(process.env));
    // Ensure the directory containing the node binary is on PATH
    const nodeBinDir = path.dirname(bin);
    if (env.PATH && !env.PATH.includes(nodeBinDir)) {
      env.PATH = nodeBinDir + path.delimiter + env.PATH;
    }

    const opts = {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env,
      cwd: configDir,
    };
    if (IS_WINDOWS) opts.windowsHide = true;

    const proc = spawn(bin, foregroundArgs, opts);
    proc.unref();
    fs.writeFileSync(pidFile, String(proc.pid), 'utf-8');

    // Give child a moment to start before closing the log fd
    setTimeout(() => {
      try { fs.closeSync(logFd); } catch {}
    }, 1000);

    console.log(`Daemon started (PID ${proc.pid})`);
    console.log(`Logs: ${logFile}`);
    console.log('Stop: agn down');
  }

  /**
   * Stop a running daemon by reading PID file and sending signal.
   * @returns {boolean} true if stopped
   */
  static stopDaemon(configDir) {
    const pidFile = path.join(configDir, 'daemon.pid');
    const statusFile = path.join(configDir, 'daemon.status.json');

    // Resolve the REAL running daemon(s) from BOTH the pid file and the status
    // file. A live daemon rewrites the status file every 5s with its own pid,
    // so when the pid file is stale/clobbered the status file is the only
    // record of the actual process. The old code trusted only the pid file:
    // `agn down` would signal a dead pid, delete the files, report "Daemon
    // stopped", and leave the real daemon orphaned — which then blocked every
    // subsequent `agn up` ("already running") and kept its agents wedged.
    const pids = Daemon._liveDaemonPids(configDir);

    // SIGTERM every distinct live pid.
    for (const pid of pids) {
      try {
        if (IS_WINDOWS) {
          execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', timeout: 5000 });
        } else {
          process.kill(pid, 'SIGTERM');
        }
      } catch {}
    }

    // Wait briefly, then SIGKILL any survivor that ignored SIGTERM (this is
    // what today's zombie required — a foreground daemon that didn't exit on
    // SIGTERM).
    for (const pid of pids) {
      let alive = Daemon._isAlive(pid);
      for (let i = 0; alive && i < 5; i++) {
        execSync(IS_WINDOWS ? 'ping -n 2 127.0.0.1 >nul' : 'sleep 0.5', {
          stdio: 'ignore', timeout: 5000,
        });
        alive = Daemon._isAlive(pid);
      }
      if (alive) {
        try {
          if (IS_WINDOWS) {
            execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', timeout: 5000 });
          } else {
            process.kill(pid, 'SIGKILL');
          }
        } catch {}
      }
    }

    // Always clear BOTH sources of truth so a fresh `agn up` starts clean.
    try { fs.unlinkSync(pidFile); } catch {}
    try { fs.unlinkSync(statusFile); } catch {}

    return pids.length > 0;
  }

  /**
   * Read daemon PID, returning null if not running.
   */
  static readDaemonPid(configDir) {
    const pidFile = path.join(configDir, 'daemon.pid');
    const statusFile = path.join(configDir, 'daemon.status.json');
    const pid = Daemon._readPid(pidFile);
    if (pid && Daemon._isAlive(pid)) return pid;

    // pid file missing or stale — fall back to the status file so `agn status`
    // reports the SAME live daemon the `agn up` singleton guard detects.
    // Otherwise status says "not running" (dead pid file) while up refuses
    // ("already running", from the status file) — the exact contradiction that
    // hid today's orphaned daemon.
    const live = Daemon.runningDaemonPid(configDir);
    if (live) return live;

    // Not when the files may belong to a daemon this process can't see (an
    // app sandbox): removing them made that daemon give up its agents.
    if (Daemon._hiddenDaemonStatus(configDir)) return null;
    Daemon._cleanupStaleDaemonFiles(pidFile, statusFile);
    return null;
  }

  // ---------------------------------------------------------------------------
  // Internal — agent launch
  // ---------------------------------------------------------------------------

  /**
   * The workspace record an agent joins with. The device pairing (node.json)
   * is the authoritative credential — it is refreshed by every re-pair —
   * with the saved network entry (daemon.yaml) as the manual-connection
   * fallback. Fields from the network entry win for display (name), the
   * pairing wins for credentials (token/endpoint).
   */
  _resolveAgentNetwork(ref, nodeId) {
    const network =
      this.config.getNetworks().find((n) => n.slug === ref || n.id === ref) ||
      null;
    let pairing = null;
    try {
      const candidates = require('./node-config').listPairings()
        .filter((p) => p.workspace_slug === ref || p.workspace_id === ref);
      pairing = candidates.find((p) => !nodeId || p.node_id === nodeId) || null;
      if ((nodeId && !pairing) || (!nodeId && candidates.length > 1)) {
        return { ...(network || {}), token: null };
      }
    } catch {}
    if (!network && !pairing) return null;
    return {
      id: (network && network.id) || (pairing && pairing.workspace_id) || null,
      slug: (network && network.slug) || (pairing && pairing.workspace_slug) || ref,
      name:
        (network && network.name) || (pairing && pairing.workspace_name) || ref,
      endpoint:
        (pairing && pairing.endpoint) || (network && network.endpoint) || null,
      token: (pairing && pairing.token) || (network && network.token) || null,
    };
  }

  _launchAgent(agentCfg) {
    const name = agentCfg.name;
    const type = agentCfg.type || 'openclaw';

    // Prevent duplicate launches — if an adapter is already running, skip
    if (this._adapters && this._adapters[name]) {
      this._log(`${name} already running, skipping duplicate launch`);
      return;
    }

    this._stoppedAgents.delete(name);

    const info = {
      type,
      network: agentCfg.network || '(local)',
      state: 'starting',
      restarts: 0,
      startedAt: null,
      lastError: null,
      // Structured failure reason (health-status REASON) paired with lastError,
      // so the UI/TUI can classify "why" without parsing the message.
      errorReason: null,
      proc: null,
      _backoff: 2,
    };
    this._processes[name] = info;

    // Workspace-connected agents use the adapter loop (poll + CLI per message).
    // Local-only agents use the spawn loop (long-running child process).
    const network = agentCfg.network
      ? this._resolveAgentNetwork(agentCfg.network, agentCfg.node_id)
      : null;

    if (network && !network.token) {
      // A known workspace with no credential anywhere: the device was
      // unpaired (or a future token-free entry has no pairing behind it).
      // Say so instead of letting the join fail with a bare 401.
      info.state = 'error';
      info.network = agentCfg.network;
      info.lastError =
        'workspace credentials missing — re-pair this device with the workspace';
      this._writeStatus();
      this._log(
        `${name} cannot join '${agentCfg.network}': no pairing and no saved token — re-pair the device`
      );
    } else if (network) {
      // Remember which credential this adapter runs with, so the rotation
      // watch can restart it when a re-pair hands the workspace a new token.
      info.networkRef = agentCfg.network;
      info.connectionId = agentCfg.node_id;
      info.credentialToken = network.token;
      this._adapterLoop(name, agentCfg, info, network);
    } else {
      // No workspace connected — agent is running locally
      info.state = 'running';
      info.network = '(local)';
      this._writeStatus();
      this._log(`${name} running (local only, no workspace connected)`);
    }
  }

  async _spawnLoop(name, agentCfg, info) {
    const cmd = this._getLaunchCommand(agentCfg);
    if (!cmd) {
      info.state = 'running';
      info.startedAt = new Date().toISOString();
      this._log(`${name} registered (no launch command for ${agentCfg.type})`);
      return;
    }

    const env = this._buildAgentEnv(agentCfg);
    const cwd = resolveAgentWorkdir(agentCfg.path) || undefined;

    while (!this._shuttingDown && !this._stoppedAgents.has(name)) {
      try {
        info.state = 'starting';
        this._writeStatus();

        this._log(`${name} launching: ${cmd.join(' ')}`);
        const proc = this._spawnAgent(cmd, { env, cwd });
        info.proc = proc;
        info.state = 'running';
        info.startedAt = new Date().toISOString();
        this._writeStatus();
        this._log(`${name} running (PID ${proc.pid})`);

        // Stream output to log
        if (proc.stdout) {
          proc.stdout.on('data', (chunk) => {
            const lines = chunk.toString().split('\n').filter(Boolean);
            for (const line of lines) {
              this._log(`[${name}] ${line}`);
            }
          });
        }

        const exitCode = await new Promise((resolve) => {
          proc.on('exit', (code) => resolve(code));
          proc.on('error', (err) => {
            this._log(`${name} spawn error: ${err.message}`, 'error');
            resolve(1);
          });
        });

        info.proc = null;

        if (this._stoppedAgents.has(name)) {
          this._log(`${name} was stopped, not restarting`);
          break;
        }

        if (exitCode === 0) {
          this._log(`${name} exited cleanly`);
          break;
        }

        throw new Error(`Process exited with code ${exitCode}`);
      } catch (err) {
        if (this._stoppedAgents.has(name) || this._shuttingDown) break;

        info.restarts++;
        info.state = 'error';
        info.lastError = (err.message || String(err)).slice(0, 200);
        this._writeStatus();

        if (info.restarts >= 10) {
          this._log(`${name} crashed ${info.restarts} times, giving up. Fix the issue and restart manually.`, 'error');
          info.state = 'stopped';
          this._writeStatus();
          break;
        }

        this._log(`${name} crashed: ${info.lastError}, restarting in ${info._backoff}s (attempt ${info.restarts})`, 'warn');
        await this._sleep(info._backoff * 1000);
        info._backoff = Math.min(info._backoff * 2, 60);
      }
    }

    info.state = 'stopped';
    this._writeStatus();
  }

  // ---------------------------------------------------------------------------
  // Internal — adapter loop (workspace-connected agents)
  // ---------------------------------------------------------------------------

  /**
   * Apply a live status update reported by a running adapter (join/heartbeat
   * health). A genuine failure reason → state 'error' + redacted last_error so
   * the Agents list / TUI show the real cause; a null reason → recovered, clear
   * the error. Ignored once the agent is stopping (a user stop must win).
   */
  _applyAdapterStatus(name, info, update) {
    if (!update || this._shuttingDown || this._stoppedAgents.has(name)) return;
    const { isErrorReason, redactDiagnostic } = require('./adapters/health-status');
    const reason = update.reason || null;
    if (reason && isErrorReason(reason)) {
      info.state = 'error';
      info.errorReason = reason;
      info.lastError = redactDiagnostic(update.message || reason);
    } else {
      // Recovered / healthy again — clear any prior connectivity error.
      if (info.state === 'error') info.state = 'running';
      info.errorReason = null;
      info.lastError = null;
    }
    this._writeStatus();
  }

  /**
   * Put a runtime the adapter can run in place of one it refused, then ask the
   * adapter again. Used for a pinned agent found on the wrong version (DeepSeek
   * Harness, whose adapter accepts exactly one preview): the registry's install
   * command already names the supported version and installs it into the
   * managed prefix, which the adapter prefers. Doing it here instead of
   * reporting the mismatch is what keeps a stale install — an old global copy,
   * or one the launcher placed before the pin moved — from surfacing as an
   * error the user has to fix by hand.
   *
   * One install per agent type at a time, shared by every agent of that type
   * starting together. Returns the new preflight result, or null when the
   * install failed and the original reason should stand.
   */
  async _repairRuntime(name, agentType, adapter, info, pf) {
    this._log(`${name} preflight: ${pf.message} — installing the supported version`, 'warn');
    info.state = 'starting';
    info.lastError = null;
    info.errorReason = null;
    this._writeStatus();

    let job = this._runtimeRepairs.get(agentType);
    if (!job) {
      const { Installer } = require('./installer');
      const installer = new Installer(this.registry, this.config.configDir);
      job = installer.installStreaming(agentType, () => {})
        .then(() => true, (e) => {
          this._log(`${agentType} reinstall failed: ${redactDiagnostic(String(e && e.message || e)).slice(0, 500)}`, 'error');
          return false;
        })
        .finally(() => this._runtimeRepairs.delete(agentType));
      this._runtimeRepairs.set(agentType, job);
    }
    if (!(await job)) return null;

    if (typeof adapter.forgetRuntime === 'function') adapter.forgetRuntime();
    const next = await adapter.preflight();
    if (next && next.ok !== false) {
      this._log(`${name}: supported ${agentType} runtime installed`);
      this._reprobeAfterRepair(agentType);
    }
    return next;
  }

  /**
   * Update a runtime the launcher installed when the adapter reports it is
   * older than the version the registry now pins, without stopping the agent.
   * Unlike _repairRuntime the old version still works, so the agent starts at
   * once; its messages wait for the update (holdForRuntimeUpgrade) and then
   * run on the new version, and a failed update leaves the old one in place.
   *
   * OpenCode's free models stopped answering OpenCode 1.17.x ("Unexpected
   * server error"), and only new installs got the version the pin moved to
   * (daily errors dashboard, 2026-12-07). One update per agent type at a time;
   * agents of that type starting meanwhile wait for it before their preflight
   * (_adapterLoop), and so do connection tests (_probeAgent). After a failure
   * a later start tries again, at most once an hour.
   */
  /** An update's job, or the start-wait deadline, whichever comes first. */
  async _waitForRuntimeUpdate(job) {
    let timer;
    await Promise.race([job, new Promise((r) => { timer = setTimeout(r, RUNTIME_UPDATE_START_WAIT_MS); })]);
    clearTimeout(timer);
  }

  _upgradeRuntimeInBackground(name, agentType, adapter) {
    // An agent starting while the update runs waits for it whatever its own
    // check says: the CLI it would ask its version is the one being replaced.
    let running = this._runtimeUpgrades.get(agentType);
    if (!running) {
      let wanted = null;
      try { wanted = typeof adapter.runtimeUpgrade === 'function' ? adapter.runtimeUpgrade() : null; } catch {}
      if (!wanted) return null;
      // A failed update (offline at boot, a file in use on Windows) is tried
      // again by a later start, not on every one.
      const failedAt = this._runtimeUpgradeFailedAt.get(agentType);
      if (failedAt && Date.now() - failedAt < RUNTIME_UPDATE_RETRY_MS) return null;
      this._log(`${name}: ${agentType} ${wanted.from} is older than ${wanted.to}; updating it in the background`);
      const { Installer } = require('./installer');
      const installer = new Installer(this.registry, this.config.configDir);
      const job = installer.installStreaming(agentType, () => {})
        .then(() => {
          this._runtimeUpgradeFailedAt.delete(agentType);
          this._log(`${agentType} updated to ${wanted.to}`);
          this._reprobeAfterRepair(agentType, (p) => REPROBE_AFTER_UPDATE.has(p.code));
          return true;
        }, (e) => {
          this._runtimeUpgradeFailedAt.set(agentType, Date.now());
          this._log(`${agentType} update failed, keeping ${wanted.from}: ${redactDiagnostic(String(e && e.message || e)).slice(0, 500)}`, 'warn');
          return false;
        })
        .finally(() => this._runtimeUpgrades.delete(agentType));
      running = { job, wanted };
      this._runtimeUpgrades.set(agentType, running);
    }
    if (typeof adapter.holdForRuntimeUpgrade === 'function') adapter.holdForRuntimeUpgrade(running.job, running.wanted);
    return running.job;
  }

  async _adapterLoop(name, agentCfg, info, network) {
    const { createAdapter } = require('./adapters');
    const { skillsToDisabledModules } = require('./skill-catalog');
    const { redactDiagnostic } = require('./adapters/health-status');
    const agentType = agentCfg.type || 'openclaw';
    const endpoint = network.endpoint || 'https://workspace-endpoint.openagents.org';

    let adapter;
    try {
      adapter = createAdapter(agentType, {
        // Networks created via the launcher can be persisted with id: null
        // (the workspace service returns only a slug). The server identifies
        // a workspace by its slug — the same value the web UI uses in its URL —
        // so fall back to it. Joining with a null id makes every poll/heartbeat
        // fail "Network not found", which spins the adapter in an error loop.
        workspaceId: network.id || network.slug,
        channelName: 'general',
        token: network.token,
        agentName: name,
        endpoint,
        agentType,
        configDir: this.config.configDir,
        openclawAgentId: agentCfg.openclaw_agent_id || 'main',
        disabledModules: skillsToDisabledModules(agentCfg.skills),
        agentEnv: this._buildAgentEnv(agentCfg),
        // Always give the agent a real, writable working directory. Without an
        // explicit `path`, adapters used to fall back to process.cwd(), which on
        // a packaged Windows launcher is C:\WINDOWS\system32 — so writing
        // .claude/skills there failed with EPERM. Root it under ~/.openagents.
        // resolveAgentWorkdir: an agent saved with a relative path (older
        // launchers stored the web form's text verbatim) runs from the home
        // directory instead of failing on every write.
        workingDir: resolveAgentWorkdir(agentCfg.path) || defaultAgentWorkdir(name),
        toolMode: agentCfg.tool_mode || 'skills',
        // The conversation `agn join` created this agent from (Claude Code).
        seedSession: agentCfg.seed_session || null,
        // Live runtime/connectivity status → daemon.status.json (Agents list/TUI).
        onStatus: (update) => this._applyAdapterStatus(name, info, update),
        onRelocate: (target) => this._relocateAgent(name, target),
        logSink: (level, msg) => this._logAs(`adapter [${name}]`, level, msg),
      });
    } catch (e) {
      // A construction failure (e.g. unknown agent type in this core) is a hard
      // error with a real cause — surface it (redacted), do not pretend stopped.
      info.state = 'error';
      info.errorReason = 'adapter_crashed';
      info.lastError = redactDiagnostic(e.message || String(e));
      this._log(`${name} failed to create ${agentType} adapter: ${info.lastError}`, 'error');
      this._writeStatus();
      return;
    }

    // Preflight: when the agent's runtime binary is genuinely missing, surface a
    // precise reason ('runtime_missing') and DO NOT join the workspace — there is
    // no point spinning a join/poll loop that can never run the CLI. Adapters
    // that don't override preflight() always pass.
    // Every await in the preflight below is a window in which the user can
    // press Stop or Restart. Stop leaves nothing for stopAgent to stop yet,
    // and Restart launches a second loop with a fresh `info`, so this start
    // checks it is still the current one before going on — otherwise a
    // stopped agent ran once anyway, and a restarted one ran twice.
    const superseded = () => this._shuttingDown
      || this._stoppedAgents.has(name)
      || this._processes[name] !== info;
    // An update of this type's CLI under way (_upgradeRuntimeInBackground):
    // preflight would ask the half-replaced CLI its version, and could take
    // it for missing or start a second install into the same folder.
    const updating = this._runtimeUpgrades.get(agentType);
    if (updating) {
      await this._waitForRuntimeUpdate(updating.job);
      if (superseded()) return;
    }
    try {
      // Awaited: most adapters answer synchronously, but DeepSeek's check of a
      // newer harness preview runs a child process and must not block the
      // daemon that every other agent on the device shares.
      let pf =
        typeof adapter.preflight === 'function' ? await adapter.preflight() : null;
      if (superseded()) return;
      if (pf && pf.ok === false && pf.repairable) {
        pf = (await this._repairRuntime(name, agentType, adapter, info, pf)) || pf;
        if (superseded()) return;
      }
      if (pf && pf.ok === false) {
        info.state = 'error';
        info.errorReason = pf.reason || 'runtime_missing';
        info.lastError = redactDiagnostic(pf.message || 'runtime not available');
        this._writeStatus();
        this._log(`${name} preflight failed (${info.errorReason}): ${info.lastError}`, 'warn');
        return;
      }
    } catch (e) {
      this._log(`${name} preflight error (ignored, continuing): ${e.message}`, 'warn');
    }
    // Again here, for a preflight that threw: the catch above continues.
    if (superseded()) return;
    this._upgradeRuntimeInBackground(name, agentType, adapter);

    // Store adapter reference for stop and duplicate detection
    this._adapters[name] = adapter;
    adapter.onReplyCompleted = () => this._noteAgentReplied(name);

    info.state = 'running';
    info.startedAt = new Date().toISOString();
    info.lastError = null;
    info.errorReason = null;
    this._writeStatus();
    this._log(`${name} adapter online → ${network.slug} (type: ${agentType})`);

    try {
      // Run adapter poll loop — stops when adapter.stop() is called
      // or when the daemon shuts down
      const checkStop = setInterval(() => {
        if (this._shuttingDown || this._stoppedAgents.has(name)) {
          adapter.stop();
          clearInterval(checkStop);
        }
      }, 1000);

      await adapter.run();
      clearInterval(checkStop);
    } catch (e) {
      info.errorReason = info.errorReason || 'adapter_crashed';
      info.lastError = redactDiagnostic((e.message || String(e)).slice(0, 200));
      this._log(`${name} adapter error: ${info.lastError}`, 'error');
    }

    // A forced stop can outlive its slot. Never remove a replacement adapter.
    if (this._adapters[name] === adapter) delete this._adapters[name];

    // Final state: a clean stop (user stop / daemon shutdown) is NEVER an error.
    // A terminal failure recorded by the adapter (join/heartbeat/session-revoked)
    // or a crash surfaces as 'error' with its classified, redacted reason.
    const userStopped =
      this._shuttingDown ||
      this._stoppedAgents.has(name) ||
      (typeof adapter.wasStopRequested === 'function' && adapter.wasStopRequested());
    if (userStopped) {
      info.state = 'stopped';
      info.lastError = null;
      info.errorReason = null;
    } else {
      const exit =
        (typeof adapter.getExitInfo === 'function' && adapter.getExitInfo()) ||
        null;
      if (exit && exit.reason) {
        info.state = 'error';
        info.errorReason = exit.reason;
        info.lastError = redactDiagnostic(exit.message || exit.reason);
      } else if (info.errorReason) {
        // A crash, or a live error report that never recovered — keep it visible.
        info.state = 'error';
      } else {
        info.state = 'stopped';
      }
    }
    this._writeStatus();
    this._log(`${name} adapter stopped (state: ${info.state})`);
  }

  // NOTE: Adapter-specific message handling (openclaw, claude, codex)
  // has been moved to src/adapters/. The daemon delegates via createAdapter().

  _resolveAgentBinary(agentCfg) {
    const entry = this.registry.getEntry(agentCfg.type);
    let binary = (entry && entry.install && entry.install.binary);
    if (!binary) {
      const knownBinaries = {
        openclaw: 'openclaw', claude: 'claude', codex: 'codex',
        aider: 'aider', goose: 'goose', gemini: 'gemini',
      };
      binary = knownBinaries[agentCfg.type];
    }
    return binary || null;
  }

  // ---------------------------------------------------------------------------
  // Internal — spawn loop (local-only agents)
  // ---------------------------------------------------------------------------

  _spawnAgent(cmd, opts) {
    const [binary, ...args] = cmd;
    const spawnOpts = {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: getEnhancedEnv(opts.env),
      cwd: opts.cwd,
      // Windows: cmd.exe would otherwise open a console window per agent (the
      // daemon has none to inherit) and leave it up for the agent's lifetime.
      windowsHide: true,
    };

    if (IS_WINDOWS) {
      // On Windows, always use shell so .cmd/.ps1 shims on PATH are found
      // Use cmd /c with chcp 65001 to force UTF-8 output (fixes GBK garbled text)
      spawnOpts.shell = true;
    }

    const proc = spawn(binary, args, spawnOpts);

    // Force UTF-8 decoding on stdout/stderr
    if (proc.stdout) proc.stdout.setEncoding('utf-8');
    if (proc.stderr) proc.stderr.setEncoding('utf-8');

    // Merge stderr into stdout handler
    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        if (proc.stdout) proc.stdout.emit('data', chunk);
      });
    }

    return proc;
  }

  _getLaunchCommand(agentCfg) {
    const binary = this._resolveAgentBinary(agentCfg);
    if (!binary) return null;

    const entry = this.registry.getEntry(agentCfg.type);
    const args = [];

    // Add launch args from registry
    if (entry && entry.launch && entry.launch.args) {
      for (const arg of entry.launch.args) {
        args.push(arg.replace(/\{agent_name\}/g, agentCfg.name));
      }
    }

    // Built-in launch profiles for local-only agents
    if (!args.length) {
      const type = agentCfg.type || '';
      if (type === 'claude') {
        args.push('--print');
      } else if (type === 'codex') {
        args.push('--quiet');
      }
    }

    return [binary, ...args];
  }

  _buildAgentEnv(agentCfg) {
    const type = agentCfg.type || 'openclaw';
    const merged = this.envManager.getForAgent(type, this.registry, agentCfg.env);
    // A signed-in agent drops every key, the launcher's own environment's too.
    const env = stripForCliLogin(type, { ...process.env, ...merged }, this.registry, agentCfg.env);
    return type === 'openclaw'
      ? require('./adapters/openclaw').instanceEnv(agentCfg.name, env, this.config.configDir)
      : env;
  }

  _agentConfigFingerprint(agentCfg) {
    return JSON.stringify({
      network: agentCfg.network || '',
      env: agentCfg.env || {},
    });
  }

  // ---------------------------------------------------------------------------
  // Internal — agent kill
  // ---------------------------------------------------------------------------

  async _killAgent(name, timeoutMs) {
    const info = this._processes[name];
    if (!info || !info.proc) {
      if (info) info.state = 'stopped';
      return;
    }

    const proc = info.proc;
    info.proc = null;

    // Try graceful termination
    try {
      if (IS_WINDOWS) {
        execSync(`taskkill /PID ${proc.pid}`, { stdio: 'ignore', timeout: 5000 });
      } else {
        proc.kill('SIGTERM');
      }
    } catch {}

    // Wait for exit
    const died = await Promise.race([
      new Promise((resolve) => proc.on('exit', () => resolve(true))),
      this._sleep(timeoutMs).then(() => false),
    ]);

    if (!died) {
      try {
        if (IS_WINDOWS) {
          execSync(`taskkill /F /PID ${proc.pid}`, { stdio: 'ignore', timeout: 5000 });
        } else {
          proc.kill('SIGKILL');
        }
      } catch {}
    }

    info.state = 'stopped';
  }

  // ---------------------------------------------------------------------------
  // Internal — status, commands, PID
  // ---------------------------------------------------------------------------

  _writeStatus() {
    try {
      const status = { agents: this.getStatus(), pid: process.pid };
      const boot = Daemon.bootId();
      if (boot) status.boot = boot;   // see foreignDaemonPid
      fs.writeFileSync(this.config.statusFile, JSON.stringify(status, null, 2), 'utf-8');
    } catch {}
  }

  _processCommands() {
    const cmdFile = this.config.cmdFile;
    try {
      if (!fs.existsSync(cmdFile)) return;
      const raw = fs.readFileSync(cmdFile, 'utf-8').trim();
      fs.unlinkSync(cmdFile);
      if (!raw) return;

      for (const line of raw.split('\n')) {
        const cmd = line.trim();
        if (cmd.startsWith('stop:')) {
          const agentName = cmd.slice(5).trim();
          this._log(`Command: stop ${agentName}`);
          this.stopAgent(agentName);
        } else if (cmd.startsWith('start:')) {
          this._startAgentIfIdle(cmd.slice(6).trim());
        } else if (cmd.startsWith('restart:')) {
          const agentName = cmd.slice(8).trim();
          this._log(`Command: restart ${agentName}`);
          this.restartAgent(agentName);
        } else if (cmd === 'reload') {
          this._log('Command: reload');
          this._reload();
        } else if (cmd === 'detect') {
          // The launcher just saw a sign-in finish (or a key saved): re-detect
          // and report, so the workspace doesn't keep "Needs login" until the
          // next 2-minute refresh. A run already in flight is joined.
          this._refreshRuntimes().then(() => this._nodeHeartbeat()).catch(() => {});
        } else if (cmd === 'heartbeat') {
          // A workspace page in the launcher just queued a command for this
          // device: heartbeat now so it is picked up, instead of on the next
          // 10s tick. Not logged — it carries nothing worth a line.
          this._nodeHeartbeat().catch(() => {});
        }
      }
    } catch {}
  }

  _watchConfig() {
    try {
      let debounce = null;
      this._configWatcher = fs.watch(this.config.configFile, () => {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => this._reload(), 1000);
      });
      this._configWatcher.on('error', () => {});
    } catch {}
  }

  async _reload() {
    // Serialize reloads. fs.watch, the 'reload' command, and SIGHUP can
    // all fire concurrently. Without a mutex, two _reload() calls in flight
    // may both observe the same stale `this._adapters[name]` entry between
    // stopAgent() and _launchAgent(), leaving a ghost adapter running
    // alongside the new one → duplicate bot replies per message.
    // restartAgent shares the same queue: a reload that compared against the
    // record before a restart updated it would restart the agent again.
    return this._exclusive(() => this._reloadUnsafe());
  }

  /** Run `fn` after every reload/restart queued before it has finished. */
  _exclusive(fn) {
    const run = this._lifecycleTail.then(fn, fn);
    this._lifecycleTail = run.catch(() => {});
    return run;
  }

  _noteLaunch(agent) {
    this._launchedAs[agent.name] = { seq: ++this._lifecycleSeq, config: JSON.stringify(agent) };
  }

  /** Same test as `start:` uses: an adapter, or a process starting/running. */
  _isAgentRunning(agentName) {
    return !!((this._adapters && this._adapters[agentName])
      || ['running', 'starting'].includes(
        this._processes[agentName] && this._processes[agentName].state
      ));
  }

  async _reloadUnsafe() {
    this._log('Reloading config...');
    const oldNames = this._cachedAgentNames || new Set();
    const oldConfigs = this._cachedAgentConfigs || {};
    // Re-read config from disk. A file that is missing, empty, cut short or
    // unreadable at this moment (a writer rewriting it in place, ESTALE on a
    // network home while another host replaces it) reads as "no agents":
    // taken at its word, every running agent would be stopped as removed and
    // its session maps and cursor deleted. Nothing is known about the config
    // then, so nothing changes; the next change or reload reads it again.
    const read = this.config.read();
    if (!read.ok) {
      this._log(`Reload skipped: ${read.error}. Running agents are kept; the next config change or reload tries again`, 'warn');
      return;
    }
    const newAgents = read.config.agents || [];
    const newNames = new Set(newAgents.map(a => a.name));
    const newConfigs = {};
    for (const a of newAgents) newConfigs[a.name] = this._agentConfigFingerprint(a);

    // Stop removed agents
    for (const name of oldNames) {
      if (!newNames.has(name)) {
        await this.stopAgent(name);
        this._log(`Reload: stopped removed agent '${name}'`);
        // Without the networks section the file may end early, and the
        // agents listed after the cut would look removed: stop them as
        // before, but delete nothing on that reading.
        if (read.complete) this._forgetRemovedAgent(name, newAgents);
        else this._log(`Reload: config has no networks section (cut short?); session/cursor files of '${name}' are left alone`, 'warn');
      }
    }

    // Start new agents or restart agents whose network changed
    for (const agent of newAgents) {
      if (!oldNames.has(agent.name)) {
        await this._ensureAdapterCleared(agent.name);
        this._launchAgent(agent);
        this._noteLaunch(agent);
        this._log(`Reload: started new agent '${agent.name}'`);
      } else if ((oldConfigs[agent.name] || '') !== newConfigs[agent.name]) {
        // Network or env config changed — restart agent
        await this.stopAgent(agent.name);
        this._stoppedAgents.delete(agent.name);
        await this._ensureAdapterCleared(agent.name);
        this._launchAgent(agent);
        this._noteLaunch(agent);
        this._log(`Reload: restarted '${agent.name}' (config changed)`);
      }
    }

    // A type's reported readiness is judged with its agents' env too (agn
    // runtimes), so adding an agent or saving a key on one changes what the
    // workspace should show. Report it now rather than on the 2-minute tick.
    const agentsChanged = newNames.size !== oldNames.size
      || [...newNames].some((n) => (oldConfigs[n] || '') !== newConfigs[n]);
    this._cachedAgentNames = newNames;
    this._cachedAgentConfigs = newConfigs;
    this._writeStatus();
    if (agentsChanged && this._runtimesInterval) {
      this._refreshRuntimes().then(() => this._nodeHeartbeat()).catch(() => {});
    }
  }

  /**
   * Wait until the old adapter (if any) has fully released its slot in
   * this._adapters before relaunching. stopAgent already waits up to 5s,
   * but on slow shutdowns that can be too short — and _launchAgent's
   * duplicate-check would then silently skip the relaunch, leaving the
   * OLD adapter running instead of starting the new one.
   */
  async _ensureAdapterCleared(name) {
    for (let i = 0; i < 20; i++) {
      if (!this._adapters || !this._adapters[name]) return;
      await this._sleep(500);
    }
    // Last resort: force-clear the slot so the new adapter can start.
    // The old adapter will exit on its next poll iteration since its
    // entry in _stoppedAgents triggers adapter.stop() via checkStop.
    if (this._adapters && this._adapters[name]) {
      this._log(`WARNING: adapter '${name}' did not clear after 10s — force-releasing slot to avoid duplicate`, 'warn');
      try { this._adapters[name].stop(); } catch {}
      delete this._adapters[name];
    }
  }

  _writePid() {
    try {
      fs.writeFileSync(this.config.pidFile, String(process.pid), 'utf-8');
    } catch {}
  }

  /**
   * Whether this daemon is still the one that runs the device's agents. Asked
   * on every status tick.
   *
   * The start-up guards (daemonize, `up --foreground`) keep a second daemon
   * from starting beside a healthy one, but they cannot help once one has
   * started anyway — and a daemon that is frozen (a stopped job, a suspended
   * machine) looks dead to them: it rewrites no status file, and a restart
   * that could not kill it still removes the pid file. Such a daemon woke up
   * seven hours after its replacement had started, took every message since
   * as new, started them all again and died mid-turn, leaving the threads on
   * "Working". So the pid file is the claim: a daemon that finds another
   * RUNNING daemon named there stops at once, before its agents handle
   * anything. A missing claim, or one naming a dead process, is restated.
   *
   * "Running" needs more than a live pid. Whoever starts a daemon writes its
   * pid at once (daemonize, the launcher), before that process has decided
   * whether it may run — the start-up guard can still turn it away a moment
   * later. Yielding to it would leave the device with no daemon at all. A
   * daemon that did start writes the status file with its own pid, at start
   * and every five seconds, so the claim counts once the status file names
   * the same process.
   */
  _stillOwnsDevice() {
    if (this._shuttingDown) return false;
    const owner = Daemon._readPid(this.config.pidFile);
    if (owner === process.pid) return true;
    if (owner && Daemon._isAlive(owner)) {
      if (this._statusFilePid() !== owner) return true; // not (yet) a running daemon
      this._yieldTo(owner);
      return false;
    }
    this._writePid();
    return true;
  }

  /** The pid in the status file, or null. */
  _statusFilePid() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.config.statusFile, 'utf-8'));
      return (raw && Number.isInteger(raw.pid)) ? raw.pid : null;
    } catch {
      return null;
    }
  }

  /** Stop because another daemon owns the device now. */
  _yieldTo(owner) {
    this._superseded = true;
    this._log(`Another daemon (PID ${owner}) now runs this device's agents — stopping this one so no message is handled twice`, 'warn');
    // Silence every agent before the first await: a poll already under way
    // must not hand its messages to a turn.
    for (const adapter of Object.values(this._adapters || {})) {
      try { adapter.stop(); } catch {}
    }
    const exit = () => this._exitProcess(0);
    // stop() waits on child processes; do not let a stuck one keep a
    // superseded daemon alive.
    const hardStop = setTimeout(exit, 15000);
    if (hardStop.unref) hardStop.unref();
    this.stop().then(exit, exit);
  }

  _exitProcess(code) {
    process.exit(code);
  }

  _cleanupPid() {
    try { fs.unlinkSync(this.config.pidFile); } catch {}
    try { fs.unlinkSync(this.config.statusFile); } catch {}
  }

  _log(msg, level = 'info') {
    this._logAs('daemon', level, msg);
  }

  /**
   * One entry in daemon.log. Adapters log through here too (see the `logSink`
   * passed in _adapterLoop), so batching, repeat suppression and rotation cover
   * their lines as well — they used to bypass all of it via console.log.
   */
  _logAs(scope, level, msg) {
    if (!this._logWriter) this._logWriter = new LogWriter(this.config.logFile);
    const written = this._logWriter.write(level, scope, msg);
    // Only log to console if stdout is a TTY (not redirected to log file)
    // to avoid duplicate lines when daemonized
    if (written && !this._shuttingDown && process.stdout.isTTY) {
      console.log(`${new Date().toISOString()} ${String(level).toUpperCase()} ${scope}: ${msg}`);
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ---------------------------------------------------------------------------
  // Static helpers
  // ---------------------------------------------------------------------------

  static _readPid(pidFile) {
    try {
      if (!fs.existsSync(pidFile)) return null;
      const pid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
      return isNaN(pid) ? null : pid;
    } catch {
      return null;
    }
  }

  static _cleanupStaleDaemonFiles(pidFile, statusFile) {
    Daemon._unlinkIfExists(pidFile);
    Daemon._unlinkIfExists(statusFile);
  }

  static _unlinkIfExists(filePath) {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  static _isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // EPERM = process exists but cross-session on Windows
      if (e.code === 'EPERM') return true;
      return false;
    }
  }

  /**
   * Return the PID of another live daemon for this configDir, or null.
   *
   * Used to enforce the singleton even on the `up --foreground` path, which the
   * launcher spawns directly (bypassing daemonize's guard). Trusts BOTH the pid
   * file and the status file (a live daemon rewrites the latter every 5s with
   * its own pid), because the pid file gets emptied/clobbered under races. Uses
   * real process-liveness — not just file age — so a daemon that was just
   * stopped for a legitimate restart doesn't block the replacement.
   */
  static runningDaemonPid(configDir) {
    return Daemon._liveDaemonPids(configDir)[0] || null;
  }

  /**
   * This machine's boot id (Linux), or null. Unlike a process id it reads the
   * same inside a sandbox or container on the machine as outside it.
   */
  static bootId() {
    if (process.platform !== 'linux') return null;
    try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim() || null; } catch { return null; }
  }

  /**
   * The pid of a daemon that runs this device's agents on this machine but
   * that this process cannot see, or null.
   *
   * An agent app that sandboxes its commands (Codex, WorkBuddy) runs `agn up`
   * in its own process namespace: the real daemon's pid looks dead from in
   * there, so a second daemon used to start, join the workspace as every
   * agent (the real daemon's sessions were revoked), and die with the app's
   * command, leaving all of them offline. The status file tells the two
   * apart: a live daemon rewrites it every 5 s, with its machine's boot id.
   * Same boot id, a pid we can't see and a file that is still being written
   * means the daemon is alive outside our view.
   */
  static async foreignDaemonPid(configDir, { waitMs = 6500, stepMs = 250 } = {}) {
    const first = Daemon._hiddenDaemonStatus(configDir);
    if (!first) return null;
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, stepMs));
      const seen = Daemon._hiddenDaemonAfter(configDir, first);
      if (seen !== undefined) return seen;
    }
    return null;                                            // it stopped writing: dead, not hidden
  }

  /**
   * foreignDaemonPid without a promise, for the places that start a daemon
   * from plain code (Daemon.daemonize, `agn join`). It holds the process for
   * up to `waitMs`, and only when a status file from this boot names a
   * process that can't be seen here and was written in the last seconds.
   */
  static foreignDaemonPidSync(configDir, { waitMs = 6500, stepMs = 250 } = {}) {
    const first = Daemon._hiddenDaemonStatus(configDir);
    if (!first) return null;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      Atomics.wait(pause, 0, 0, stepMs);
      const seen = Daemon._hiddenDaemonAfter(configDir, first);
      if (seen !== undefined) return seen;
    }
    return null;
  }

  static _readDaemonStatusStamp(configDir) {
    const statusFile = path.join(configDir, 'daemon.status.json');
    try {
      const mtime = fs.statSync(statusFile).mtimeMs;
      const raw = JSON.parse(fs.readFileSync(statusFile, 'utf-8'));
      return { mtime, pid: raw && raw.pid, boot: raw && raw.boot };
    } catch { return null; }
  }

  /**
   * The status file's stamp when it may belong to a daemon hidden from this
   * process: written on this boot, in the last 12 seconds, by a pid that is
   * not ours and not visible here. Null otherwise. Cheap: no waiting. Whether
   * that daemon is still alive is what foreignDaemonPid then waits to see.
   */
  static _hiddenDaemonStatus(configDir) {
    const boot = Daemon.bootId();
    if (!boot) return null;
    const first = Daemon._readDaemonStatusStamp(configDir);
    if (!first || first.boot !== boot || !Number.isInteger(first.pid) || first.pid === process.pid) return null;
    if (Daemon._isAlive(first.pid)) return null;            // visible: the ordinary guard covers it
    if (Date.now() - first.mtime > 12000) return null;      // not written lately: that daemon is gone
    return first;
  }

  /** After a pause: the hidden daemon's pid once it has written again, null once it is known gone, undefined to keep waiting. */
  static _hiddenDaemonAfter(configDir, first) {
    const now = Daemon._readDaemonStatusStamp(configDir);
    if (!now) return null;                                  // removed: it shut down
    if (now.mtime === first.mtime) return undefined;
    return now.boot === first.boot && Number.isInteger(now.pid) && !Daemon._isAlive(now.pid) ? now.pid : null;
  }

  /**
   * Return all distinct live daemon PIDs for this configDir (never including
   * the calling process), gathered from BOTH the pid file and the status file.
   * The pid file is considered first so its PID sorts ahead of the status
   * file's. Used by the singleton guard, `agn status`, and `agn down` so every
   * command agrees on which process(es) are the daemon — the divergence that
   * let a stale pid file orphan a running daemon.
   */
  static _liveDaemonPids(configDir) {
    const self = process.pid;
    const pids = [];
    const consider = (pid) => {
      if (pid && pid !== self && Daemon._isAlive(pid) && !pids.includes(pid)) {
        pids.push(pid);
      }
    };

    consider(Daemon._readPid(path.join(configDir, 'daemon.pid')));

    try {
      const statusFile = path.join(configDir, 'daemon.status.json');
      const age = Date.now() - fs.statSync(statusFile).mtimeMs;
      // Bound the age so a long-dead daemon whose pid got reused by an
      // unrelated process can't masquerade as a live daemon.
      if (age < 30000) {
        const raw = JSON.parse(fs.readFileSync(statusFile, 'utf-8'));
        consider(raw && raw.pid);
      }
    } catch {}

    return pids;
  }
}

Daemon.IMPORT_BATCH = 50;
// Tools whose imported sessions the same tool's agent continues (see _importLocalSession).
Daemon.RESUMABLE_IMPORTS = new Set(['claude', 'codex', 'opencode']);

module.exports = { Daemon, filesystemRoots, probeCrashSummary, windowsCrash, parseProbeOutput, withFailureStreak, probeMaxAge };
