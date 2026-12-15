import fs from "fs"
import os from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("electron", () => ({ app: { exit: vi.fn() }, dialog: { showErrorBox: vi.fn() } }))
vi.mock("../i18n", () => ({ t: (key: string) => key }))

let home: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "startup-log-"))
  vi.spyOn(os, "homedir").mockReturnValue(home)
  vi.resetModules()
})

let detach: (() => void) | null = null
async function load() {
  const mod = await import("./startup-log")
  detach = mod.detachConsoleGuardForTests
  return mod
}

afterEach(() => {
  detach?.()
  detach = null
  vi.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
})

const logFile = () => path.join(home, ".openagents", "startup.log")

describe("slog", () => {
  // A launcher whose terminal had closed: every console write failed with
  // EIO, the failure was logged through slog, whose console write failed
  // again — ~30,000 "FATAL: Error: write EIO" lines, a 464 MB startup.log.
  it("stops writing to a console whose stream has failed, and keeps the file", async () => {
    const { slog } = await load()
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    slog("first")
    expect(log).toHaveBeenCalledTimes(1)
    process.stdout.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }))
    slog("second")
    expect(log).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(logFile(), "utf8")).toMatch(/first\n.*second\n$/)
  })

  it("never throws when the console write itself throws", async () => {
    const { slog } = await load()
    const log = vi.spyOn(console, "log").mockImplementation(() => { throw Object.assign(new Error("write EIO"), { code: "EIO" }) })
    expect(() => slog("a")).not.toThrow()
    expect(() => slog("b")).not.toThrow()
    expect(log).toHaveBeenCalledTimes(1)
  })

  it("keeps the console after a stderr error or a passing one on stdout", async () => {
    const { slog } = await load()
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    process.stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
    process.stdout.emit("error", Object.assign(new Error("try again"), { code: "EAGAIN" }))
    slog("still here")
    expect(log).toHaveBeenCalledTimes(1)
  })

  it("rotates during a run, not only at the first line of a launch", async () => {
    const { slog } = await load()
    vi.spyOn(console, "log").mockImplementation(() => {})
    const line = "x".repeat(10_000)
    for (let i = 0; i < 250; i++) slog(line)
    expect(fs.existsSync(`${logFile()}.1`)).toBe(true)
    expect(fs.statSync(logFile()).size).toBeLessThan(1_300_000)
    expect(fs.statSync(`${logFile()}.1`).size).toBeLessThan(1_300_000)
  })
})
