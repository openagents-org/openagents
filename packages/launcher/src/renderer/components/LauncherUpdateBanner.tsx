import React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@renderer/components/ui/button"
import { AlertTriangle, Download, RefreshCw } from "lucide-react"
import { useLauncherUpdate } from "../hooks/useLauncherUpdate"
import { useUiStore } from "../store/ui"
import { useAccountStore } from "../store/account"
import { UpdatePill } from "./update-pill"

/**
 * App-wide update offer, as a pill in the title bar (see UpdatePill). Update state used to be visible only inside
 * Settings → Updates, so a user sitting on the dashboard had no idea a new
 * version existed — the first signal was an OS toast well after the download
 * had already finished.
 *
 * It now surfaces the whole lifecycle: as soon as a new version is *found* the
 * banner appears with a one-click "update now" that starts the download and
 * drops the user on Settings → Updates to watch progress; while downloading it
 * shows live percent; once staged it becomes "restart & install".
 *
 * Dismiss is per state+version, so hiding the "available" prompt doesn't also
 * suppress the far more actionable "ready to install" one for that version.
 * It also lives in the UI store rather than in local state, so clicking the
 * "update ready" notification can bring a dismissed banner back.
 */
export function LauncherUpdateBanner(): React.JSX.Element | null {
  const { t } = useTranslation()
  const { state, download, install } = useLauncherUpdate()
  const [open, setOpen] = React.useState(false)
  const openSettingsSection = useUiStore((s) => s.openSettingsSection)
  const dismissed = useUiStore((s) => s.updateBannerDismissed)
  const setDismissed = useUiStore((s) => s.dismissUpdateBanner)
  const appMode = useAccountStore((s) => s.mode)

  // Settings → Updates says all of this in full, with a real progress bar and
  // the buttons to go with it. Repeating it over the same page is noise — and
  // the offer's own "what's new" leads here, so it would otherwise survive the
  // click that was supposed to answer it. Leaving the page brings it back,
  // download still running or not: it is not dismissed, just deferring to the
  // page that outranks it.
  const onUpdatesPage = useUiStore(
    (s) => s.visibleSettingsSection === "updates",
  )
  // Same reasoning for the prompt: it is this offer in full, with the release
  // notes and the buttons that act on it.
  const promptOpen = useUiStore((s) => s.updatePromptOpen)

  const status = state?.status
  const version = state?.latestVersion ?? ""
  const isLive =
    status === "available" ||
    status === "downloading" ||
    status === "downloaded"
  // Identity of what's on screen right now. Changing status (or version)
  // re-shows the offer even if the previous stage was dismissed.
  const key = isLive ? `${status}:${version}` : null

  // This offer is the automatic path's UI: it reports a download that is
  // already happening, on the strength of a preference the user has given. With
  // automatic downloads off, nothing is happening and nothing has been agreed —
  // the prompt asks, and an offer alongside it would just be a second, weaker
  // copy of the same question.
  if (state && !state.autoDownload) return null
  if (onUpdatesPage || promptOpen) return null
  if (!state || state.pendingReleaseLoading || !isLive || !key || dismissed === key) return null

  const goToUpdates = (): void => {
    setOpen(false)
    // Settings lives on the This Computer side of the window.
    if (appMode === "workspace") useAccountStore.getState().exitWorkspace()
    openSettingsSection("updates")
  }
  const later = (
    <Button variant="outline" onClick={() => { setDismissed(key); setOpen(false) }}>
      {t("settings.updates.bannerDismiss")}
    </Button>
  )
  // "A new version exists" is not a reason to update; what it changes is.
  const whatsNew = (
    <Button variant="outline" onClick={goToUpdates}>
      {t("settings.updates.bannerWhatsNew")}
    </Button>
  )

  // The in-app installer already failed twice for this version (a non-ASCII
  // Windows profile path is the usual cause). Retrying it would fail the same
  // way, so send the user to the download page instead.
  const installBroken =
    !!state.installFailedVersion && state.installFailedVersion === version

  let icon = <Download data-icon="inline-start" />
  let label = t("settings.updates.appPillAvailable", { version })
  let title = t("settings.updates.appDialogAvailableTitle", { version })
  let description = t("settings.updates.appDialogAvailableDescription")
  let footer: React.JSX.Element

  if (installBroken) {
    icon = <AlertTriangle data-icon="inline-start" className="text-destructive" />
    label = t("settings.updates.appPillFailed")
    title = t("settings.updates.bannerInstallFailed", { version })
    description = t("settings.updates.appDialogFailedDescription")
    footer = (
      <>
        {later}
        <Button onClick={() => { setOpen(false); window.api.openExternal(state.downloadUrl) }}>
          {t("settings.updates.downloadPage")}
        </Button>
      </>
    )
  } else if (status === "downloading") {
    icon = <Download data-icon="inline-start" className="animate-pulse" />
    label = t("settings.updates.appPillDownloading", { percent: state.percent ?? 0 })
    description = t("settings.updates.bannerDownloading", { version, percent: state.percent ?? 0 })
    footer = <>{later}{whatsNew}</>
  } else if (status === "downloaded") {
    icon = <RefreshCw data-icon="inline-start" />
    label = t("settings.updates.appPillReady")
    title = t("settings.updates.appDialogReadyTitle", { version })
    description = t("settings.updates.appDialogReadyDescription")
    footer = (
      <>
        {later}
        {whatsNew}
        <Button onClick={() => { setOpen(false); void install() }}>
          {t("settings.updates.actionRestartInstall")}
        </Button>
      </>
    )
  } else {
    footer = (
      <>
        {later}
        {whatsNew}
        <Button
          onClick={() => {
            // Start the download AND show it, so the progress the user was just
            // promised is on screen rather than behind a second click.
            void download()
            goToUpdates()
          }}
        >
          {t("settings.updates.bannerUpdateNow")}
        </Button>
      </>
    )
  }

  return (
    <UpdatePill
      testId="launcher-update-pill"
      icon={icon}
      label={label}
      title={title}
      description={description}
      footer={footer}
      open={open}
      onOpenChange={setOpen}
    />
  )
}
