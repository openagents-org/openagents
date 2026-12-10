import React from "react"
import { useTranslation } from "react-i18next"
import { ClipboardCopy, FolderOpen, Loader2, RefreshCw } from "lucide-react"

import { Button } from "@renderer/components/ui/button"
import { useAgentsStore } from "@renderer/store/agents"
import { formatBytes } from "@renderer/lib/format"
import { SettingsCard, Row, InfoRow } from "../components/settings-card"
import type { RuntimeInfo, SystemInfo } from "@renderer/types"
import type { SettingsPaths } from "../use-settings-state"
import type { ToastType } from "@renderer/hooks/useToast"
import { coreUpdateError } from "@renderer/lib/core-update"

interface Props {
  runtimeInfo: RuntimeInfo | null
  systemInfo: SystemInfo | null
  paths: SettingsPaths
  launcherVersion: string
  showToast: (msg: string, type?: ToastType) => void
}

const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
}

export function RuntimeSection({
  runtimeInfo,
  systemInfo,
  paths,
  launcherVersion,
  showToast,
}: Props): React.JSX.Element {
  const { t } = useTranslation()

  const coreUpToDate =
    !!runtimeInfo?.latestVersion &&
    runtimeInfo.coreVersion === runtimeInfo.latestVersion
  // The button follows main's own offer, which only names a NEWER core: the
  // "available" line above also shows when npm trails the core in the app.
  const coreUpdateOffered = useAgentsStore((s) => !!s.coreUpdateInfo)
  const coreUpdating = useAgentsStore((s) => s.coreUpdating)
  const runCoreUpdate = useAgentsStore((s) => s.runCoreUpdate)
  const updateCore = async (): Promise<void> => {
    const offered = useAgentsStore.getState().coreUpdateInfo?.latest
    const result = await runCoreUpdate()
    if (result.success) {
      showToast(
        t("settings.updates.coreUpdated", { version: result.version || offered || runtimeInfo?.latestVersion || "" }),
        "success",
      )
    } else if (result.error !== "already updating") {
      showToast(t("settings.updates.coreUpdateFailed", { error: coreUpdateError(t, result) }), "error")
    }
  }

  const memUsed = systemInfo ? systemInfo.totalMemory - systemInfo.freeMemory : 0
  const memPercent = systemInfo
    ? Math.round((memUsed / systemInfo.totalMemory) * 100)
    : 0

  const copyDiagnostics = async (): Promise<void> => {
    const lines = [
      `Launcher: ${launcherVersion}`,
      `Core: ${runtimeInfo?.coreVersion ?? "n/a"} (latest ${runtimeInfo?.latestVersion ?? "n/a"})`,
      `Node: ${runtimeInfo?.nodeVersion ?? "n/a"} · npm: ${runtimeInfo?.npmVersion ?? "n/a"}`,
      systemInfo
        ? `OS: ${PLATFORM_NAMES[systemInfo.platform] ?? systemInfo.platform} ${systemInfo.osRelease} (${systemInfo.arch})`
        : "OS: n/a",
      systemInfo
        ? `CPU: ${systemInfo.cpuModel ?? "n/a"} × ${systemInfo.cpuCount}`
        : "CPU: n/a",
      systemInfo
        ? `Memory: ${formatBytes(memUsed)} / ${formatBytes(systemInfo.totalMemory)}`
        : "Memory: n/a",
      systemInfo
        ? `Electron ${systemInfo.electronVersion} · Chrome ${systemInfo.chromeVersion} · packaged=${systemInfo.packaged}`
        : "",
      `Logs: ${paths.logs ?? "n/a"}`,
    ].filter(Boolean)
    try {
      await navigator.clipboard.writeText(lines.join("\n"))
      showToast(t("settings.runtime.diagnosticsCopied"), "success")
    } catch {
      showToast(t("settings.runtime.diagnosticsCopyFailed"), "error")
    }
  }

  return (
    <>
      {/* The poll interval belongs to the whole page — three of the four cards
          below are live readings — so it is stated once, up here, instead of
          under the one card that used to carry it. */}
      <p className="mb-4 flex items-center gap-1.5 text-xs text-muted-foreground">
        <RefreshCw className="size-3" />
        {t("settings.runtime.refreshNote")}
      </p>

      <SettingsCard title={t("settings.runtime.versionsGroup")}>
        {/* A version is the whole answer when all is well — that it shows at
            all says it is installed — so a row adds words only for what needs
            the reader: a missing runtime, or a Core behind the latest. A
            "Fine" chip on every row said nothing and, being of different
            widths, pushed the versions out of line. */}
        <InfoRow
          label={t("settings.runtime.nodejs")}
          value={runtimeInfo?.nodeVersion || <Missing />}
          mono
        />
        <InfoRow
          label={t("settings.runtime.npm")}
          value={runtimeInfo?.npmVersion ? `v${runtimeInfo.npmVersion}` : <Missing />}
          mono
        />
        <InfoRow
          label={t("settings.runtime.coreLibrary")}
          value={runtimeInfo?.coreVersion ? `v${runtimeInfo.coreVersion}` : <Missing />}
          mono
          trailing={
            runtimeInfo?.coreVersion && runtimeInfo.latestVersion && !coreUpToDate ? (
              <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full bg-warning" />
                  {t("settings.runtime.updateTo", { version: runtimeInfo.latestVersion })}
                </span>
                {/* Said and not offered, the newer core waited for the next
                    app start, however far off that was. */}
                {coreUpdateOffered && (
                  <Button size="xs" variant="outline" disabled={coreUpdating} onClick={() => void updateCore()}>
                    {coreUpdating && <Loader2 className="size-3 animate-spin" />}
                    {t("settings.runtime.updateNow")}
                  </Button>
                )}
              </span>
            ) : undefined
          }
        />
      </SettingsCard>

      {/* The machine, not the app: Electron and Chrome versions belong to the
          build identity and are listed on About instead. */}
      <SettingsCard title={t("settings.runtime.systemGroup")}>
        {systemInfo ? (
          <>
            <InfoRow
              label={t("settings.runtime.os")}
              value={`${PLATFORM_NAMES[systemInfo.platform] ?? systemInfo.platform} ${systemInfo.osRelease}`}
            />
            <InfoRow label={t("settings.runtime.arch")} value={systemInfo.arch} mono />
            <InfoRow
              label={t("settings.runtime.cpu")}
              value={`${systemInfo.cpuModel ?? "—"} × ${systemInfo.cpuCount}`}
            />
            <InfoRow
              label={t("settings.runtime.totalMemory")}
              value={formatBytes(systemInfo.totalMemory)}
            />
            {systemInfo.diskFree !== null && (
              <InfoRow
                label={t("settings.runtime.diskFree")}
                value={formatBytes(systemInfo.diskFree)}
                hint={
                  systemInfo.diskTotal
                    ? t("settings.runtime.diskTotal", {
                        total: formatBytes(systemInfo.diskTotal),
                      })
                    : undefined
                }
              />
            )}
          </>
        ) : (
          <p className="py-2 text-xs text-muted-foreground">{t("common.loading")}</p>
        )}
      </SettingsCard>

      <SettingsCard title={t("settings.runtime.healthGroup")}>
        <Row
          label={t("settings.runtime.systemMemory")}
          desc={
            systemInfo
              ? t("settings.runtime.memoryUsage", {
                  used: formatBytes(memUsed),
                  total: formatBytes(systemInfo.totalMemory),
                })
              : t("common.loading")
          }
        >
          <span className="text-xs font-medium tabular-nums">{memPercent}%</span>
        </Row>
        <InfoRow
          label={t("settings.runtime.appMemory")}
          value={systemInfo ? formatBytes(systemInfo.appMemory) : "—"}
        />
        <InfoRow
          label={t("settings.runtime.appCpu")}
          value={systemInfo ? `${systemInfo.appCpu.toFixed(1)}%` : "—"}
        />
        <InfoRow
          label={t("settings.runtime.uptime")}
          value={systemInfo ? formatUptime(systemInfo.uptime) : "—"}
        />
      </SettingsCard>

      <SettingsCard title={t("settings.runtime.diagnosticsGroup")}>
        <Row
          label={t("settings.runtime.openLogs")}
          desc={t("settings.runtime.openLogsDesc")}
        >
          <Button
            size="sm"
            variant="outline"
            disabled={!paths.logs}
            onClick={() => paths.logs && void window.api.showPath(paths.logs)}
          >
            <FolderOpen />
            {t("common.reveal")}
          </Button>
        </Row>
        <Row
          label={t("settings.runtime.copyDiagnostics")}
          desc={t("settings.runtime.copyDiagnosticsDesc")}
        >
          <Button size="sm" variant="outline" onClick={() => void copyDiagnostics()}>
            <ClipboardCopy />
            {t("settings.runtime.copy")}
          </Button>
        </Row>
      </SettingsCard>
    </>
  )
}

/** In place of a version: not on this machine, in the words that need acting on. */
function Missing(): React.JSX.Element {
  const { t } = useTranslation()
  return <span className="font-sans text-destructive">{t("common.notInstalled")}</span>
}

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}
