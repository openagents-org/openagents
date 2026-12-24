#!/usr/bin/env node
// Puts the HOSTED Workspace front end where the installer picks it up from
// (workspace/frontend/dist-desktop), instead of building this repository's own.
//
// The openagents.org installers are built here, but the front end they show is
// the hosted one, which is built and published by the hosted repository to the
// feed installed launchers update from. This takes that same published build:
// it reads the feed's signed manifest, accepts it only when the signature
// verifies against the keys compiled into the launcher
// (src/main/bundle-ota/manifest.ts), downloads the archive, checks its hash and
// size, and unpacks it. So the bundle inside a fresh install is one the
// launcher would also have accepted over the air.
//
// Node built-ins only. Used by build-workspace.mjs when
// OPENAGENTS_WORKSPACE_BUNDLE=hosted.
import { createHash, createPublicKey, verify } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { gunzipSync } from "node:zlib"

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, "..", "..", "..")

const BLOCK = 512
const MAX_ENTRIES = 20_000
const MAX_BYTES = 256 * 1024 * 1024
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/

/** One source of truth: the constants the launcher itself is compiled with. */
function constantFrom(file, pattern, what) {
  const match = readFileSync(join(here, "..", "src", ...file), "utf-8").match(pattern)
  if (!match) throw new Error(`could not read ${what} from src/${file.join("/")}`)
  return match[1]
}

export function launcherTrustedKeys() {
  const list = constantFrom(["main", "bundle-ota", "manifest.ts"], /const TRUSTED_KEYS = \[([^\]]*)\]/, "TRUSTED_KEYS")
  const keys = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])
  if (!keys.length) throw new Error("TRUSTED_KEYS is empty")
  return keys
}

export function launcherFeedUrl() {
  return constantFrom(["main", "bundle-ota", "manifest.ts"], /export const DEFAULT_BUNDLE_FEED = "([^"]+)"/, "DEFAULT_BUNDLE_FEED")
}

export function launcherHostApi() {
  return Number(constantFrom(["shared", "workspace-bundle.ts"], /export const WORKSPACE_HOST_API = (\d+)/, "WORKSPACE_HOST_API"))
}

const positive = (v) => Number.isSafeInteger(v) && v > 0

/** The manifest of a published `latest.json`, or an error: the same rules as verifyManifest in manifest.ts. */
export function verifyManifest(doc, keys) {
  if (!doc || typeof doc.payload !== "string" || typeof doc.signature !== "string") {
    throw new Error("the feed is not a signed manifest")
  }
  const payload = Buffer.from(doc.payload, "utf-8")
  const signature = Buffer.from(doc.signature, "base64")
  const trusted = keys.some((key) => {
    try {
      return verify(null, payload, createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), signature)
    } catch {
      return false
    }
  })
  if (!trusted) throw new Error("the feed's signature does not verify against the launcher's keys")
  const m = JSON.parse(doc.payload)
  const ok =
    m && m.schema === 1 && typeof m.version === "string" && VERSION.test(m.version) &&
    typeof m.commit === "string" && m.commit.length <= 80 && positive(m.committedAt) &&
    Number.isSafeInteger(m.minHostApi) && m.minHostApi >= 0 &&
    typeof m.archive === "string" && m.archive && m.archive.length <= 300 &&
    typeof m.sha256 === "string" && /^[0-9a-f]{64}$/.test(m.sha256) && positive(m.size)
  if (!ok) throw new Error("the signed manifest is malformed")
  return m
}

function text(block, offset, length) {
  const raw = block.subarray(offset, offset + length)
  const end = raw.indexOf(0)
  return raw.subarray(0, end < 0 ? length : end).toString("utf-8")
}

function octal(block, offset, length) {
  const value = text(block, offset, length).trim()
  if (!/^[0-7]*$/.test(value)) throw new Error("malformed number in tar header")
  return value ? parseInt(value, 8) : 0
}

