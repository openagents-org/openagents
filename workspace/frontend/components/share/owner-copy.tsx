'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, BookOpen, Check, ChevronDown, Cloud, FileText, Power, RotateCw, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { useFormatters, useT, type MessageKey } from '@/lib/i18n';
import { fetchJamCopy, retryJamCopy, setJamCopyPower, type JamCopy, type JamCredentials } from '@/lib/jam-api';
import { cn } from '@/lib/utils';

/** How often the block re-reads the copy while it is being set up. */
export const COPY_POLL_MS = 4000;

export interface OwnerCopyClient {
  load: () => Promise<JamCopy | null>;
  retry: () => Promise<JamCopy>;
  power: (on: boolean) => Promise<JamCopy>;
}

export function ownerCopyClient(creds: JamCredentials): OwnerCopyClient {
  return { load: () => fetchJamCopy(creds), retry: () => retryJamCopy(creds), power: (on) => setJamCopyPower(creds, on) };
}

/**
 * The jam's cloud copy for its owner. `undefined` while loading, `null` when the
 * jam's agent runs on the owner's computer (there is no copy). Re-read every few
 * seconds while the copy waits for its pack or is being checked, so the block
 * follows the hand-over without a reload.
 */
export function useOwnerCopy(client: OwnerCopyClient | null, pollMs = COPY_POLL_MS) {
  const [copy, setCopy] = useState<JamCopy | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const clientRef = useRef(client);
  clientRef.current = client;
  const hasClient = !!client;
  const settling = copy?.status === 'waiting_for_pack' || copy?.status === 'checking';
  useEffect(() => {
    if (!hasClient) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = async () => {
      try {
        const next = await clientRef.current!.load();
        if (!active) return;
        setCopy(next);
        setLoadFailed(false);
      } catch {
        if (active) setLoadFailed(true);
      }
    };
    if (settling) timer = setTimeout(() => { void read(); }, pollMs);
    else if (copy === undefined || attempt > 0) void read();
    return () => { active = false; if (timer) clearTimeout(timer); };
    // `copy` itself re-arms the poll: each read sets a new object while it is settling.
  }, [hasClient, settling, copy, attempt, pollMs]);
  const reload = useCallback(() => { setCopy(undefined); setAttempt((n) => n + 1); }, []);
  return { copy, setCopy, loadFailed, reload };
}

const STATUS_KEY: Record<JamCopy['status'], MessageKey> = {
  waiting_for_pack: 'jamCopy.ownerStatusWaiting',
  checking: 'jamCopy.ownerStatusChecking',
  ready: 'jamCopy.ownerStatusReady',
  failed: 'jamCopy.ownerStatusFailed',
  off: 'jamCopy.ownerStatusOff',
};

/**
 * The owner's "Cloud copy" block: the copy's state in plain words, what its pack
 * holds, what is still missing during the hand-over, Retry after a failure, and
 * a switch to turn it off or on. Renders nothing when the jam has no copy.
 */
