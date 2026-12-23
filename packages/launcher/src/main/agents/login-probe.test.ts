import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { LoginProbe, credsVerdict, loginVerdict } from "./login-probe"
import { DUAL_LOGIN_AGENTS, HOSTED_LOGIN_AGENTS } from "./auth-specs"

/**
 * Verbatim `status` output, captured by running each CLI. The codex pair is the
 * one that forced this function to exist: it exits **1** when signed out, so
 * "clean run, matched nothing ⇒ signed out" never fired for it.
 */
const CODEX_OUT = "Not logged in"
const CODEX_IN_CHATGPT = "Logged in using ChatGPT"
const CODEX_IN_KEY = "Logged in using an API key"

describe("loginVerdict", () => {
  const codex = DUAL_LOGIN_AGENTS.codex
  const claude = DUAL_LOGIN_AGENTS.claude
  const cursor = HOSTED_LOGIN_AGENTS.cursor

  it("recognises Hermes OAuth with ANSI colors between the check mark and login text", () => {
    const out = "Nous Portal  ✗ not logged in\nOpenAI Codex  \x1b[32m✓\x1b[0m logged in\n"
    expect(loginVerdict(HOSTED_LOGIN_AGENTS.hermes, out, 0)).toBe(true)
    expect(loginVerdict(HOSTED_LOGIN_AGENTS.hermes, "OpenAI Codex  \x1b[31m✗\x1b[0m not logged in", 0)).toBe(false)
  })

  it("recognises Hermes Anthropic credentials without requiring another provider login", () => {
    const out = "  Provider:     Anthropic\n  Anthropic     \x1b[32m✓\x1b[0m sk-ant-...test\n  Nous Portal   ✗ not logged in\n  OpenAI Codex  ✗ not logged in\n"
    expect(loginVerdict(HOSTED_LOGIN_AGENTS.hermes, out, 0)).toBe(true)
    expect(loginVerdict(HOSTED_LOGIN_AGENTS.hermes, "  Anthropic     ✗ (not set)\n  Nous Portal   ✗ not logged in", 0)).toBe(false)
    expect(loginVerdict(HOSTED_LOGIN_AGENTS.hermes, "  GitHub        ✓ ghp-...test\n  Anthropic     ✗ (not set)", 0)).toBe(false)
  })

  // `hermes status` since Hermes 2026-10 (upstream a3149156e): a summary only,
  // the sections above need --full. Layout from hermes_cli/status.py.
  const hermesSummary = (providers: string, eol = "\n"): string => [
    "",
    "  Model:        claude-sonnet-4-6",
    "  Provider:     Anthropic",
    `  Providers:    ${providers}`,
    "  Gateway:      stopped",
    "  Platforms:    none configured",
    "  Jobs:         none",
    "  Run 'hermes status --full' for every section",
    "",
  ].join(eol)

  it("recognises a sign-in in Hermes's default summary", () => {
    const hermes = HOSTED_LOGIN_AGENTS.hermes
    expect(loginVerdict(hermes, hermesSummary("Anthropic, OpenAI Codex"), 0)).toBe(true)
    expect(loginVerdict(hermes, hermesSummary("Nous Portal", "\r\n"), 0)).toBe(true)
    expect(loginVerdict(hermes, hermesSummary("none connected"), 0)).toBe(false)
    expect(loginVerdict(hermes, hermesSummary("none connected", "\r\n"), 0)).toBe(false)
  })

  it("does not take OpenAgents' own per-agent Hermes providers for a sign-in", () => {
    const hermes = HOSTED_LOGIN_AGENTS.hermes
    expect(loginVerdict(hermes, hermesSummary("openagents-hermes1"), 0)).toBe(false)
    expect(loginVerdict(hermes, hermesSummary("openagents-a, openagents-hermes-1-1a2b3c"), 0)).toBe(false)
    expect(loginVerdict(hermes, hermesSummary("openagents-a, Nous Portal"), 0)).toBe(true)
    expect(loginVerdict(hermes, hermesSummary("Nous Portal, openagents-a"), 0)).toBe(true)
  })

  it("leans to ready when Hermes's summary could not list its providers", () => {
    expect(loginVerdict(HOSTED_LOGIN_AGENTS.hermes, hermesSummary("unknown"), 0)).toBe(true)
  })

  it("matches the core's Hermes pattern in the registry", () => {
    const registry = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../../../registry/hermes.json"), "utf-8"))
    expect(HOSTED_LOGIN_AGENTS.hermes.loggedInPattern?.source).toBe(registry.check_ready.logged_in_pattern)
  })

  it("reads codex as SIGNED OUT despite its non-zero exit", () => {
    // The regression: this used to be null, and health.ts treats null
    // optimistically, so a signed-out codex looked usable.
    expect(loginVerdict(codex, CODEX_OUT, 1)).toBe(false)
  })

  it("reads both of codex's signed-in wordings", () => {
    expect(loginVerdict(codex, CODEX_IN_CHATGPT, 0)).toBe(true)
    expect(loginVerdict(codex, CODEX_IN_KEY, 0)).toBe(true)
  })

  it("never lets 'Not logged in' match the signed-in pattern", () => {
    expect(codex.loggedInPattern?.test(CODEX_OUT)).toBe(false)
  })

  it("still treats a clean run that matched nothing as the opposite", () => {
    // claude declares only a signed-in pattern and exits 0 either way.
    expect(loginVerdict(claude, '{"loggedIn": false}', 0)).toBe(false)
    expect(loginVerdict(claude, '{"loggedIn": true}', 0)).toBe(true)
    // cursor declares only a signed-out pattern — the shortcut runs the other way.
    expect(loginVerdict(cursor, "Logged in as ada@example.com", 0)).toBe(true)
    expect(loginVerdict(cursor, "Not logged in", 0)).toBe(false)
  })

  it("stays unknown when the CLI fell over rather than answered", () => {
    // Non-zero AND nothing a pattern recognises: a crash, not a verdict.
    expect(loginVerdict(claude, "panic: runtime error", 3)).toBe(null)
    expect(loginVerdict(codex, "", 1)).toBe(null)
    expect(loginVerdict(codex, "   ", null)).toBe(null)
  })

  it("stays unknown for a spec that declares no pattern at all", () => {
    expect(loginVerdict({}, "anything", 0)).toBe(null)
  })
})

