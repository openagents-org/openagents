import React, { useEffect, useRef, useState } from "react"
import { ArrowLeft } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Button } from "@renderer/components/ui/button"
import type { CatalogEntry } from "@renderer/types"
import type { ToastType } from "@renderer/hooks/useToast"

import { isJobBusy } from "../entry-meta"
import { DetailActions } from "./detail-actions"
import { DetailHeader } from "./detail-header"
import { DetailOverview } from "./detail-overview"
import { DetailProgress } from "./detail-progress"
import { DetailQuickStart } from "./detail-quick-start"
import { DetailRail } from "./detail-rail"
import { DetailScreenshots } from "./detail-screenshots"
import { DetailSection } from "./detail-section"
import { DetailVersions, MAX_VERSIONS } from "./detail-versions"
import { InstallConfirmDialog } from "./install-confirm-dialog"
import { UninstallDialog } from "./uninstall-dialog"
import { useAgentDetail } from "./use-agent-detail"
import { useUpdateTarget } from "./use-update-target"

interface Props {
  entry: CatalogEntry
  onBack: () => void
  /** The back button's words; the marketplace by default. */
  backLabel?: string
  onAfterInstall: (entry: CatalogEntry) => void
  /** Open the setup form on this type: the one way an agent is created. */
  onAddAgent: (entry: CatalogEntry) => void
  showToast: (msg: string, type?: ToastType) => void
}

/**
 * Agent detail page. The actions sit under the header, where the eye starts;
 * below them one document in the main column — overview, progress, first
 * commands, version history — and the facts to check in the right rail.
 */
