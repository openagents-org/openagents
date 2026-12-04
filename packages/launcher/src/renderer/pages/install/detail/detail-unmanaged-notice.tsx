import React, { useState } from "react"
import { Check, Copy, Info } from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@renderer/components/ui/alert"
import { Button } from "@renderer/components/ui/button"
import type { AgentUpdateTarget, CatalogEntry } from "@renderer/types"

/**
 * What this screen does to an agent the user installed themselves.
 *
 * The launcher only removes what it put under `~/.openagents/`, so a copy the
 * user installed (npm -g, Homebrew, a vendor installer) has no Uninstall
 * button — and without a word about it, that reads as a broken page.
 *
 * Updating depends on how the copy was installed. An npm global install is
 * updated at its original install path (see main/agents/original-install),
 * asking for admin rights where the path needs them. Anything else cannot be
 * updated where it is, so Update installs a managed copy beside it. No removal
 * command is offered: the registry only says how the launcher would install
 * the agent, not how the user did, so for a Homebrew or vendor install it
 * named the wrong tool.
 */
export function UnmanagedNotice({
  entry,
  binaryPath,
  target,
}: {
  entry: CatalogEntry
  /** Resolved from the health probe; absent when the probe hasn't answered. */
  binaryPath: string | null
  /** Where Update will go; null until the launcher has answered. */
  target: AgentUpdateTarget | null
}): React.JSX.Element {
  const { t } = useTranslation()
  const name = entry.label || entry.name
  const original = target?.kind === "original" ? target : null

  return (
    <Alert>
      <Info className="text-warning" />
      <AlertTitle>{t("agents.unmanaged.title")}</AlertTitle>
      <AlertDescription className="min-w-0">
        {target && (
          <p className="m-0">
            {original
              ? t("agents.unmanaged.originalBody", { name })
              : target.kind === "managed" && target.reason === "broken"
                ? t("agents.unmanaged.brokenBody", { name })
                : t("agents.unmanaged.managedBody", { name })}
            {original?.elevation === "prompt" &&
              ` ${t("agents.unmanaged.adminPrompt")}`}
          </p>
        )}

        <PathLine
          label={t("agents.unmanaged.installPath")}
          value={original?.prefix || binaryPath}
        />

        {original?.elevation === "manual" && (
          <CommandBox
            hint={t("agents.unmanaged.adminManual")}
            command={original.command}
          />
        )}
      </AlertDescription>
    </Alert>
  )
}

function PathLine({
  label,
  value,
}: {
  label: string
  value: string | null | undefined
}): React.JSX.Element | null {
  if (!value) return null
  return (
    <p
      className="m-0 mt-2 truncate font-mono text-xs text-muted-foreground"
      title={value}
    >
      <span className="font-sans">{label}</span>
      {value}
    </p>
  )
}

function CommandBox({
  hint,
  command,
}: {
  hint: string
  command: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      /* Clipboard denied — the command is on screen and selectable anyway. */
    }
  }

  return (
    <>
      <p className="m-0 mt-2.5 text-xs text-muted-foreground">{hint}</p>
      <div className="mt-1.5 flex items-center gap-1.5 rounded-md border bg-background py-1 pr-1 pl-2.5 text-foreground">
        <code
          className="min-w-0 flex-1 truncate font-mono text-xs"
          title={command}
        >
          {command}
        </code>
        <Button
          size="icon-xs"
          variant="ghost"
          onClick={copy}
          title={t("agents.quickStart.copyCommand")}
          aria-label={t("agents.quickStart.copyCommand")}
        >
          {copied ? <Check className="text-success" /> : <Copy />}
        </Button>
      </div>
    </>
  )
}
