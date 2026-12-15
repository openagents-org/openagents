import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"

import { useUiStore } from "@renderer/store/ui"
import type { UpdaterState } from "../types"
import { LauncherUpdateBanner } from "./LauncherUpdateBanner"

const BASE: UpdaterState = {
  status: "downloading",
  currentVersion: "1.0.0",
  latestVersion: "1.1.0",
  percent: 40,
  bytesPerSecond: 0,
  releaseNotes: null,
  error: null,
  supported: true,
  downloadUrl: "https://example.com",
  installFailedVersion: null,
  pendingRelease: null,
  autoDownload: true,
}

function mount(state: UpdaterState): Record<string, ReturnType<typeof vi.fn>> {
  const api = {
    getUpdaterState: vi.fn().mockResolvedValue(state),
    onUpdaterEvent: vi.fn().mockReturnValue(() => {}),
    downloadLauncherUpdate: vi.fn().mockResolvedValue(state),
    installLauncherUpdate: vi.fn().mockResolvedValue(true),
  }
  ;(window as unknown as { api: Record<string, ReturnType<typeof vi.fn>> }).api = api
  render(<LauncherUpdateBanner />)
  return api
}

const pill = (): HTMLElement | null => screen.queryByTestId("launcher-update-pill")

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

describe("LauncherUpdateBanner", () => {
  beforeEach(() => {
    useUiStore.setState({ updateBannerDismissed: null, updatePromptOpen: false })
  })

  it("reports a download that automatic updates started", async () => {
    mount(BASE)
    await settle()
    // Two or three words in the bar; the version and the rest in the dialog.
    expect(pill()?.textContent).toMatch(/40%/)
    fireEvent.click(pill()!)
    expect(screen.getByRole("dialog").textContent).toMatch(/1\.1\.0/)
  })

  it("restarts into a downloaded version from the dialog", async () => {
    const api = mount({ ...BASE, status: "downloaded" })
    await settle()
    fireEvent.click(pill()!)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /restart/i }))
    })
    expect(api.installLauncherUpdate).toHaveBeenCalledTimes(1)
  })

  it("puts Later off for that version and stage", async () => {
    mount(BASE)
    await settle()
    fireEvent.click(pill()!)
    fireEvent.click(screen.getByRole("button", { name: /later/i }))
    expect(pill()).toBeNull()
  })

  it("stays away entirely when automatic downloads are off — the prompt does the asking", async () => {
    mount({ ...BASE, status: "available", autoDownload: false })
    await settle()
    expect(pill()).toBeNull()
  })

  it("keeps quiet behind the prompt", async () => {
    useUiStore.setState({ updatePromptOpen: true })
    mount(BASE)
    await settle()
    expect(pill()).toBeNull()
  })
})
