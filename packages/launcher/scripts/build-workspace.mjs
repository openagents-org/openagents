#!/usr/bin/env node
// The Workspace front end the installer ships, then the check that it is there.
//
//   default                               build this repository's own (open source)
//   OPENAGENTS_WORKSPACE_BUNDLE=hosted    take the published hosted build
//                                         (fetch-hosted-bundle.mjs); what the
//                                         openagents.org release installers use
import { spawnSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, "..", "..", "..")
const mode = (process.env.OPENAGENTS_WORKSPACE_BUNDLE || "source").trim()

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (mode === "hosted") {
  run(process.execPath, [join(here, "fetch-hosted-bundle.mjs")])
} else if (mode === "source") {
  // npm is a .cmd on Windows, which needs a shell; the folder goes in as cwd so no path is quoted.
  run("npm", ["run", "build:desktop"], { cwd: join(repo, "workspace", "frontend"), shell: process.platform === "win32" })
} else {
  console.error(`OPENAGENTS_WORKSPACE_BUNDLE must be "hosted" or "source", not "${mode}"`)
  process.exit(1)
}
run(process.execPath, [join(here, "check-workspace-bundle.mjs")])