describe("credsVerdict — Gemini's sign-in, read off disk", () => {
  const gemini = DUAL_LOGIN_AGENTS.gemini
  let home: string

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-home-"))
    fs.mkdirSync(path.join(home, ".gemini"))
  })
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
  })

  const accounts = (body: unknown): void =>
    fs.writeFileSync(
      path.join(home, ".gemini", "google_accounts.json"),
      JSON.stringify(body),
    )

  it("reads the signed-in Google address as signed in", () => {
    accounts({ active: "ada@example.com", old: [] })
    expect(credsVerdict(gemini, home)).toBe(true)
  })

  it("does not count the file's existence — a signed-out account nulls it", () => {
    // The exact shape the CLI leaves behind after a sign-out, and what a
    // never-signed-in install has sat at the whole time.
    accounts({ active: null, old: [] })
    expect(credsVerdict(gemini, home)).toBe(false)
  })

  it("still recognises an older CLI's token file", () => {
    // Current builds keep the token in the OS keychain and never write this,
    // which is the regression the accounts file replaces.
    fs.writeFileSync(
      path.join(home, ".gemini", "oauth_creds.json"),
      '{"access_token":"x"}',
    )
    expect(credsVerdict(gemini, home)).toBe(true)
  })

  it("says signed out when the CLI has left nothing at all", () => {
    expect(credsVerdict(gemini, home)).toBe(false)
  })

  it("stays unknown when the evidence is there but unreadable", () => {
    fs.writeFileSync(
      path.join(home, ".gemini", "google_accounts.json"),
      "{ this is not json",
    )
    expect(credsVerdict(gemini, home)).toBe(null)
  })
})

describe("credsVerdict — Kimi's `kimi login` session", () => {
  const kimi = DUAL_LOGIN_AGENTS.kimi
  let home: string

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "kimi-home-"))
    fs.mkdirSync(path.join(home, ".kimi-code", "credentials"), { recursive: true })
  })
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
  })

  const session = (body: unknown): void =>
    fs.writeFileSync(
      path.join(home, ".kimi-code", "credentials", "kimi-code.json"),
      JSON.stringify(body),
    )

  it("reads a stored OAuth session as signed in", () => {
    session({ access_token: "a", refresh_token: "r", token_type: "Bearer" })
    expect(credsVerdict(kimi, home)).toBe(true)
  })

  it("says signed out before `kimi login` has written anything", () => {
    expect(credsVerdict(kimi, home)).toBe(false)
  })

  it("does not count a session without a refresh token", () => {
    session({ access_token: "a" })
    expect(credsVerdict(kimi, home)).toBe(false)
  })
})

describe("credsVerdict — OpenCode's sign-in store", () => {
  const opencode = DUAL_LOGIN_AGENTS.opencode
  let home: string

  const store = (body: unknown): void => {
    const dir = path.join(home, ".local", "share", "opencode")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(body))
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-home-"))
  })
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
  })

  it("reads a stored provider as signed in", () => {
    store({ anthropic: { type: "api", key: "sk-ant-x" } })
    expect(credsVerdict(opencode, home)).toBe(true)
  })

  it("does not count an empty store, or no store at all", () => {
    store({})
    expect(credsVerdict(opencode, home)).toBe(false)
    fs.rmSync(path.join(home, ".local"), { recursive: true })
    expect(credsVerdict(opencode, home)).toBe(false)
  })
})

