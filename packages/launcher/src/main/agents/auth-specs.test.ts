import { describe, expect, it } from "vitest"

import {
  CORE_AGENTS,
  CREDENTIAL_ENV,
  DUAL_LOGIN_AGENTS,
  HOSTED_LOGIN_AGENTS,
  hermesReady,
  keylessAuth,
  launcherAuthFields,
} from "./auth-specs"
import { loginVerdict } from "./login-probe"

/**
 * Field ORDER is part of the contract, not cosmetics.
 *
 * The model picker's empty state says "fill in the API key above, then the
 * models this endpoint serves will load" — because the list is fetched FROM the
 * key and base URL. Pi shipped with its model field above its key, so that
 * sentence pointed at nothing: the input it named was further down the form.
 */
describe("launcher auth field order", () => {
  const nameOf = (f: Record<string, unknown>): string => String(f.name || "")

  for (const type of CORE_AGENTS) {
    const fields = launcherAuthFields(type) as Array<
      Record<string, unknown>
    > | null
    if (!fields) continue

    it(`${type}: credentials come before the model field`, () => {
      const names = fields.map(nameOf)
      const model = names.findIndex((n) => n.endsWith("_MODEL"))
      if (model < 0) return
      const key = names.findIndex(
        (n) => n.endsWith("_API_KEY") || n.endsWith("_TOKEN"),
      )
      const base = names.findIndex((n) => n.endsWith("_BASE_URL"))
      // Only assert on inputs this agent actually has.
      if (key >= 0) expect(key).toBeLessThan(model)
      if (base >= 0) expect(base).toBeLessThan(model)
    })
  }

  it("pi asks for provider, key, endpoint, protocol, then model", () => {
    // Pinned in full: this is the one that was wrong, and the order is also the
    // order the fields depend on each other in.
    const names = (launcherAuthFields("pi") as Array<Record<string, unknown>>)
      .map(nameOf)
      .filter((n) => n !== "PI_THINKING" && n !== "PI_TRUST_PROJECT")
    expect(names).toEqual([
      "PI_PROVIDER",
      "PI_API_KEY",
      "PI_BASE_URL",
      "PI_API_FORMAT",
      "PI_MODEL",
    ])
  })
})

/**
 * Command Code's `status`, verbatim (v1.36.0). `whoami` used to be the probe and
 * reports an unreachable account service as "Error: Connection error." on a
 * CLEAN exit — which, with only a signed-out pattern to go on, reads as SIGNED
 * IN. `status` says which of the three things happened.
 */
describe("commandcode sign-in probe", () => {
  const spec = DUAL_LOGIN_AGENTS.commandcode
  const SIGNED_IN =
    "✔ Authentication verified\n✔ Authenticated as ada\n  Provider: Command Code\n"
  const SIGNED_OUT =
    "✖ Not authenticated\n\nRun cmd auth login to authenticate.\n"
  const UNREACHABLE = "✖ Status check failed: fetch failed\n"

  it("reads the CLI's own authentication status", () => {
    expect(loginVerdict(spec, SIGNED_IN, 0)).toBe(true)
    expect(loginVerdict(spec, SIGNED_OUT, 1)).toBe(false)
  })

  it("never lets the signed-out copy match the signed-in pattern", () => {
    // "Not authenticated" / "to authenticate" both contain the word; only the
    // verified / "as <user>" wording may stand for success.
    expect(spec.loggedInPattern?.test(SIGNED_OUT)).toBe(false)
  })

  it("stays unknown when the account service is unreachable", () => {
    // Not a verdict — health.ts treats unknown optimistically, so an offline
    // machine never reports a signed-in user as signed out.
    expect(loginVerdict(spec, UNREACHABLE, 1)).toBe(null)
  })
})

/**
 * `qodercli status -o json`, verbatim (1.1.72). It exits 0 signed in or out,
 * and 1 — with prose, not JSON — only when a token in the env is rejected.
 */
