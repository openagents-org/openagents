/**
 * The daemon process: is one alive, and how do we start another.
 *
 * "Alive" is deliberately more than a live PID — Windows recycles PIDs, and the
 * launcher used to report a healthy daemon as stopped whenever the pid file got
 * truncated by a race. See getLiveDaemonPid for the two-source rule.
 */
import path from "path"
import fs from "fs"
import { spawn } from "child_process"
import { withPathEnv } from "../env"
import {
  CONFIG_DIR,
  DAEMON_CMD_FILE,
  DAEMON_LOG_FILE,
  DAEMON_PID_FILE,
  DAEMON_STATUS_FILE,
  PORTABLE_NODE_DIR,
} from "./paths"
import { coreTiers, resolveWorkingNode, unpackedPath } from "./runtime"

/** Launcher-side note in the daemon's own log, so both sides share a timeline. */
export function appendDaemonLog(message: string): void {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    fs.appendFileSync(
      DAEMON_LOG_FILE,
      // Same shape as the daemon's own lines. Without a level the Logs page
      // files these as "unknown", which its default level filter hides.
      `${new Date().toISOString()} INFO launcher: ${message}\n`,
      "utf-8",
    )
  } catch {}
}

export function isPidAlive(pid: number | null): boolean {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * The PID of a daemon we can prove is running, or null (cleaning up the stale
 * pid/status/cmd files on the way out so a fresh start isn't blocked).
 *
 * `onStale` fires exactly when those files were cleared — the caller uses it to
 * drop any cached daemon status it was holding.
 */
export function getLiveDaemonPid(
  connector: Record<string, unknown> | null,
  onStale?: () => void,
): number | null {
  try {
    const getDaemonPid = connector?.getDaemonPid as
      (() => number | null) | undefined
    const pidFromFile = getDaemonPid ? getDaemonPid.call(connector) : null

    const pidFileAge = (() => {
      try {
        return Date.now() - fs.statSync(DAEMON_PID_FILE).mtimeMs
      } catch {
        return Number.POSITIVE_INFINITY
      }
    })()
    const statusInfo = (() => {
      try {
        const stat = fs.statSync(DAEMON_STATUS_FILE)
        const raw = JSON.parse(
          fs.readFileSync(DAEMON_STATUS_FILE, "utf-8"),
        ) as { pid?: number }
        return { pid: raw.pid || null, age: Date.now() - stat.mtimeMs }
      } catch {
        return { pid: null, age: Number.POSITIVE_INFINITY }
      }
    })()

    // The pid file gets truncated/empty under races (the launcher used to
    // delete it, and multiple foreground daemons clobber it), which made us
    // report a perfectly healthy daemon as "stopped". The daemon rewrites the
    // status file — including its own pid — every 5s, so treat that as an
    // equally authoritative source and fall back to it when the pid file is
    // missing or points at a dead process.
    const startupGraceMs = 15_000
    const statusFreshMs = 20_000
    const candidates: number[] = []
    if (pidFromFile) candidates.push(pidFromFile)
    if (statusInfo.pid && statusInfo.pid !== pidFromFile)
      candidates.push(statusInfo.pid)

    for (const pid of candidates) {
      // A live PID alone is not enough on Windows because stale PIDs can be
      // reused. Require either a young pid file (startup grace, before the
      // first status write) or a fresh status file written by THIS pid.
      const hasFreshMatchingStatus =
        statusInfo.pid === pid && statusInfo.age < statusFreshMs
      if (
        isPidAlive(pid) &&
        (pidFileAge < startupGraceMs || hasFreshMatchingStatus)
      ) {
        // Heal an empty/stale pid file so the daemon's own singleton guard
        // (which reads daemon.pid) keeps working and we don't spawn a second.
        if (pidFromFile !== pid) {
          try {
            fs.writeFileSync(DAEMON_PID_FILE, String(pid), "utf-8")
          } catch {}
        }
        return pid
      }
    }

    // Genuinely no live daemon — clean up so a fresh start isn't blocked.
    if (pidFromFile || statusInfo.pid) {
      appendDaemonLog(
        `removing stale daemon pid ${pidFromFile || statusInfo.pid}`,
      )
    }
    for (const file of [DAEMON_PID_FILE, DAEMON_STATUS_FILE, DAEMON_CMD_FILE]) {
      try {
        fs.unlinkSync(file)
      } catch {}
    }
    onStale?.()
    return null
  } catch {
    return null
  }
}

/**
 * Stop a daemon left running by an earlier session, before the core is loaded
 * and so without its stopDaemon. Used ahead of replacing the Node runtime the
 * daemon runs on. Resolves once it has exited, or after about five seconds.
 */
export async function stopLeftoverDaemon(): Promise<void> {
  const pidFromFile = (): number | null => {
    try {
      const pid = parseInt(fs.readFileSync(DAEMON_PID_FILE, "utf-8").trim(), 10)
      return Number.isFinite(pid) ? pid : null
    } catch {
      return null
    }
  }
  const pid = getLiveDaemonPid({ getDaemonPid: pidFromFile })
  if (!pid) return
  appendDaemonLog(`stopping daemon ${pid} to replace the Node runtime`)
  try {
    process.kill(pid)
  } catch {}
  for (let i = 0; i < 10 && isPidAlive(pid); i++)
    await new Promise((r) => setTimeout(r, 500))
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
}

/**
 * Daemon liveness for the sidebar dot. `livePid` is getLiveDaemonPid's answer;
 * when it's null we still look for a just-spawned daemon (a young pid file that
 * hasn't written its first status yet) and call that "starting" rather than
 * letting the dot flicker offline → online.
 */
export function readDaemonState(livePid: number | null): {
  state: "online" | "starting" | "offline"
  pid: number | null
} {
  if (livePid) return { state: "online", pid: livePid }
  try {
    const raw = fs.readFileSync(DAEMON_PID_FILE, "utf-8").trim()
    const candidatePid = parseInt(raw, 10)
    if (Number.isFinite(candidatePid) && isPidAlive(candidatePid)) {
      const age = Date.now() - fs.statSync(DAEMON_PID_FILE).mtimeMs
      if (age < 15_000) return { state: "starting", pid: candidatePid }
    }
  } catch {}
  return { state: "offline", pid: null }
}

/**
 * The PATH the daemon, and so every agent, runs with: the bundled Node first,
 * then the runtimes' bins and the core's extra dirs, then the launcher's own.
 * An npm CLI finds its Node on it (`#!/usr/bin/env node`), so a check of an
 * agent's CLI has to run on this PATH, not the launcher's — see daemonEnv.
 */
export function daemonPath(coreBinDirs: string[] = []): string {
  const portableNodeDir = PORTABLE_NODE_DIR
  const openagentsDir = CONFIG_DIR

  const extraDirs = [portableNodeDir, path.join(portableNodeDir, "bin")]
  const runtimesDir = path.join(openagentsDir, "runtimes")
  try {
    for (const d of fs.readdirSync(runtimesDir, { withFileTypes: true })) {
      if (d.isDirectory())
        extraDirs.push(path.join(runtimesDir, d.name, "node_modules", ".bin"))
    }
  } catch {}
  extraDirs.push(path.join(openagentsDir, "core", "node_modules", ".bin"))
  extraDirs.push(path.join(portableNodeDir, "node_modules", ".bin"))
  if (process.platform === "win32") {
    extraDirs.push(path.join(process.env.APPDATA || "", "npm"))
  }
  // The core's set already carries npm's configured global prefix. Asking
  // `npm config get prefix` here instead held the window for the second or
  // more npm takes to start on Windows, on every daemon (re)start.
  for (const d of coreBinDirs) {
    if (d && !extraDirs.includes(d)) extraDirs.push(d)
  }
  return [...extraDirs, process.env.PATH || ""].join(path.delimiter)
}

/**
 * The Node the daemon runs on and the environment it is started with. The
 * core's installer runs its check of an agent's CLI in a child started the
 * same way (installer.cliRuntime), so the CLI is found and started as the
 * daemon's agent would find and start it.
 *
 * The bundled Node is preferred when usable, but on some Windows machines it's
 * blocked by Defender / SmartScreen and CreateProcess fails. When neither a
 * portable nor a system node is usable, this Electron binary runs as a plain
 * Node process (ELECTRON_RUN_AS_NODE=1) — Electron is always present, so the
 * daemon can start without depending on a separately-installed node runtime.
 */
export function daemonRuntime(coreBinDirs: string[] = []): {
  node: string
  env: NodeJS.ProcessEnv
  viaElectron: boolean
} {
  const enhancedPath = daemonPath(coreBinDirs)
  const env = withPathEnv(enhancedPath, { ...process.env })
  const node = resolveWorkingNode(PORTABLE_NODE_DIR, enhancedPath)
  if (node) return { node, env, viaElectron: false }
  return { node: process.execPath, env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, viaElectron: true }
}

/**
 * Stop whatever daemon is around and spawn a fresh one, detached, logging into
 * daemon.log. Returns the failure as a message rather than throwing: every
 * caller treats "no daemon" as a state to report, not an exception.
 */
export function startDaemon(
  connector: Record<string, unknown> | null,
  /** The core's extra bin dirs (paths.getExtraBinDirs), when it is loaded. */
  coreBinDirs: string[] = [],
): {
  success: boolean
  pid?: number
  message: string
} {
  try {
    const stopDaemon = connector?.stopDaemon as (() => void) | undefined
    stopDaemon?.call(connector)
  } catch {}


  // The daemon runs the same core the app does — newest first, see coreTiers.
  // That ordering matters as much here as in-process: the daemon is what
  // actually drives the adapters, so a runtime-downloaded core older than the
  // one packaged with the app would keep running yesterday's agents.
  //
  // Paths are rewritten out of app.asar because the packaged copy has to be a
  // real on-disk file the spawned node can execute. Having it at all is what
  // lets the daemon start when the downloaded core never landed (offline /
  // AV-blocked) — the failure that used to strand Windows users at "Daemon
  // failed to start".
  const tiers = coreTiers()
  if (!tiers.some((t) => t.source === "bundled"))
    appendDaemonLog("bundled agent-launcher CLI unresolvable")

  let cliPath: string | null = null
  const cliCandidates = tiers.map((t) =>
    unpackedPath(path.join(t.dir, "bin", "agent-connector.js")),
  )
  for (const c of cliCandidates) {
    try {
      if (fs.existsSync(c)) {
        cliPath = c
        break
      }
    } catch {}
  }
  if (!cliPath) {
    appendDaemonLog(
      `agent-launcher CLI not found; checked ${cliCandidates.join(", ")}`,
    )
    return {
      success: false,
      message:
        "agent-launcher CLI not found. Install an agent first via the Install tab.",
    }
  }

  const runtime = daemonRuntime(coreBinDirs)
  const nodeBin = runtime.node
  if (runtime.viaElectron) {
    appendDaemonLog(
      `no portable/system node usable; running daemon via Electron-as-node (${nodeBin})`,
    )
  }

  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    const logFd = fs.openSync(DAEMON_LOG_FILE, "a")
    appendDaemonLog(`starting daemon: node="${nodeBin}" cli="${cliPath}"`)

    // `detached` is what keeps this invisible on Windows: it maps to
    // DETACHED_PROCESS, so the daemon runs with no console at all. (windowsHide
    // can't help here — libuv only applies CREATE_NO_WINDOW when no stdio fd is
    // inherited, and the log fds are.) The corollary bit us: a console-less
    // parent means every console child the daemon spawns gets a *fresh* console
    // window unless it hides itself — which the core now defaults in
    // win-console.js.
    const proc = spawn(nodeBin, [cliPath, "up", "--foreground"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: runtime.env,
      windowsHide: true,
    })
    const spawnedAt = Date.now()
    proc.once("error", (err: Error) => {
      appendDaemonLog(`daemon spawn error: ${err.message}`)
    })
    proc.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      // "early" used to be asserted rather than measured: this handler lives as
      // long as the process, so a deliberate stop minutes in logged the very
      // same line as a spawn that died on the spot. Every daemon.log therefore
      // carried an alarming-looking exit that nothing could date. Print the age
      // instead and let the reader tell the two apart.
      const how =
        `after ${Date.now() - spawnedAt}ms: ` +
        `code=${code ?? "null"} signal=${signal ?? "null"}`
      // Word the two cases apart: the Logs page classifies a line as an error
      // by its text, so a clean stop must not read like a crash — and a
      // non-zero exit still has to.
      appendDaemonLog(
        code
          ? `daemon process failed and exited ${how}`
          : `daemon process exited ${how}`,
      )
    })
    proc.unref()
    fs.writeFileSync(DAEMON_PID_FILE, String(proc.pid), "utf-8")
    fs.closeSync(logFd)

    return {
      success: true,
      pid: proc.pid,
      message: `Daemon started (PID ${proc.pid})`,
    }
  } catch (e: unknown) {
    return {
      success: false,
      message: `Failed to start daemon: ${(e as Error).message}`,
    }
  }
}