describe("LoginProbe — OpenCode 2.x, signed in outside auth.json", () => {
  // OpenCode 2.x keeps sign-ins in its own database and never writes
  // auth.json (#765). With no provider in the file, the probe asks
  // `opencode auth list --format json --standalone`; only a stored connection
  // overrides the file's "not signed in".
  let home: string
  let savedHome: string | undefined

  const probeWith = (stdout: string, code = 0): Promise<boolean | null> => {
    const bin = path.join(home, "opencode")
    fs.writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${stdout}\nEOF\nexit ${code}\n`)
    fs.chmodSync(bin, 0o755)
    const probe = new LoginProbe({
      resolveBinary: () => bin,
      getSavedTypeEnv: () => ({}),
      getCore: () => null,
      onSettled: () => {},
    })
    return probe.refresh("opencode", true)
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-probe-"))
    savedHome = process.env.HOME
    process.env.HOME = home
  })
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  it("asks the CLI without starting its background service", () => {
    expect(DUAL_LOGIN_AGENTS.opencode.statusArgs).toEqual(["auth", "list", "--format", "json", "--standalone"])
  })

  it.skipIf(process.platform === "win32")("a stored connection reads as signed in", async () => {
    const out = JSON.stringify([{ id: "opencode-go", name: "OpenCode Go", connections: [{ type: "oauth", id: "c1" }] }])
    expect(await probeWith(out)).toBe(true)
  })

  it.skipIf(process.platform === "win32")("no connections, or a 1.x CLI that rejects the flags, keeps 'not signed in'", async () => {
    expect(await probeWith(JSON.stringify([{ id: "opencode-go", connections: [] }]))).toBe(false)
    expect(await probeWith("Unknown arguments: format, standalone", 1)).toBe(false)
  })
})

describe("credsVerdict — MiMo Code's Xiaomi-account sign-in", () => {
  const mimo = DUAL_LOGIN_AGENTS["mimo-code"]
  let home: string

  const store = (body: unknown): void => {
    const dir = path.join(home, ".local", "share", "mimocode")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(body))
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mimo-home-"))
  })
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
  })

  it("reads the key the sign-in stored as signed in", () => {
    store({ xiaomi: { type: "api", key: "sk-x", metadata: { uid: "1" } } })
    expect(credsVerdict(mimo, home)).toBe(true)
  })

  it("does not count another provider's key, or no store at all", () => {
    store({ openai: { type: "api", key: "sk-x" } })
    expect(credsVerdict(mimo, home)).toBe(false)
    fs.rmSync(path.join(home, ".local"), { recursive: true })
    expect(credsVerdict(mimo, home)).toBe(false)
  })

  it("looks under XDG_DATA_HOME when it is set, as the CLI does", () => {
    const data = path.join(home, "xdg-data")
    fs.mkdirSync(path.join(data, "mimocode"), { recursive: true })
    fs.writeFileSync(
      path.join(data, "mimocode", "auth.json"),
      JSON.stringify({ xiaomi: { type: "api", key: "sk-x" } }),
    )
    const saved = process.env.XDG_DATA_HOME
    try {
      delete process.env.XDG_DATA_HOME
      expect(credsVerdict(mimo, home)).toBe(false)
      expect(credsVerdict(mimo, home, { XDG_DATA_HOME: data })).toBe(true)
      process.env.XDG_DATA_HOME = data
      expect(credsVerdict(mimo, home)).toBe(true)
    } finally {
      if (saved === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = saved
    }
  })

  it("reads $MIMOCODE_HOME/data/auth.json first when MIMOCODE_HOME is set", () => {
    const mimoHome = path.join(home, "mimo-home")
    fs.mkdirSync(path.join(mimoHome, "data"), { recursive: true })
    fs.writeFileSync(
      path.join(mimoHome, "data", "auth.json"),
      JSON.stringify({ xiaomi: { type: "api", key: "sk-x" } }),
    )
    const saved = process.env.MIMOCODE_HOME
    try {
      delete process.env.MIMOCODE_HOME
      expect(credsVerdict(mimo, home)).toBe(false)
      expect(credsVerdict(mimo, home, { MIMOCODE_HOME: mimoHome })).toBe(true)
      // Set, it replaces the default location rather than adding to it.
      store({ xiaomi: { type: "api", key: "sk-x" } })
      expect(credsVerdict(mimo, home, { MIMOCODE_HOME: path.join(home, "empty") })).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.MIMOCODE_HOME
      else process.env.MIMOCODE_HOME = saved
    }
  })
})

describe("credsVerdict — CodeBuddy's session, and which site it is for", () => {
  const codebuddy = DUAL_LOGIN_AGENTS.codebuddy
  let home: string

  // The macOS path, which is the first CODEBUDDY_SESSION_FILES entry. The other
  // two are simply absent under this fake home and get skipped.
  const SESSION = path.join(
    "Library",
    "Application Support",
    "CodeBuddyExtension",
    "Data",
    "Public",
    "auth",
    "Tencent-Cloud.coding-copilot.info",
  )

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "codebuddy-home-"))
  })
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
  })

  const session = (body: unknown): void => {
    const file = path.join(home, SESSION)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(body))
  }

  it("says signed out when /login has never run", () => {
    expect(credsVerdict(codebuddy, home)).toBe(false)
  })

  it("reads a session as signed in when the agent pins no site", () => {
    // international leaves CODEBUDDY_INTERNET_ENVIRONMENT unset, so the CLI
    // follows whatever the session itself says — nothing can disagree.
    session({ auth: { accessToken: "x", domain: "www.codebuddy.ai" } })
    expect(credsVerdict(codebuddy, home)).toBe(true)
    expect(
      credsVerdict(codebuddy, home, { CODEBUDDY_REGION: "international" }),
    ).toBe(true)
    expect(credsVerdict(codebuddy, home, { CODEBUDDY_REGION: "china" })).toBe(
      false,
    )
  })

  it("accepts a China session for a China agent, on every China host", () => {
    for (const domain of [
      "www.codebuddy.cn",
      "staging.codebuddy.cn",
      "www.workbuddy.cn",
      "copilot.tencent.com",
      "staging-copilot.tencent.com",
    ]) {
      session({ auth: { accessToken: "x", domain } })
      expect(credsVerdict(codebuddy, home, { CODEBUDDY_REGION: "china" })).toBe(
        true,
      )
    }
  })

  it("does not count a session with no token as a sign-in", () => {
    session({ account: { uid: "1" } })
    expect(credsVerdict(codebuddy, home)).toBe(false)
  })

  it("keeps a session whose domain it cannot read", () => {
    // An older CLI wrote no domain. Being signed in is certain; the site is
    // not, and refusing on that would lock out a working agent.
    session({ auth: { accessToken: "x" } })
    expect(credsVerdict(codebuddy, home, { CODEBUDDY_REGION: "china" })).toBe(
      true,
    )
  })
})

describe("credsVerdict — Copilot's sign-in, read out of a JSONC config", () => {
  const copilot = DUAL_LOGIN_AGENTS.copilot
  let home: string

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-home-"))
    fs.mkdirSync(path.join(home, ".copilot"))
  })
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
  })

  const config = (body: string): void =>
    fs.writeFileSync(path.join(home, ".copilot", "config.json"), body)

  /**
   * Verbatim shape captured from a real signed-in machine (v1.0.83), with the
   * account renamed. The two leading `//` lines and the `https://` inside a
   * value are the whole reason this case exists.
   */
  const SIGNED_IN = `// User settings belong in settings.json.
// This file is managed automatically.
{
  "firstLaunchAt": "2026-07-21T12:33:08.482Z",
  "appTipShown": true,
  "loggedInUsers": [{ "host": "https://github.com", "login": "octocat" }],
  "lastLoggedInUser": { "host": "https://github.com", "login": "octocat" }
}`

  it("reads a signed-in user through the file's // header", () => {
    // The reported bug: a strict JSON.parse throws on the header, which used to
    // land in the catch and report "cannot tell" for a user the terminal had
    // just greeted by name.
    config(SIGNED_IN)
    expect(credsVerdict(copilot, home)).toBe(true)
  })

  it("does not cut a value in half at its //", () => {
    // A comment stripper that did not track string state would truncate
    // "https://github.com" and turn the whole file into a parse error.
    config(SIGNED_IN)
    expect(credsVerdict(copilot, home)).not.toBe(null)
  })

  it("treats an empty user list as signed out", () => {
    // `![]` is false, so an empty array would otherwise sail through as a
    // sign-in — the shape a signed-out CLI leaves behind.
    config('{ "loggedInUsers": [] }')
    expect(credsVerdict(copilot, home)).toBe(false)
  })

  it("says signed out when the CLI has written no config at all", () => {
    expect(credsVerdict(copilot, home)).toBe(false)
  })

  it("stays unknown when the config is there but truly unreadable", () => {
    config("{ this is not json, commented or otherwise")
    expect(credsVerdict(copilot, home)).toBe(null)
  })

  it("never spawns the bare binary as a probe", () => {
    // `copilot` with no subcommand launches the full-screen TUI. The creds file
    // is what keeps the probe off it; statusArgs stays empty as a statement.
    expect(copilot.statusArgs).toEqual([])
    expect(copilot.credsFiles?.length).toBeGreaterThan(0)
  })
})
