'use client';

import { AlertTriangle, CheckCircle2, CircleDashed, LoaderCircle, OctagonAlert, RefreshCw, ShieldCheck } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import type { SafetyChecker, SafetyFinding, SafetyReport, SafetyStatus } from '@/lib/jam-safety';
import { cn } from '@/lib/utils';

const NAMES: Record<SafetyChecker['id'], MessageKey> = { guardrail: 'jamSafety.guardrail', google: 'jamSafety.google' };
const STATUS: Record<SafetyStatus, MessageKey> = {
  passed: 'jamSafety.passed', found: 'jamSafety.found', warning: 'jamSafety.warning', error: 'jamSafety.error',
  not_configured: 'jamSafety.notConfigured', pending: 'jamSafety.checking',
};

function StatusIcon({ status }: { status: SafetyStatus | 'checking' }) {
  if (status === 'checking' || status === 'pending') return <LoaderCircle size={14} className="shrink-0 animate-spin text-muted-foreground" />;
  if (status === 'passed') return <CheckCircle2 size={14} className="shrink-0 text-emerald-600" />;
  if (status === 'found') return <OctagonAlert size={14} className="shrink-0 text-destructive" />;
  if (status === 'warning') return <AlertTriangle size={14} className="shrink-0 text-amber-600" />;
  return <CircleDashed size={14} className="shrink-0 text-muted-foreground" />;
}

/**
 * The safety checks on what a jam would share: one row per independent checker with its state,
 * then what they found, each finding with where it is and its value masked. A secret blocks;
 * the owner leaves that part out, edits it, or (our own checker only) says it isn't a secret.
 */
export function JamSafetyCheck({ report, state, onRecheck, onShow, onIgnore, className, bare = false }: {
  /** Already narrowed to the current selection (see applySelection). */
  report: SafetyReport | null;
  state: 'checking' | 'ready' | 'failed';
  onRecheck?: () => void;
  /** Take the owner to the part a finding is in. */
  onShow?: (where: string) => void;
  onIgnore?: (finding: SafetyFinding, ignored: boolean) => void;
  className?: string;
  /** Under a heading that already names it (the setup page's section): no title of its own. */
  bare?: boolean;
}) {
  const t = useT();
  const checking = state === 'checking';
  const rows: { id: SafetyChecker['id']; status: SafetyStatus | 'checking'; count: number }[] = (['guardrail', 'google'] as const).map((id) => {
    const checker = report?.checkers.find((c) => c.id === id);
    return { id, status: checking ? 'checking' : checker?.status ?? 'error', count: checker?.findings.filter((f) => !f.ignored).length ?? 0 };
  });
  const findings = checking ? [] : (report?.checkers ?? []).flatMap((c) => c.findings);
  const unread = checking ? [] : report?.unread ?? [];
  return (
    <section className={cn('space-y-2 border-t pt-3', className)} aria-label={t('jamSafety.title')} data-jam-safety={checking ? 'checking' : report?.blocked ? 'blocked' : state}>
      <div className="flex items-center gap-1.5">
        {bare ? <span className="flex-1" /> : <>
          <ShieldCheck size={14} className="shrink-0 text-muted-foreground" />
          <h3 className="flex-1 text-sm font-semibold">{t('jamSafety.title')}</h3>
        </>}
        {onRecheck && !checking && (
          <button type="button" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={onRecheck} data-jam-safety-recheck="">
            <RefreshCw size={11} />{t('jamSafety.recheck')}
          </button>
        )}
      </div>
      <ul className="space-y-1">
        {rows.map((row) => (
          <li key={row.id} className="flex items-center gap-2 text-xs" data-jam-safety-checker={row.id} data-status={row.status}>
            <StatusIcon status={row.status} />
            <span className="min-w-0 flex-1 truncate">{t(NAMES[row.id])}</span>
            <span className={cn('shrink-0 text-muted-foreground', row.status === 'found' && 'font-medium text-destructive', row.status === 'warning' && 'text-amber-700')}>
              {row.status === 'checking' ? t('jamSafety.checking')
                : row.status === 'found' || row.status === 'warning' ? t('jamSafety.foundCount', { count: row.count })
                : t(STATUS[row.status])}
            </span>
          </li>
        ))}
      </ul>
      {state === 'failed' && !checking && <p className="text-xs text-muted-foreground">{t('jamSafety.failed')}</p>}
      {findings.length > 0 && (
        <ul className="max-h-40 space-y-1.5 overflow-y-auto" data-jam-safety-findings="">
          {findings.map((f) => (
            <li key={`${f.id}-${f.where}`} className={cn('rounded-lg border px-2.5 py-1.5 text-xs',
              f.blocking ? 'border-destructive/40 bg-destructive/5' : 'bg-muted/40', f.ignored && 'opacity-70')}
              data-jam-safety-finding={f.id} data-blocking={f.blocking ? '' : undefined}>
              <p className="break-words">
                <span className="font-medium">{f.type}</span> <code className="rounded bg-background px-1 font-mono text-[11px]">{f.masked}</code>
                <span className="text-muted-foreground"> · {f.label}</span>
              </p>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground">
                <span>{f.ignored ? t('jamSafety.ignored') : f.kind === 'secret' ? t('jamSafety.secretBlocks') : t('jamSafety.personalWarns')}</span>
                {onShow && <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => onShow(f.where)}>{t('jamSafety.show')}</button>}
                {onIgnore && f.overridable && (
                  <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => onIgnore(f, !f.ignored)} data-jam-safety-ignore="">
                    {f.ignored ? t('jamSafety.undoIgnore') : t('jamSafety.notASecret')}
                  </button>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
      {unread.length > 0 && <p className="break-words text-xs text-muted-foreground" data-jam-safety-unread="">{t('jamSafety.unread', { names: unread.map((u) => u.label).join(', ') })}</p>}
      {!checking && state === 'ready' && findings.length === 0 && <p className="text-xs text-muted-foreground">{t('jamSafety.clean')}</p>}
    </section>
  );
}
