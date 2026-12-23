import React from "react"
import { Trans, useTranslation } from "react-i18next"
import { ConfirmDialog } from "@renderer/components/ui-kit"
import AgentIcon from "@renderer/components/AgentIcon"
import { displayInstallCommand } from "../../../../shared/npm-install-spec"
import type { CatalogEntry } from "@renderer/types"
import { CommandText } from "./command-text"

interface Props {
  open: boolean
  verb: "install" | "update"
  entry: CatalogEntry | null
  /** What will run, when the launcher knows better than the registry — an
   * update at the user's original install path. */
  command?: string
  /** One line under the command, e.g. that an admin prompt will follow. */
  note?: string
  /**
   * The user's own copy does not start, so a fresh copy goes into the
   * launcher's directory and theirs is left alone. Said in words: no npm
   * command shown here would be the one that runs.
   */
  repair?: boolean
  onConfirm: () => void
  onCancel: () => void
}

function detectPlatform(): "macos" | "linux" | "windows" {
  if (typeof navigator === "undefined") return "linux"
  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes("win")) return "windows"
  if (ua.includes("mac")) return "macos"
  return "linux"
}

/**
 * Two-step confirmation modal that mirrors launcher-legacy's
 * `installCatalogItem()` behaviour — surfacing the exact shell command that
 * is about to run on the user's machine so they can opt out before something
 * touches their PATH / system.
 *
 * Shown by both entry points into an install: the detail page's rail and the
 * catalog row's own Install / Update button.
 */
export function InstallConfirmDialog({
  open,
  verb,
  entry,
  command,
  note,
  repair = false,
  onConfirm,
  onCancel,
}: Props): React.JSX.Element | null {
  const { t } = useTranslation()
  if (!entry) return null

  const platformKey = detectPlatform()
  // Show what will actually run, not what the registry literally says. Updates
  // of npm agents are dispatched with `@latest` pinned, whether the registry
  // command is bare or carries a stale pin of its own (see
  // AgentManager.updateAgentTypeStreaming) — without mirroring that here, this
  // dialog promises a command the launcher does not run.
  const installCmd = repair ? undefined : command || displayInstallCommand(
    entry.install?.[platformKey],
    verb,
    (entry.install as Record<string, unknown> | undefined)
      ?.supported_version as string | undefined,
  )
  const verbLabel = verb === "update"
    ? t("agents.installConfirm.update")
    : t("agents.installConfirm.install")
  const label = entry.label || entry.name

  return (
    <ConfirmDialog
      open={open}
      icon={<AgentIcon type={entry.name} size={40} />}
      title={t("agents.installConfirm.confirmTitle", {
        verb: verbLabel,
        name: label,
      })}
      description={
        <>
          {repair ? (
            <>{t("agents.installConfirm.willRepair", { name: label })}</>
          ) : installCmd ? (
            <>{t("agents.installConfirm.willRunCommand")}</>
          ) : (
            <Trans
              i18nKey="agents.installConfirm.willInstall"
              values={{ verb: verbLabel.toLowerCase(), name: label }}
              components={{ 1: <strong className="text-foreground" /> }}
            />
          )}
          {installCmd && (
            // Breaks between arguments (see CommandText): break-all split
            // "@late / st", and nowrap let an update's --prefix path widen the
            // dialog's grid past its edge.
            <code className="mt-2 block rounded-md bg-muted px-2.5 py-1.5 text-left font-mono text-xs wrap-anywhere whitespace-pre-wrap text-foreground">
              <CommandText command={installCmd} />
            </code>
          )}
          {note && <span className="mt-2 block text-xs">{note}</span>}
        </>
      }
      confirmLabel={verbLabel}
      confirmTestId="install-confirm"
      cancelLabel={t("agents.installConfirm.cancel")}
      destructive={false}
      wide
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  )
}
