'use client';

import { useId, useState } from 'react';
import { AlertTriangle, ChevronDown, RefreshCw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { useT } from '@/lib/i18n';
import { useProbeBannerOpen } from '@/lib/probe-banner-store';
import { probeDetailLines, probeReasonKey } from '@/lib/probe-failure';
import { cn } from '@/lib/utils';
import { CopyMessageButton } from './copy-message-button';
import type { AgentProbeEntry } from './use-agent-probes';

export type FailingProbe = { name: string; label: string; entry: AgentProbeEntry; dismissKey: string };

/** The banner never takes more than this from the messages; the rest scrolls inside it. */
const SCROLL = 'max-h-[min(16rem,35dvh)] overflow-y-auto overscroll-contain';

/**
 * Failing smoke tests — a participant's last health check failed, so it will
 * likely not answer even if it shows online. One line however many agents
 * fail: a single failure is that line, several fold behind a count. The
 * device's own error text and advice wait under "Details".
 */
export function ProbeFailureBanner({ failing, retesting, onRetest, onDismiss }: {
  failing: FailingProbe[];
  retesting: Set<string>;
  onRetest: (name: string, nodeId: string, prevAt: string) => void;
  onDismiss: (keys: string[]) => void;
}) {
  const t = useT();
  const [open, setOpen] = useProbeBannerOpen();
  // Kept here, not in the row: a row moves when the list shrinks to one.
  const [openDetails, setOpenDetails] = useState<ReadonlySet<string>>(new Set());
  if (failing.length === 0) return null;

  const row = (probe: FailingProbe, alone: boolean) => (
    <ProbeFailureRow
      key={probe.dismissKey}
      probe={probe}
      alone={alone}
      busy={retesting.has(probe.name)}
      detailsOpen={openDetails.has(probe.dismissKey)}
      onToggleDetails={() => setOpenDetails((previous) => {
        const next = new Set(previous);
        if (!next.delete(probe.dismissKey)) next.add(probe.dismissKey);
        return next;
      })}
      onRetest={() => onRetest(probe.name, probe.entry.nodeId, probe.entry.probe.at)}
      onDismiss={() => onDismiss([probe.dismissKey])}
    />
  );
  const strip = 'shrink-0 border-b border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive lg:px-4';

  if (failing.length === 1) return <div data-probe-banner className={cn(strip, SCROLL)}>{row(failing[0], true)}</div>;

  return (
    <Collapsible data-probe-banner open={open} onOpenChange={setOpen} className={strip}>
      <div className="flex items-center gap-2">
        <AlertTriangle className="size-4 shrink-0" />
        <CollapsibleTrigger className="flex min-h-6 min-w-0 flex-1 items-center gap-1 rounded text-left font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          <span role="status" className="truncate">{t('chat.probeFailingCount', { count: failing.length })}</span>
          <ChevronDown className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-180')} />
        </CollapsibleTrigger>
        <CloseButton label={t('chat.probeDismissAll')} onClick={() => onDismiss(failing.map((probe) => probe.dismissKey))} />
      </div>
      <CollapsibleContent className={cn('divide-y divide-destructive/15 pl-6', SCROLL)}>
        {failing.map((probe) => row(probe, false))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ProbeFailureRow({ probe, alone, busy, detailsOpen, onToggleDetails, onRetest, onDismiss }: {
  probe: FailingProbe;
  /** The only failure: the row is the whole banner and says what is wrong in full. */
  alone: boolean;
  busy: boolean;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onRetest: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const detailsId = useId();
  const reason = t(probeReasonKey(probe.entry.probe.code));
  const lines = probeDetailLines(probe.entry.probe);
  return (
    <div data-probe-failure={probe.name} className="py-0.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {alone && <AlertTriangle className="size-4 shrink-0" />}
        <span role={alone ? 'status' : undefined} className="min-w-32 flex-1 wrap-anywhere">
          <span className="font-medium">{alone ? t('chat.probeFailing', { agent: probe.label }) : probe.label}</span>
          {' · '}{reason}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {lines.length > 0 && (
            <Button variant="ghost" size="xs" onClick={onToggleDetails} aria-expanded={detailsOpen} aria-controls={detailsId}>
              {t('chat.probeDetails')}
              <ChevronDown data-icon="inline-end" className={cn('transition-transform', detailsOpen && 'rotate-180')} />
            </Button>
          )}
          <Button variant="outline" size="xs" onClick={onRetest} disabled={busy}>
            {busy ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}
            {busy ? t('chat.probeRetesting') : t('chat.probeRetest')}
          </Button>
          <CloseButton label={t('common.close')} onClick={onDismiss} />
        </span>
      </div>
      {detailsOpen && lines.length > 0 && (
        <div id={detailsId} className="my-1 flex items-start gap-2 rounded-md bg-background/60 py-1 pr-1 pl-2">
          <div className="min-w-0 flex-1 space-y-0.5 py-0.5 wrap-anywhere select-text">
            {lines.map((line, i) => <p key={i}>{line}</p>)}
          </div>
          <CopyMessageButton text={[`${probe.label} · ${reason}`, ...lines].join('\n')} label={t('chat.probeCopyDetails')} />
        </div>
      )}
    </div>
  );
}

function CloseButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <WithTooltip label={label}>
      <Button variant="ghost" size="icon-xs" onClick={onClick} aria-label={label}>
        <X aria-hidden="true" />
      </Button>
    </WithTooltip>
  );
}
