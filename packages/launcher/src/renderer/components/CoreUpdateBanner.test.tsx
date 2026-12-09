import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"

import { useAgentsStore } from "@renderer/store/agents"
import { useUiStore } from "@renderer/store/ui"
import type { UpdaterState } from "../types"
import { CoreUpdateBanner } from "./CoreUpdateBanner"

const IDLE: UpdaterState = {
  status: "idle",
  currentVersion: "1.0.0",
  latestVersion: null,
  percent: 0,
  bytesPerSecond: 0,
  releaseNotes: null,
  error: null,
  supported: true,
  downloadUrl: "https://example.com",
  installFailedVersion: null,
  pendingRelease: null,
  autoDownload: true,
}

function mount(
  appUpdate: UpdaterState = IDLE,
  updateCore = vi.fn().mockResolvedValue({ success: true, version: "0.2.252" }),
): ReturnType<typeof vi.fn> {
  ;(window as unknown as { api: Record<string, ReturnType<typeof vi.fn>> }).api = {
    getUpdaterState: vi.fn().mockResolvedValue(appUpdate),
    onUpdaterEvent: vi.fn().mockReturnValue(() => {}),
    updateCore,
  }
  render(<CoreUpdateBanner />)
  return updateCore
}

/** The offer is a pill in the bar; its buttons are in the dialog it opens. */
function openOffer(): void {
  fireEvent.click(screen.getByTestId("core-update-pill"))
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

describe("CoreUpdateBanner", () => {
  beforeEach(() => {
    useUiStore.setState({ updatePromptOpen: false })
    useAgentsStore.setState({
      coreUpdateInfo: { current: "0.2.215", latest: "0.2.252" },
      coreUpdating: false,
      coreUpdateDismissed: null,
    })
  })

  it("offers the newer core the periodic check found", async () => {
    mount()
    await settle()
    expect(screen.getByText(/0\.2\.252/)).toBeTruthy()
  })

  it("updates on the click and clears the offer once it worked", async () => {
    const updateCore = mount()
    await settle()
    openOffer()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /update now/i }))
    })
    await settle()
    expect(updateCore).toHaveBeenCalledTimes(1)
    expect(useAgentsStore.getState().coreUpdateInfo).toBeNull()
    expect(screen.queryByTestId("core-update-pill")).toBeNull()
  })

  it("keeps the offer when the update failed", async () => {
    mount(IDLE, vi.fn().mockResolvedValue({ success: false, error: "offline" }))
    await settle()
    openOffer()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /update now/i }))
    })
    await settle()
    expect(useAgentsStore.getState().coreUpdateInfo).not.toBeNull()
    expect(useAgentsStore.getState().coreUpdating).toBe(false)
  })

  it("keeps the offer when npm finished but an older core still loads", async () => {
    mount(
      IDLE,
      vi.fn().mockResolvedValue({
        success: false,
        version: "0.2.215",
        error: "v0.2.252 was installed, but v0.2.215 is still the one that loads",
        pending: { current: "0.2.215", latest: "0.2.252" },
      }),
    )
    await settle()
    openOffer()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /update now/i }))
    })
    await settle()
    expect(useAgentsStore.getState().coreUpdateInfo).toEqual({ current: "0.2.215", latest: "0.2.252" })
  })

  it("goes away when main withdraws the offer", async () => {
    mount()
    await settle()
    await act(async () => {
      useAgentsStore.getState().setCoreUpdateInfo(null)
    })
    expect(screen.queryByText(/0\.2\.252/)).toBeNull()
  })

  it("stays put off for that version after Later", async () => {
    mount()
    await settle()
    openOffer()
    fireEvent.click(screen.getByRole("button", { name: /later/i }))
    expect(screen.queryByText(/0\.2\.252/)).toBeNull()
  })

  it("gives way to an app update on its automatic path", async () => {
    mount({ ...IDLE, status: "downloaded", latestVersion: "1.1.0" })
    await settle()
    expect(screen.queryByText(/0\.2\.252/)).toBeNull()
  })

  it("still shows when automatic app updates are off", async () => {
    mount({ ...IDLE, status: "available", latestVersion: "1.1.0", autoDownload: false })
    await settle()
    expect(screen.getByText(/0\.2\.252/)).toBeTruthy()
  })
})