export default function AgentDetail({
  entry,
  onBack,
  backLabel,
  onAfterInstall,
  onAddAgent,
  showToast,
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const detail = useAgentDetail({ entry, onAfterInstall, showToast })
  const updateTarget = useUpdateTarget(entry, detail.job?.phase)
  const original = updateTarget?.kind === "original" ? updateTarget : null
  const repair = updateTarget?.kind === "managed" && updateTarget.reason === "broken"
  const [confirmInstall, setConfirmInstall] = useState<"install" | "update" | null>(
    null,
  )
  const [confirmUninstall, setConfirmUninstall] = useState(false)

  // Reset scroll on agent change so a deep dive doesn't inherit scroll state.
  // The document column owns the scrollbar now, so it is the thing to reset —
  // the page around it never moves.
  const documentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Assigning scrollTop rather than calling scrollTo(): the jump should be
    // instant anyway, and this is the one of the two that jsdom implements.
    if (documentRef.current) documentRef.current.scrollTop = 0
  }, [entry.name])

  // Keep the progress block on screen once it has appeared, until the user
  // navigates away — otherwise it flashes in and out as phases transition.
  const [progressSticky, setProgressSticky] = useState(false)
  const busy = isJobBusy(detail.job)
  useEffect(() => setProgressSticky(false), [entry.name])
  useEffect(() => {
    if (busy) setProgressSticky(true)
  }, [busy])
  // A finished job stays visible while the page is open (progressSticky), and a
  // FAILED one stays visible even after navigating away and back: its log and
  // its remedy are the only record of what went wrong, and the store keeps the
  // job around for exactly that reason. Without the `error` clause the block —
  // "Copy log" included — vanished the moment the user left the page.
  const showProgress =
    !!detail.job &&
    detail.job.verb !== "uninstall" &&
    (busy || progressSticky || detail.job.phase === "error")

  const installedAtLabel = detail.installed?.installedAt
    ? new Date(detail.installed.installedAt).toLocaleString()
    : entry.installed && !detail.installed
      ? t("agents.header.externalInstall")
      : null

  return (
    <section className="flex h-full min-h-0 flex-col">
      {/* Pinned: which agent you are looking at, and the way back out. Only
          the document column below scrolls. */}
      <div className="mx-auto w-full max-w-7xl shrink-0 px-9 pt-5">
        <Button size="sm" variant="ghost" className="mb-3 -ml-2" onClick={onBack}>
          <ArrowLeft />
          {backLabel ?? t("agents.detail.back")}
        </Button>

        <DetailHeader
          entry={entry}
          loading={detail.loading}
          currentVersion={detail.currentVersion}
          latestVersion={detail.latestVersion}
          homepage={entry.homepage || detail.changelog.homepage}
          github={entry.github}
          docs={entry.docs}
          installedAtLabel={installedAtLabel}
        >
          <DetailActions
            entry={entry}
            loading={detail.loading}
            installed={detail.installed}
            job={detail.job}
            currentVersion={detail.currentVersion}
            latestVersion={detail.latestVersion}
            updateBlocked={
              updateTarget?.kind === "original" &&
              updateTarget.elevation === "manual"
            }
            onInstall={() => setConfirmInstall("install")}
            onUpdate={() => setConfirmInstall("update")}
            onUninstall={() => setConfirmUninstall(true)}
            onRollback={detail.startRollback}
            onAddAgent={() => onAddAgent(entry)}
          />
        </DetailHeader>
      </div>

      {/* Below `lg` there is no room for two columns, so the whole area
          becomes one scroller instead. */}
      <div className="mx-auto flex w-full min-h-0 max-w-7xl flex-1 flex-col gap-6 overflow-y-auto px-9 py-6 lg:flex-row lg:gap-8 lg:overflow-hidden">
        {/* The padding is clearance for what a card draws OUTSIDE its own box:
            the openagents skin lifts one 4px on hover and drops a 6px offset
            shadow, and `overflow-y: auto` forces `overflow-x` to `auto` too,
            so without room on all four sides the scroller clips both. The
            negative top margin gives the lift its 4px back without moving the
            content down. Harmless on the default skin, whose blurred shadow
            was being clipped here as well, just less visibly. */}
        <div
          ref={documentRef}
          className="flex min-w-0 flex-col gap-6 lg:-mt-1 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:pt-1 lg:pr-2 lg:pb-2"
        >
          <DetailSection title={t("agents.readme.overview")}>
            <DetailOverview entry={entry} />
            <DetailScreenshots
              screenshots={(entry.screenshots || []).filter(Boolean) as string[]}
              demoUrl={entry.demo_url || entry.demo}
              altPrefix={entry.label || entry.name}
            />
          </DetailSection>

          {showProgress && detail.job && (
            <DetailProgress
              job={detail.job}
              onCopyLog={detail.copyLog}
              onRetry={
                detail.job.phase === "error"
                  ? () =>
                      detail.startInstall(
                        detail.job?.verb === "update" ? "update" : "install",
                      )
                  : undefined
              }
            />
          )}

          <DetailSection title={t("agents.quickStart.title")}>
            <DetailQuickStart entry={entry} showToast={showToast} />
          </DetailSection>

          <DetailSection
            title={t("agents.changelog.title")}
            action={
              detail.changelog.versions.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {t("agents.changelog.recent", {
                    count: Math.min(detail.changelog.versions.length, MAX_VERSIONS),
                  })}
                </span>
              )
            }
          >
            <DetailVersions
              versions={detail.changelog.versions}
              loading={detail.changelog.loading}
              error={detail.changelog.error}
              entry={entry}
              currentVersion={detail.currentVersion}
            />
          </DetailSection>
        </div>

        {/* Same clearance as the document column — its top card sits flush
            against the scroller's edge and would have its hover lift sliced
            off. The left edge needs it too: Card's outline is a ring drawn
            outside the box, and the scroller clipped it there. */}
        <DetailRail
          className="lg:-mt-1 lg:-ml-1 lg:min-h-0 lg:w-72 lg:shrink-0 lg:overflow-y-auto lg:pt-1 lg:pr-2 lg:pb-2 lg:pl-1"
          entry={entry}
          installed={detail.installed}
          binaryPath={detail.binaryPath}
          updateTarget={updateTarget}
        />
      </div>

      <InstallConfirmDialog
        open={!!confirmInstall}
        verb={confirmInstall || "install"}
        entry={entry}
        command={original?.command}
        repair={repair && confirmInstall === "update"}
        note={
          original?.elevation === "prompt"
            ? t("agents.unmanaged.adminPrompt")
            : undefined
        }
        onConfirm={() => {
          const verb = confirmInstall
          setConfirmInstall(null)
          if (verb) void detail.startInstall(verb)
        }}
        onCancel={() => setConfirmInstall(null)}
      />

      <UninstallDialog
        entry={confirmUninstall ? entry : null}
        onConfirm={(wipeEnv) => {
          setConfirmUninstall(false)
          void detail.startUninstall(wipeEnv)
        }}
        onCancel={() => setConfirmUninstall(false)}
      />
    </section>
  )
}
