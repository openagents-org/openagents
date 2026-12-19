import { session, systemPreferences } from "electron"

import { webBase } from "./auth/endpoints"
import { WORKSPACE_HOST, WORKSPACE_PARTITION, WORKSPACE_SCHEME } from "./workspace-bundle"
import { slog } from "./bootstrap/startup-log"

/**
 * Who may use the microphone inside the Workspace view, and when the system is
 * asked for it.
 *
 * Only the Workspace app itself, in its own top-level page: voice control in
 * the monitor view. A page shown inside it (an artifact, a web preview, a
 * shared browser) never gets the microphone, whatever it asks for.
 *
 * The system prompt is raised here, at the moment the page asks — which the
 * Workspace only does when the person switches voice control on. Nothing at
 * start-up touches the microphone, so nobody is asked before they press the
 * button.
 */
export function mayUseMicrophone(requestingUrl: string | undefined, isMainFrame: boolean, workspaceWeb: string): boolean {
  if (!isMainFrame || !requestingUrl) return false
  let origin: string
  try {
    const url = new URL(requestingUrl)
    origin = `${url.protocol}//${url.host}`
  } catch {
    return false
  }
  if (origin === `${WORKSPACE_SCHEME}://${WORKSPACE_HOST}`) return true
  try {
    const web = new URL(workspaceWeb)
    return web.protocol === "https:" && origin === `${web.protocol}//${web.host}`
  } catch {
    return false
  }
}

export function installMicrophonePermission(): void {
  const ses = session.fromPartition(WORKSPACE_PARTITION)
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
    // Everything else stays as it was without a handler: granted.
    if (permission !== "media") { callback(true); return }
    const media = details as { mediaTypes?: string[]; requestingUrl?: string; isMainFrame: boolean }
    const wantsAudio = (media.mediaTypes ?? []).includes("audio")
    const wantsVideo = (media.mediaTypes ?? []).includes("video")
    if (!wantsAudio || wantsVideo || !mayUseMicrophone(media.requestingUrl, media.isMainFrame, webBase())) {
      slog(`[microphone] refused media request (${(media.mediaTypes ?? []).join("+") || "none"}) from ${media.requestingUrl ?? "unknown"}`)
      callback(false)
      return
    }
    if (process.platform !== "darwin") { callback(true); return }
    // macOS: shows the system prompt the first time, and answers from the
    // person's earlier choice after that.
    systemPreferences.askForMediaAccess("microphone").then(
      (granted) => { slog(`[microphone] macOS access ${granted ? "granted" : "refused"}`); callback(granted) },
      () => callback(false),
    )
  })
}
