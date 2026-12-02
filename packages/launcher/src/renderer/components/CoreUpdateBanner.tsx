import React from "react"
import { useTranslation } from "react-i18next"
import { Loader2, RefreshCw } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import { useLauncherUpdate } from "../hooks/useLauncherUpdate"
import { useToasts } from "../hooks/useToast"
import { useAgentsStore } from "../store/agents"
import { useUiStore } from "../store/ui"

/**
 * Offers a newer OpenAgents Core (the agent connector) while the app runs.
 *
 * The core only updated itself when the app started, and the periodic check
 * that finds a newer one sent its result to a store nothing read. A computer
 * that kept the app open for weeks kept running a core whose bugs were long
 * fixed, and kept reporting them.
 *
 * Updating restarts the agents, which stops anything they are doing, so it
 * waits for the user's click. It gives way to an app update on its automatic
 * path: restarting into a new app version updates the core as well, and two
 * banners in one place would cover each other.
 */
export function CoreUpdateBanner({
  inline = false,
}: {
  /** Drawn inside the Workspace header; see LauncherUpdateBanner. */
  inline?: boolean
} = {}): React.JSX.Element | null {
  const { t } = useTranslation()
  const { showToast } = useToasts()
  const info = useAgentsStore((s) => s.coreUpdateInfo)
  const updating = useAgentsStore((s) => s.coreUpdating)
  const dismissed = useAgentsStore((s) => s.coreUpdateDismissed)
  const dismiss = useAgentsStore((s) => s.dismissCoreUpdate)
  const runCoreUpdate = useAgentsStore((s) => s.runCoreUpdate)
  const promptOpen = useUiStore((s) => s.updatePromptOpen)
  const { state: appUpdate } = useLauncherUpdate()

  // Only while the app update is on its automatic path, which is when its own
  // banner is up (LauncherUpdateBanner). With automatic updates off, that
  // banner never shows and the app may not be updated for a long time: the
  // people this offer is most for.
  const appUpdatePending =
    !!appUpdate?.autoDownload &&
    (appUpdate.status === "available" ||
      appUpdate.status === "downloading" ||
      appUpdate.status === "downloaded")
  if (!info || appUpdatePending || promptOpen) return null
  if (!updating && dismissed === info.latest) return null

  const update = async (): Promise<void> => {
    const result = await runCoreUpdate()
    if (result.success) {
      showToast(
        t("settings.updates.coreUpdated", { version: result.version || info.latest }),
        "success",
      )
    } else if (result.error !== "already updating") {
      showToast(
        t("settings.updates.coreUpdateFailed", { error: result.error || "" }),
        "error",
      )
    }
  }

  return (
    <div
      className={
        inline
          ? "flex h-7 min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2 [&_button]:py-0.5"
          : "absolute top-(--mode-bar-h) left-1/2 z-50 mt-3 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-3 rounded-lg border border-border bg-card px-4 py-2 shadow-lg"
      }
    >
      <span className="shrink-0">
        {updating ? (
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
        ) : (
          <RefreshCw className="h-4 w-4 text-primary" />
        )}
      </span>
      <span className="min-w-0 truncate text-sm text-foreground">
        {updating
          ? t("settings.updates.coreBannerUpdating", { version: info.latest })
          : t("settings.updates.coreBannerAvailable", { version: info.latest })}
      </span>
      {!updating && (
        <div className="flex shrink-0 items-center gap-2">
          <Button size="xs" onClick={() => void update()}>
            {t("settings.updates.bannerUpdateNow")}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => dismiss(info.latest)}
          >
            {t("settings.updates.bannerDismiss")}
          </Button>
        </div>
      )}
    </div>
  )
}