function safeRelative(name) {
  if (!name || name.includes("\0") || name.includes("\\")) return null
  if (name.startsWith("/") || /^[a-zA-Z]:/.test(name)) return null
  const parts = name.split("/").filter((part) => part && part !== ".")
  if (!parts.length || parts.includes("..")) return null
  return parts.join("/")
}

/** The reader of src/main/bundle-ota/tar.ts: plain ustar, regular files only, nothing that leaves the folder. */
export function readTar(buffer) {
  const entries = []
  let offset = 0
  let total = 0
  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK)
    if (header.every((byte) => byte === 0)) return entries
    let sum = 0
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]
    if (sum !== octal(header, 148, 8)) throw new Error("tar header checksum mismatch")
    const prefix = text(header, 345, 155)
    const base = text(header, 0, 100)
    const name = prefix ? `${prefix}/${base}` : base
    const type = header[156]
    const size = octal(header, 124, 12)
    offset += BLOCK
    if (type === 0x35) continue
    if (type !== 0x30 && type !== 0) throw new Error(`unsupported tar entry for ${name}`)
    const safe = safeRelative(name)
    if (!safe) throw new Error(`unsafe path in archive: ${name}`)
    if (offset + size > buffer.length) throw new Error("tar archive is truncated")
    total += size
    if (entries.length >= MAX_ENTRIES || total > MAX_BYTES) throw new Error("archive is too large")
    entries.push({ name: safe, data: buffer.subarray(offset, offset + size) })
    offset += Math.ceil(size / BLOCK) * BLOCK
  }
  throw new Error("tar archive has no end marker")
}

async function download(url, tries = 4) {
  let last
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(120_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      last = err
      await new Promise((done) => setTimeout(done, 3000 * (attempt + 1)))
    }
  }
  throw new Error(`${url}: ${last?.message ?? last}`)
}

/**
 * Fetch, verify and unpack the hosted bundle into `dest` (emptied first).
 * Returns its manifest. `read` is injectable so the tests need no network.
 */
export async function fetchHostedBundle({ feed, keys, hostApi, dest, read = download }) {
  const manifest = verifyManifest(JSON.parse((await read(feed)).toString("utf-8")), keys)
  if (manifest.minHostApi > hostApi) {
    throw new Error(`the hosted front end needs launcher bridge ${manifest.minHostApi}; this launcher provides ${hostApi}`)
  }
  const archive = await read(new URL(manifest.archive, feed).toString())
  if (archive.length !== manifest.size || createHash("sha256").update(archive).digest("hex") !== manifest.sha256) {
    throw new Error("the downloaded archive does not match the signed manifest")
  }
  const entries = readTar(gunzipSync(archive, { maxOutputLength: MAX_BYTES + 64 * BLOCK }))
  const info = entries.find((e) => e.name === "bundle-info.json")
  const described = info ? JSON.parse(info.data.toString("utf-8")) : null
  if (!described || described.version !== manifest.version || described.commit !== manifest.commit ||
      described.committedAt !== manifest.committedAt) {
    throw new Error("the archive does not hold the build its manifest describes")
  }
  rmSync(dest, { recursive: true, force: true })
  for (const entry of entries) {
    const target = join(dest, ...entry.name.split("/"))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, entry.data)
  }
  return { ...manifest, files: entries.length }
}

async function main() {
  const feed = process.env.OPENAGENTS_WORKSPACE_BUNDLE_FEED?.trim() || launcherFeedUrl()
  const dest = join(repo, "workspace", "frontend", "dist-desktop")
  const got = await fetchHostedBundle({ feed, keys: launcherTrustedKeys(), hostApi: launcherHostApi(), dest })
  console.log(`Hosted Workspace bundle ${got.version} (commit ${got.commit.slice(0, 9)}, ${got.files} files) -> ${dest}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Could not fetch the hosted Workspace bundle: ${err.message}`)
    process.exit(1)
  })
}