describe("qoder sign-in probe", () => {
  const SIGNED_OUT = '{\n  "logged_in": false,\n  "version": "1.1.72",\n  "allow_byok": 0\n}\n'
  const SIGNED_IN = '{\n  "logged_in": true,\n  "version": "1.1.72",\n  "allow_byok": 0,\n  "auth_source": "local",\n  "account_type": "user"\n}\n'
  const REJECTED =
    "Failed to get status: The QODER_PERSONAL_ACCESS_TOKEN environment variable contains a token that was rejected.\n"

  for (const type of ["qoder", "qoder-cn"]) {
    it(`${type}: reads logged_in, and stays unknown on a rejected token`, () => {
      const spec = DUAL_LOGIN_AGENTS[type]
      expect(loginVerdict(spec, SIGNED_IN, 0)).toBe(true)
      expect(loginVerdict(spec, SIGNED_OUT, 0)).toBe(false)
      expect(loginVerdict(spec, REJECTED, 1)).toBe(null)
    })
  }

  it("runs each edition's own binary", () => {
    expect(DUAL_LOGIN_AGENTS.qoder.loginCommand).toBe("qodercli login")
    expect(DUAL_LOGIN_AGENTS["qoder-cn"].loginCommand).toBe("qoderclicn login")
  })
})

/**
 * `kiro-cli whoami`: the signed-in text is verbatim from 2.37.0 (account
 * details replaced); the signed-out line is the CLI's own string for that state.
 */
describe("kiro sign-in probe", () => {
  const SIGNED_IN =
    "Logged in with IAM Identity Center (https://d-0000000000.awsapps.com/start)\nEmail: user@example.com\n\nProfile:\nKiroProfile-us-east-1\n"
  const SIGNED_OUT = "Not logged in\n"

  it("reads the whoami output", () => {
    const spec = DUAL_LOGIN_AGENTS.kiro
    expect(loginVerdict(spec, SIGNED_IN, 0)).toBe(true)
    expect(loginVerdict(spec, SIGNED_OUT, 0)).toBe(false)
    expect(spec.loginCommand).toBe("kiro-cli login")
    expect(spec.apiKeyEnv).toBe("KIRO_API_KEY")
  })

  it("is installable from the launcher", () => {
    expect(CORE_AGENTS).toContain("kiro")
  })
})

describe("keyless auth paths", () => {
  it("counts OpenWorker's no-key providers as configured", () => {
    expect(
      keylessAuth("openworker", { OPENWORKER_PROVIDER: "ollama" }),
    ).toEqual({ keyless: true, authMode: null })
    // Reusing a ChatGPT sign-in out of a state dir really is a CLI login.
    expect(
      keylessAuth("openworker", { OPENWORKER_PROVIDER: "openai-codex" }),
    ).toEqual({ keyless: true, authMode: "cli_login" })
  })

  it("still demands a key for every other provider, and by default", () => {
    expect(
      keylessAuth("openworker", { OPENWORKER_PROVIDER: "anthropic" }).keyless,
    ).toBe(false)
    // Unset falls through to OpenWorker's own default, which is a key provider.
    expect(keylessAuth("openworker", {}).keyless).toBe(false)
    expect(
      keylessAuth("claude", { OPENWORKER_PROVIDER: "ollama" }).keyless,
    ).toBe(false)
  })

  it("counts an OpenCode Zen model as needing no key", () => {
    expect(
      keylessAuth("opencode", { LLM_MODEL: "opencode/big-pickle" }),
    ).toEqual({ keyless: true, authMode: null })
    expect(
      keylessAuth("opencode", { LLM_MODEL: "anthropic/claude-sonnet-5" })
        .keyless,
    ).toBe(false)
    expect(keylessAuth("opencode", { LLM_MODEL: "gpt-5" }).keyless).toBe(false)
  })

  it("lets the instance env win over the type env", () => {
    // Configure saves per-instance; onboarding saved per-type.
    expect(
      keylessAuth(
        "openworker",
        { OPENWORKER_PROVIDER: "openai" },
        { OPENWORKER_PROVIDER: "ollama" },
      ).keyless,
    ).toBe(false)
  })
})

