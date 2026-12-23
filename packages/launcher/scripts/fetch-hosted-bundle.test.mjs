// node --test: the hosted-bundle fetch accepts exactly what the release key signed.
import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { fetchHostedBundle, launcherFeedUrl, launcherHostApi, launcherTrustedKeys } from "./fetch-hosted-bundle.mjs"
import { buildRelease } from "./pack-workspace-bundle.mjs"

const FEED = "https://feed.test/workspace-bundle/desktop/latest.json"

function published({ minHostApi = 1 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hosted-bundle-"))
  const dir = join(root, "dist")
  mkdirSync(join(dir, "assets"), { recursive: true })
  writeFileSync(join(dir, "index.html"), "<!doctype html>")
  writeFileSync(join(dir, "assets", "index-abc.js"), "console.log('hosted')")
  writeFileSync(join(dir, "bundle-info.json"), JSON.stringify({
    schema: 1, version: "20261223.000000-abcdef0", commit: "abcdef0", committedAt: 1_800_000_000_000, minHostApi,
  }))
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const out = join(root, "out")
  buildRelease({ dir, out, privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) })
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64")
  // Serves the feed folder as the CDN would.
  const read = async (url) => {
    assert.ok(url.startsWith("https://feed.test/workspace-bundle/desktop/"), url)
    return readFileSync(join(out, ...url.slice("https://feed.test/workspace-bundle/desktop/".length).split("/")))
  }
  return { root, out, key, read }
}

test("unpacks a bundle the trusted key signed, replacing what was there", async () => {
  const { root, key, read } = published()
  const dest = join(root, "dest")
  mkdirSync(dest)
  writeFileSync(join(dest, "stale.txt"), "from an earlier build")
  const got = await fetchHostedBundle({ feed: FEED, keys: [key], hostApi: 2, dest, read })
  assert.equal(got.version, "20261223.000000-abcdef0")
  assert.equal(readFileSync(join(dest, "assets", "index-abc.js"), "utf-8"), "console.log('hosted')")
  assert.equal(JSON.parse(readFileSync(join(dest, "bundle-info.json"), "utf-8")).commit, "abcdef0")
  assert.equal(existsSync(join(dest, "stale.txt")), false)
})

test("refuses a manifest signed with another key, and leaves the folder alone", async () => {
  const { root, read } = published()
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64")
  const dest = join(root, "dest")
  await assert.rejects(fetchHostedBundle({ feed: FEED, keys: [other], hostApi: 2, dest, read }), /signature does not verify/)
  assert.equal(existsSync(dest), false)
})

test("refuses an archive that is not the one the manifest names", async () => {
  const { root, key, read } = published()
  const tampered = async (url) => {
    const data = await read(url)
    return url.endsWith(".tar.gz") ? Buffer.concat([data, Buffer.from([0])]) : data
  }
  await assert.rejects(
    fetchHostedBundle({ feed: FEED, keys: [key], hostApi: 2, dest: join(root, "dest"), read: tampered }),
    /does not match the signed manifest/,
  )
})

test("refuses a front end that needs a newer launcher bridge than this build has", async () => {
  const { root, key, read } = published({ minHostApi: 9 })
  await assert.rejects(fetchHostedBundle({ feed: FEED, keys: [key], hostApi: 2, dest: join(root, "dest"), read }), /needs launcher bridge 9/)
})

test("reads the feed, keys and bridge version the launcher is compiled with", () => {
  assert.match(launcherFeedUrl(), /^https:\/\/.+\/latest\.json$/)
  assert.ok(launcherTrustedKeys().length >= 1)
  assert.ok(launcherHostApi() >= 1)
})
