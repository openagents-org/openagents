import React from "react"
import { useTranslation } from "react-i18next"
import { Loader2, RefreshCw } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import { useLauncherUpdate } from "../hooks/useLauncherUpdate"
import { useToasts } from "../hooks/useToast"
import { useAgentsStore } from "../store/agents"
import { useUiStore } from "../store/ui"
import { coreUpdateError } from "@renderer/lib/core-update"
import { UpdatePill } from "./update-pill"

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
 * offers side by side would ask the same thing twice.
 *
 * A pill in the title bar, the offer itself in a dialog (see UpdatePill).
 */
export function CoreUpdateBanner(): React.JSX.Element | null {
  const { t } = useTranslation()
  const { showToast } = useToasts()
  const [open, setOpen] = React.useState(false)
  const info = useAgentsStore((s) => s.coreUpdateInfo)
  const updating = useAgentsStore((s) => s.coreUpdating)
  const dismissed = useAgentsStore((s) => s.coreUpdateDismissed)
  const dismiss = useAgentsStore((s) => s.dismissCoreUpdate)
  const runCoreUpdate = useAgentsStore((s) => s.runCoreUpdate)
  const promptOpen = useUiStore((s) => s.updatePromptOpen)
  const { state: appUpdate } = useLauncherUpdate()

  // Only while the app update is on its automatic path, which is when its own
  // offer is up (LauncherUpdateBanner). With automatic updates off, that
  // offer never shows and the app may not be updated for a long time: the
  // people this offer is most for.
  const appUpdatePending =
    !!appUpdate?.autoDownload &&
    (appUpdate.status === "available" ||
      appUpdate.status === "downloading" ||
      appUpdate.status === "downloaded")
  if (!info || appUpdatePending || promptOpen) return null
  if (!updating && dismissed === info.latest) return null

  const update = async (): Promise<void> => {
    setOpen(false)
    const result = await runCoreUpdate()
    if (result.success) {
      showToast(
        t("settings.updates.coreUpdated", { version: result.version || info.latest }),
        "success",
      )
    } else if (result.error !== "already updating") {
      showToast(
        t("settings.updates.coreUpdateFailed", { error: coreUpdateError(t, result) }),
        "error",
      )
    }
  }

  return (
    <UpdatePill
      testId="core-update-pill"
      icon={updating ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <RefreshCw data-icon="inline-start" />}
      label={updating
        ? t("settings.updates.corePillUpdating")
        : t("settings.updates.corePill", { version: info.latest })}
      disabled={updating}
      open={open && !updating}
      onOpenChange={setOpen}
      title={t("settings.updates.coreDialogTitle", { version: info.latest })}
      description={t("settings.updates.coreDialogDescription", { current: info.current })}
      footer={
        <>
          <Button variant="outline" onClick={() => { dismiss(info.latest); setOpen(false) }}>
            {t("settings.updates.bannerDismiss")}
          </Button>
          <Button onClick={() => void update()}>{t("settings.updates.bannerUpdateNow")}</Button>
        </>
      }
    />
  )
}