describe("credential env", () => {
  it("counts CodeBuddy's platform token, which is not an API key", () => {
    // check_ready lists it as a first-class auth path; judging the agent on
    // *_API_KEY alone left a token-configured agent reading "Login required".
    expect(CREDENTIAL_ENV.test("CODEBUDDY_AUTH_TOKEN")).toBe(true)
    // Still narrow: a GitHub token authenticates nothing about the model.
    expect(CREDENTIAL_ENV.test("GITHUB_TOKEN")).toBe(false)
  })

  it("counts CodeArts' access key, which is not an API key either", () => {
    expect(CREDENTIAL_ENV.test("CODEARTS_CLI_AK")).toBe(true)
    // The secret half never stands alone as "configured".
    expect(CREDENTIAL_ENV.test("CODEARTS_CLI_SK")).toBe(false)
  })

  it("counts a Qoder personal access token, for either edition", () => {
    // A PAT-configured Qoder agent with no browser sign-in would otherwise
    // read "Login required" while every message to it worked.
    expect(CREDENTIAL_ENV.test("QODER_PERSONAL_ACCESS_TOKEN")).toBe(true)
    expect(CREDENTIAL_ENV.test("QODERCN_PERSONAL_ACCESS_TOKEN")).toBe(true)
    expect(CREDENTIAL_ENV.test("GITHUB_PERSONAL_ACCESS_TOKEN")).toBe(false)
  })
})

describe("fields a sign-in cannot make optional", () => {
  const required = (type: string): Record<string, unknown> =>
    Object.fromEntries(
      (launcherAuthFields(type) as Array<Record<string, unknown>>).map((f) => [
        f.name,
        f.required,
      ]),
    )

  it("keeps OpenCode's model required — `opencode run` has no default", () => {
    expect(required("opencode")).toEqual({
      LLM_API_KEY: false,
      LLM_BASE_URL: false,
      LLM_MODEL: true,
    })
  })

  it("leaves the other dual-login agents' fields optional", () => {
    for (const type of ["claude", "codex", "gemini"])
      expect(Object.values(required(type)).some(Boolean)).toBe(false)
  })
})

/**
 * `hermes status`, abridged from a real run (hermes-agent 2026-08). Only OAuth
 * providers print "✓ logged in"; one configured with an API key shows up in the
 * Environment block's "Provider:" line, which reads "Auto" with nothing set up.
 */
