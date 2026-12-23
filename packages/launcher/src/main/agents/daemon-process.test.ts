import path from "path"
import { describe, expect, it } from "vitest"

import { daemonPath, daemonRuntime } from "./daemon-process"
import { PORTABLE_NODE_DIR } from "./paths"

// The core checks an agent's CLI on this PATH (installer.cliEnv), so it has to
// be the one the daemon itself is started with: an npm CLI finds its Node on
// it, and a check on the launcher's own PATH could pass on one Node while the
// agent ran on another.
describe("the daemon's PATH", () => {
  it("puts the bundled Node first and keeps the launcher's own PATH after it", () => {
    const value = daemonPath(["/core/extra/bin"])
    const parts = value.split(path.delimiter)
    expect(parts[0]).toBe(PORTABLE_NODE_DIR)
    expect(parts).toContain("/core/extra/bin")
    expect(value.endsWith(path.delimiter + (process.env.PATH || ""))).toBe(true)
  })

  it("is what daemonRuntime() starts the daemon (and the CLI check) with, on a Node that runs", () => {
    const runtime = daemonRuntime(["/core/extra/bin"])
    const key = process.platform === "win32" ? "Path" : "PATH"
    expect(runtime.env[key]).toBe(daemonPath(["/core/extra/bin"]))
    expect(runtime.env.HOME).toBe(process.env.HOME)
    expect(typeof runtime.node).toBe("string")
    expect(runtime.node.length).toBeGreaterThan(0)
    if (runtime.viaElectron) expect(runtime.env.ELECTRON_RUN_AS_NODE).toBe("1")
    else expect(runtime.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })
})