export function OwnerCopyCard({ client, pollMs }: { client: OwnerCopyClient | null; pollMs?: number }) {
  const t = useT();
  const { formatFileSize } = useFormatters();
  const { copy, setCopy, loadFailed, reload } = useOwnerCopy(client, pollMs);
  const [busy, setBusy] = useState<'retry' | 'power' | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!client) return null;
  if (copy === undefined) {
    // Quiet until we know there is a copy: most jams have none, and a failed first read says so only then.
    return loadFailed ? (
      <div className="flex items-center gap-2 rounded-xl border bg-background/70 p-2 text-xs text-muted-foreground shadow-xs" data-owner-copy="load-failed">
        <span className="min-w-0 flex-1">{t('jamCopy.ownerLoadFailed')}</span>
        <Button size="xs" variant="outline" className="bg-background" onClick={reload}>{t('jamCopy.ownerRetryLoad')}</Button>
      </div>
    ) : null;
  }
  if (copy === null) return null;

  const act = async (kind: 'retry' | 'power', action: () => Promise<JamCopy>) => {
    setBusy(kind); setError(null);
    try {
      setCopy(await action());
    } catch (e) {
      // The server explains a refusal ("already being checked", "the pack is over 50 MB").
      const refused = e instanceof GuestThreadError && e.status !== null && e.status >= 400 && e.status < 500 && e.message;
      setError(refused || t('jamCopy.ownerActionFailed'));
    } finally {
      setBusy(null);
    }
  };

  const status = copy.status;
  const on = status !== 'off';
  const bad = status === 'failed';
  const pack = copy.pack;
  const progress = copy.progress;
  const missing = [
    ...(progress?.missingFiles ?? []).map((name) => t('jamCopy.ownerMissingFile', { name })),
    ...(progress?.missingSkills ?? []).map((name) => t('jamCopy.ownerMissingSkill', { name })),
    ...(progress && progress.wantsKnowledge && !progress.knowledge ? [t('jamCopy.ownerMissingKnowledge')] : []),
  ];
  // Selected but never handed over when the pack was sealed: the copy runs without them.
  const leftOut = [...(pack?.missing?.missingFiles ?? []), ...(pack?.missing?.missingSkills ?? [])];
  const line = 'flex min-w-0 items-start gap-1.5 [&_svg]:mt-0.5 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground';

  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-background/70 p-2 text-xs shadow-xs" data-owner-copy={status}>
      <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
        <span className="flex items-center gap-1.5 font-medium text-sidebar-foreground/70"><Cloud className="size-3.5" aria-hidden="true" />{t('jamCopy.ownerHeading')}</span>
        <span className={cn('flex items-center gap-1 font-medium', bad ? 'text-destructive' : status === 'ready' ? 'text-success' : 'text-muted-foreground')} role="status" data-owner-copy-status="">
          {(status === 'checking' || status === 'waiting_for_pack') && <Spinner className="size-3" />}
          {status === 'ready' && <Check className="size-3.5" aria-hidden="true" />}
          {bad && <AlertTriangle className="size-3.5" aria-hidden="true" />}
          {status === 'off' && <Power className="size-3.5" aria-hidden="true" />}
          {t(STATUS_KEY[status] ?? 'jamCopy.ownerStatusChecking')}
        </span>
      </div>

      {status === 'waiting_for_pack' && (
        <div className="flex flex-col gap-1 px-1 text-muted-foreground" data-owner-copy-waiting="">
          <p>{t('jamCopy.ownerWaitingBody')}</p>
          {missing.length > 0 && (
            <>
              <p className="font-medium text-foreground/80">{t('jamCopy.ownerMissing')}</p>
              <ul className="list-disc pl-4" data-owner-copy-missing="">{missing.map((item) => <li key={item} className="break-all">{item}</li>)}</ul>
            </>
          )}
          {/* The agent's session may be gone: the owner can start the copy with what has arrived. */}
          <Button size="xs" variant="outline" className="mt-1 self-start bg-background text-foreground" disabled={!!busy} onClick={() => void act('retry', client.retry)} data-owner-copy-start="">
            {busy === 'retry' ? <Spinner data-icon="inline-start" /> : null}
            {t(missing.length > 0 ? 'jamCopy.ownerStartWithout' : 'jamCopy.ownerStartNow')}
          </Button>
        </div>
      )}
      {status === 'checking' && <p className="px-1 text-muted-foreground" data-owner-copy-checking={copy.retrying ? 'retrying' : 'checking'}>{t(copy.retrying ? 'jamCopy.ownerRetryingBody' : 'jamCopy.ownerCheckingBody')}</p>}
      {bad && (
        <div className="flex flex-col gap-1.5 px-1" data-owner-copy-failed="">
          <p className="break-words text-destructive" role="alert">{copy.error || t('jamCopy.ownerFailedFallback')}</p>
          {missing.length > 0 && <ul className="list-disc pl-4 text-muted-foreground" data-owner-copy-missing="">{missing.map((item) => <li key={item} className="break-all">{item}</li>)}</ul>}
          <Button size="xs" variant="outline" className="self-start bg-background" disabled={!!busy} onClick={() => void act('retry', client.retry)} data-owner-copy-retry="">
            {busy === 'retry' ? <Spinner data-icon="inline-start" /> : <RotateCw data-icon="inline-start" />}
            {busy === 'retry' ? t('jamCopy.ownerRetrying') : t('jamCopy.ownerRetry')}
          </Button>
        </div>
      )}

      {pack && (
        // One line says what the copy knows; the rest (version, size, each file) opens on a click.
        <details className="group rounded-lg bg-muted/40 px-2 py-1.5" data-owner-copy-pack="">
          <summary className="flex cursor-pointer list-none items-start gap-1.5 [&::-webkit-details-marker]:hidden" data-owner-copy-knows="">
            <BookOpen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{t('jamCopy.ownerKnows', { items: [
              t('jamCopy.ownerPackMessages', { count: pack.excerpts }),
              ...(pack.knowledge_chars > 0 ? [t('jamCopy.ownerKnowsKnowledge')] : []),
              ...(pack.files.length > 0 ? [t('jamCopy.ownerPackFiles', { count: pack.files.length })] : []),
              ...(pack.skills.length > 0 ? [t('jamCopy.ownerPackSkills', { count: pack.skills.length })] : []),
            ].join(', ') })}</span>
            <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden="true" />
          </summary>
          <div className="mt-1.5 flex flex-col gap-1 border-t pt-1.5" data-owner-copy-pack-details="">
            <p className="flex flex-wrap items-baseline justify-between gap-x-2 text-muted-foreground">
              <span>{t('jamCopy.ownerPack')}{copy.packVersion ? ` · ${t('jamCopy.ownerPackVersion', { version: copy.packVersion })}` : ''}</span>
              <span className="tabular-nums">{t('jamCopy.ownerPackSize', { size: formatFileSize(pack.bytes) })}</span>
            </p>
            {pack.files.length > 0 && (
              <div className={line}><FileText aria-hidden="true" />
                <ul className="min-w-0 flex-1 text-muted-foreground" data-owner-copy-files="">
                  {pack.files.map((file) => (
                    <li key={file.name} className="flex min-w-0 gap-2"><span className="min-w-0 flex-1 truncate" title={file.name}>{file.name}</span><span className="shrink-0 tabular-nums">{formatFileSize(file.bytes)}</span></li>
                  ))}
                </ul>
              </div>
            )}
            {pack.skills.length > 0 && (
              <p className={line}><Sparkles aria-hidden="true" /><span className="min-w-0 break-words text-muted-foreground" data-owner-copy-skills="">{pack.skills.join(', ')}</span></p>
            )}
            {pack.knowledge_chars === 0 && <p className="text-muted-foreground">{t('jamCopy.ownerPackNoKnowledge')}</p>}
            <p className="text-muted-foreground">{t('jamCopy.ownerPackVisible')}</p>
          </div>
        </details>
      )}
      {pack && leftOut.length > 0 && <p className="break-words px-1 text-warning" data-owner-copy-left-out="">{t('jamCopy.ownerPackNotIncluded', { names: leftOut.join(', ') })}</p>}
      {copy.hasSavedFiles && <p className="px-1 text-muted-foreground" data-owner-copy-saved="">{t('jamCopy.ownerSavedFiles')}</p>}

      {/* Off and on: not while the pack is on its way or being checked (nothing to switch yet). */}
      {(status === 'ready' || status === 'off') && (
        <label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 hover:bg-sidebar-accent">
          <span className="min-w-0 flex-1">
            <span className="block font-medium">{t('jamCopy.ownerPower')}</span>
            <span className="block text-muted-foreground">{on ? t('jamCopy.ownerPays') : t('jamCopy.ownerPowerOffHint')}</span>
          </span>
          {busy === 'power' && <Spinner className="text-muted-foreground" />}
          <Switch size="sm" className="max-lg:scale-125" checked={on} disabled={!!busy} onCheckedChange={(next) => void act('power', () => client.power(next))}
            aria-label={t('jamCopy.ownerPower')} data-owner-copy-power="" />
        </label>
      )}
      {!!copy.blockedAttempts?.count && (
        <p className="rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5 text-warning" role="status" data-owner-copy-blocked={copy.blockedAttempts.count}>
          {t('jamCopy.ownerBlocked', { count: copy.blockedAttempts.count })}
          {copy.blockedAttempts.by.length > 0 && <> {t('jamCopy.ownerBlockedBy', { names: copy.blockedAttempts.by.join(', ') })}</>}
        </p>
      )}
      {/* Before the switch shows (the pack is on its way), who pays is said here. */}
      {!(status === 'ready' || status === 'off') && <p className="px-1 text-muted-foreground">{t('jamCopy.ownerPays')}</p>}
      {error && <p role="alert" className="px-1 text-destructive" data-owner-copy-error="">{error}</p>}
    </div>
  );
}