describe("hermes sign-in probe", () => {
  const spec = HOSTED_LOGIN_AGENTS.hermes
  const status = (provider: string, portal: string) =>
    `◆ Environment\n  Project:      /Users/a/.hermes/hermes-agent\n  Model:        deepseek-v4-pro\n  Provider:     ${provider}\n\n`
    + `◆ API Keys\n  OpenRouter    ✗ (not set)\n  DeepSeek      ✓ sk-b...c41d\n\n`
    + `◆ Auth Providers\n  Nous Portal   ${portal}\n  OpenAI Codex  ✗ not logged in (run: hermes model)\n`

  // Agent test HM-3: the launcher said "not signed in" while Hermes answered.
  it("counts a provider set up with an API key", () => {
    expect(loginVerdict(spec, status("DeepSeek", "✗ not logged in (run: hermes portal)"), 0)).toBe(true)
    expect(loginVerdict(spec, status("Custom endpoint", "✗ not logged in (run: hermes portal)"), 0)).toBe(true)
  })

  it("counts an OAuth sign-in, as before", () => {
    expect(loginVerdict(spec, status("Auto", "✓ logged in"), 0)).toBe(true)
  })

  it("reads nothing configured as signed out, also with CRLF and colour", () => {
    expect(loginVerdict(spec, status("Auto", "✗ not logged in (run: hermes portal)"), 0)).toBe(false)
    const windows = status("Auto", "✗ not logged in (run: hermes portal)").replace(/\n/g, "\r\n")
    expect(loginVerdict(spec, windows, 0)).toBe(false)
    const esc = String.fromCharCode(27)
    const coloured = status(`${esc}[33mAuto${esc}[0m`, "✗ not logged in (run: hermes portal)")
    expect(loginVerdict(spec, coloured, 0)).toBe(false)
  })

  it("does not count a provider whose key is not set", () => {
    const out = status("OpenRouter", "✗ not logged in (run: hermes portal)")
    expect(loginVerdict(spec, out, 0)).toBe(false)
  })

  // The older report's "Provider:" line names what Hermes resolved, which is
  // not the same as holding that provider's credentials.
  describe("older report, no Providers row", () => {
    const out = "✗ not logged in (run: hermes portal)"
    const full = (provider: string, keys: string[], auth: string[] = [`Nous Portal   ${out}`]) =>
      `◆ Environment\n  Model:        some-model\n  Provider:     ${provider}\n\n`
      + `◆ API Keys\n${keys.map((k) => `  ${k}\n`).join("")}\n`
      + `◆ Auth Providers\n${auth.map((a) => `  ${a}\n`).join("")}`

    it("does not count an empty Provider value, also with trailing spaces", () => {
      expect(hermesReady(full("", ["DeepSeek      ✓ sk-b...c41d"]))).toBe(false)
      expect(hermesReady(full("   ", ["DeepSeek      ✓ sk-b...c41d"]))).toBe(false)
      expect(hermesReady("  Provider:    \n  Model:   x\n")).toBe(false)
    })

    it("does not count 'Auto' or 'none'", () => {
      expect(hermesReady(full("Auto", ["DeepSeek      ✓ sk-b...c41d"]))).toBe(false)
      expect(hermesReady(full("none", ["DeepSeek      ✓ sk-b...c41d"]))).toBe(false)
      expect(hermesReady(full("None  ", ["DeepSeek      ✓ sk-b...c41d"]))).toBe(false)
    })

    it("does not count OpenAgents' own per-agent provider", () => {
      expect(hermesReady(full("openagents-hermes1", ["DeepSeek      ✓ sk-b...c41d"]))).toBe(false)
      expect(hermesReady("  Provider:     openagents-hermes1\n")).toBe(false)
    })

    it("needs the ✓ on the named provider's own key row, however it is spelled", () => {
      const glm = (mark: string) => full("Z.AI / GLM", ["OpenRouter    ✓ sk-o...1234", `Z.AI/GLM      ${mark}`])
      expect(hermesReady(glm("✗ (not set)"))).toBe(false)
      expect(hermesReady(glm("✓ sk-z...9f0a"))).toBe(true)
      // Another provider's key, or one whose name only starts the same, is no evidence.
      expect(hermesReady(full("OpenAI", ["OpenAI Codex  ✓ sk-c...1111", "OpenAI        ✗ (not set)"]))).toBe(false)
      expect(hermesReady(full("deepseek", ["DeepSeek      ✓ sk-b...c41d"]))).toBe(true)
    })

    it("reads the 'API-Key Providers' section the same way", () => {
      const report = (mark: string) =>
        `${full("Z.AI / GLM", ["OpenRouter    ✗ (not set)"])}\n◆ API-Key Providers\n  Z.AI / GLM       ${mark}\n`
      expect(hermesReady(report("✗ not configured (run: hermes model)"))).toBe(false)
      expect(hermesReady(report("✓ configured"))).toBe(true)
    })

    it("does not count an OAuth provider that is not logged in", () => {
      const auth = [`Nous Portal   ${out}`, "OpenAI Codex  ✗ not logged in (run: hermes model)"]
      expect(hermesReady(full("OpenAI Codex", ["OpenRouter    ✗ (not set)"], auth))).toBe(false)
      expect(hermesReady(full("Nous Portal", ["OpenRouter    ✗ (not set)"], auth))).toBe(false)
      // Anthropic by login has its row under API Keys, where Hermes also shows a login token.
      expect(hermesReady(full("Anthropic", ["Anthropic     ✗ (not set)"], auth))).toBe(false)
      expect(hermesReady(full("Anthropic", ["Anthropic     ✓ sk-ant-...test"], auth))).toBe(true)
    })

    it("still counts a provider the report has no row for", () => {
      expect(hermesReady(full("Ollama", ["OpenRouter    ✗ (not set)"]))).toBe(true)
    })
  })

  it("lets the summary's Providers row decide over the Provider line", () => {
    const summary = (providers: string) => `  Provider:     Anthropic\n  Providers:    ${providers}\n`
    expect(hermesReady(summary("none connected"))).toBe(false)
    expect(hermesReady(summary("openagents-hermes1"))).toBe(false)
    expect(hermesReady(summary("openagents-hermes1, Anthropic"))).toBe(true)
  })
})
