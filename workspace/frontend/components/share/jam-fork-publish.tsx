'use client';

import { useEffect, useState } from 'react';
import { Flag, GitFork, Globe } from 'lucide-react';
import { JamSafetyCheck } from './jam-safety-check';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { GuestThreadError } from '@/lib/guest-thread-api';
import type { JamCredentials } from '@/lib/jam-api';
import { fetchForks, forkJam, ownerPathOf, publishJam, reportJam, revokeFork, setAllowFork, setResponseMode, type JamForkEntry, type JamPublicState, type JamResponseMode } from '@/lib/jam-fork';
import { applySelection, safetyOf, type SafetyReport } from '@/lib/jam-safety';
import { cn } from '@/lib/utils';
import { useFormatters, useT } from '@/lib/i18n';

const said = (e: unknown, fallback: string) => (e instanceof GuestThreadError && e.status !== null && e.status < 500 && e.message ? e.message : fallback);

/** Guest page: make a jam of your own from this one. Signed out, it asks to sign up first. */
export function ForkButton({ token, idToken, onSignUp, variant = 'outline', label }: {
  token: string; idToken: string | null; onSignUp: () => void; variant?: 'outline' | 'default'; label?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    if (!idToken) { onSignUp(); return; }
    setBusy(true); setError(null);
    try {
      const made = await forkJam(token, idToken);
      window.location.assign(ownerPathOf(made.ownerUrl));
    } catch (e) { setError(said(e, t('jamFork.failed'))); setBusy(false); }
  };
  return (
    <>
      <Button variant={variant} size="sm" onClick={() => { setError(null); setOpen(true); }} data-jam-fork="">
        <GitFork data-icon="inline-start" />{label ?? t('jamFork.fork')}
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <DialogContent className="sm:max-w-md" data-jam-fork-dialog="">
          <DialogHeader>
            <DialogTitle>{t('jamFork.title')}</DialogTitle>
            <DialogDescription>{t('jamFork.lead')}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <ul className="list-disc space-y-1 pl-5 text-sm">
              <li>{t('jamFork.point1')}</li>
              <li>{t('jamFork.point2')}</li>
              <li>{t('jamFork.point3')}</li>
            </ul>
            {error && <p className="mt-3 text-sm text-destructive" role="alert" data-jam-fork-error="">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            <Button disabled={busy} onClick={() => void go()} data-jam-fork-confirm="">
              {busy && <Spinner data-icon="inline-start" />}{t(idToken ? 'jamFork.confirm' : 'jamFork.signUpToFork')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Guest page: flag a published jam for the OpenAgents team. */
export function ReportLink({ token, idToken }: { token: string; idToken: string | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setState('busy'); setError(null);
    try { await reportJam(token, reason.trim(), idToken); setState('sent'); } catch (e) { setError(said(e, t('jamFork.reportFailed'))); setState('idle'); }
  };
  return (
    <>
      <button type="button" className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        onClick={() => { setOpen(true); setState('idle'); setReason(''); setError(null); }} data-jam-report="">
        <Flag className="size-3" aria-hidden="true" />{t('jamFork.report')}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md" data-jam-report-dialog="">
          <DialogHeader>
            <DialogTitle>{t('jamFork.reportTitle')}</DialogTitle>
            <DialogDescription>{t('jamFork.reportLead')}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {state === 'sent'
              ? <p className="text-sm" role="status" data-jam-report-sent="">{t('jamFork.reportSent')}</p>
              : <Textarea value={reason} rows={4} maxLength={1000} placeholder={t('jamFork.reportPlaceholder')} aria-label={t('jamFork.reportPlaceholder')} onChange={(e) => setReason(e.target.value)} data-jam-report-reason="" />}
            {error && <p className="mt-2 text-sm text-destructive" role="alert">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>{t(state === 'sent' ? 'common.done' : 'common.cancel')}</Button>
            {state !== 'sent' && <Button disabled={!reason.trim() || state === 'busy'} onClick={() => void send()} data-jam-report-send="">
              {state === 'busy' && <Spinner data-icon="inline-start" />}{t('jamFork.reportSend')}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Owner page: publish the jam (public, read-only, forkable) or take that back. Needs a cloud copy. */
export function PublishButton({ creds, state, onChange }: { creds: JamCredentials; state: JamPublicState; onChange: (next: JamPublicState) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const published = !!state.published;
  // Publishing is refused while the conversation holds a secret: the dialog shows what was found.
  const [refusal, setRefusal] = useState<SafetyReport | null>(null);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(() => new Set());
  const safety = refusal ? applySelection(refusal, null, ignored) : null;
  const act = async () => {
    setBusy(true); setError(null);
    try {
      onChange(await publishJam(creds, !published, { ignore: [...ignored] }));
      setOpen(false); setRefusal(null); setIgnored(new Set());
    } catch (e) {
      const report = safetyOf(e);
      if (report) setRefusal(report); else setError(said(e, t('jamFork.publishFailed')));
    } finally { setBusy(false); }
  };
  return (
    <>
      <Button variant={published ? 'secondary' : 'outline'} size="sm" onClick={() => { setError(null); setRefusal(null); setIgnored(new Set()); setOpen(true); }} data-jam-publish={published ? 'on' : 'off'}>
        <Globe data-icon="inline-start" /><span className="hidden sm:inline">{t(published ? 'jamFork.public' : 'jamFork.publish')}</span>
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <DialogContent className="sm:max-w-md" data-jam-publish-dialog={published ? 'on' : 'off'}>
          <DialogHeader>
            <DialogTitle>{safety ? t('jamSafety.publishTitle') : t(published ? 'jamFork.unpublishTitle' : 'jamFork.publishTitle')}</DialogTitle>
            <DialogDescription>{safety ? t('jamSafety.publishBody') : t(published ? 'jamFork.unpublishLead' : 'jamFork.publishLead')}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {safety && <JamSafetyCheck report={safety} state="ready" className="border-t-0 pt-0"
              onIgnore={(finding, on) => setIgnored((now) => { const next = new Set(now); if (on) next.add(finding.id); else next.delete(finding.id); return next; })} />}
            {safety?.blocked && safety.checkers.some((c) => c.findings.some((f) => f.blocking && !f.overridable))
              && <p className="mt-3 text-sm text-muted-foreground" data-jam-publish-blocked="">{t('jamSafety.publishBlocked')}</p>}
            {!safety && !published && (state.cloudReady
              ? <ul className="list-disc space-y-1 pl-5 text-sm">
                  <li>{t('jamFork.publish1')}</li>
                  <li>{t('jamFork.publish2')}</li>
                  <li>{t('jamFork.publish3')}</li>
                  <li>{t('jamFork.publish4')}</li>
                </ul>
              : <p className="text-sm" data-jam-publish-needs-cloud="">{t('jamFork.publishNeedsCloud')}</p>)}
            {error && <p className="mt-3 text-sm text-destructive" role="alert" data-jam-publish-error="">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            {(published || state.cloudReady) && <Button disabled={busy || !!safety?.blocked} onClick={() => void act()} data-jam-publish-confirm="">
              {busy && <Spinner data-icon="inline-start" />}{t(safety ? 'jamSafety.publishAnyway' : published ? 'jamFork.unpublish' : 'jamFork.publish')}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Sharing settings: whether guests may fork, with the forks made so far under it (each fork's
 * agent can be switched off). A row of the "what guests can do" list.
 */
export function ForkSettingRow({ creds, state, onChange }: { creds: JamCredentials; state: JamPublicState; onChange: (next: JamPublicState) => void }) {
  const t = useT();
  const { formatDate } = useFormatters();
  const [forks, setForks] = useState<JamForkEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = state.forks ?? 0;
  useEffect(() => {
    if (!count) { setForks(null); return; }
    let live = true;
    fetchForks(creds).then((list) => { if (live) setForks(list); }).catch(() => { /* the switch still works */ });
    return () => { live = false; };
  }, [creds, count]);
  // Forking gives the fork a sealed cloud copy: there is nothing to fork while the agent runs on a computer.
  const possible = !!state.cloudReady;
  const allowed = possible && (!!state.allowFork || !!state.published);
  return (
    <div data-guest-link-section="fork" data-jam-fork-settings="">
      <label className={cn('flex cursor-pointer items-center justify-between gap-3 px-3 py-2', !possible && 'cursor-default opacity-60')}>
        <span className="grid gap-0.5">
          <span className="flex items-center gap-1.5 text-sm font-medium leading-tight">{t('jamFork.allow')}{busy && <Spinner className="size-3.5" />}</span>
          <span className="text-xs text-muted-foreground">{t(!possible ? 'jamFork.allowNeedsCloud' : state.published ? 'jamFork.allowPublished' : 'jamFork.allowHint')}</span>
        </span>
        <Switch checked={allowed} disabled={busy || !possible || !!state.published} aria-label={t('jamFork.allow')} data-jam-fork-allow=""
          onCheckedChange={(on) => {
            setError(null); setBusy(true);
            setAllowFork(creds, on).then(onChange).catch((e) => setError(said(e, t('jamFork.failed')))).finally(() => setBusy(false));
          }} />
      </label>
      {forks && forks.length > 0 && (
        <div className="px-3 pb-2.5">
          <p className="pb-1 text-xs font-medium text-muted-foreground">{t('jamFork.forksHeading', { count: forks.length })}</p>
          <ul className="divide-y rounded-lg border text-xs" data-jam-forks="">
            {forks.map((f) => (
              <li key={f.id} className="flex items-center gap-2 px-2 py-1.5" data-jam-fork-entry={f.id}>
                <span className="min-w-0 flex-1 truncate">{f.owner || t('jamFork.someone')}{f.at ? <span className="text-muted-foreground"> · {formatDate(f.at)}</span> : null}</span>
                <Button size="xs" variant="outline" className="shrink-0 bg-background" data-jam-fork-revoke={f.revoked ? 'on' : 'off'}
                  onClick={() => { setError(null); revokeFork(creds, f.id, !f.revoked).then(setForks).catch((e) => setError(said(e, t('jamFork.failed')))); }}>
                  {t(f.revoked ? 'jamFork.turnOn' : 'jamFork.turnOff')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <p role="alert" className="px-3 pb-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}

/**
 * Sharing settings: whether the agent answers every question, or only when someone @mentions it.
 * A row of the "what guests can do" list.
 */
export function AnswerModeRow({ creds, mode, agentName, onChange }: {
  creds: JamCredentials; mode: JamResponseMode; agentName: string | null; onChange: (next: JamResponseMode) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const every = mode !== 'passive';
  const name = agentName || t('jamFork.theAgent');
  return (
    <div data-guest-link-section="answers" data-jam-answer-mode={every ? 'proactive' : 'passive'}>
      <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2">
        <span className="grid gap-0.5">
          <span className="flex items-center gap-1.5 text-sm font-medium leading-tight">{t('jamFork.answersEvery', { name })}{busy && <Spinner className="size-3.5" />}</span>
          <span className="text-xs text-muted-foreground">{t(every ? 'jamFork.answersEveryOn' : 'jamFork.answersEveryOff', { name })}</span>
        </span>
        <Switch checked={every} disabled={busy} aria-label={t('jamFork.answersEvery', { name })} data-jam-answer-switch=""
          onCheckedChange={(on) => {
            setError(null); setBusy(true);
            setResponseMode(creds, on ? 'proactive' : 'passive').then(onChange).catch((e) => setError(said(e, t('jamFork.failed')))).finally(() => setBusy(false));
          }} />
      </label>
      {error && <p role="alert" className="px-3 pb-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}
