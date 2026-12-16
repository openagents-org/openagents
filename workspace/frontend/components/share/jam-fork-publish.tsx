'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Flag, GitFork, Globe } from 'lucide-react';
import { LiveSettingRow } from './jam-live';
import { JamSafetyCheck } from './jam-safety-check';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { saveAccountPublicProfile } from '@/lib/account-api';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { GuestThreadError, type PinnedArtifact } from '@/lib/guest-thread-api';
import { coverCandidates, drawCover, type CoverCandidate } from '@/lib/jam-cover-draft';
import type { ShareResourceSource } from '@/lib/share-resources';
import type { JamCredentials } from '@/lib/jam-api';
import { fetchForks, forkJam, keepAskFor, ownerPathOf, pictureForUpload, publishJam, removeJamCover, reportJam, revokeFork, setAllowFork, setJamCover, setPublicName, setResponseMode, type JamForkEntry, type JamPublicState, type JamResponseMode } from '@/lib/jam-fork';
import { applySelection, safetyOf, type SafetyReport } from '@/lib/jam-safety';
import { cn } from '@/lib/utils';
import { useFormatters, useT } from '@/lib/i18n';

const said = (e: unknown, fallback: string) => (e instanceof GuestThreadError && e.status !== null && e.status < 500 && e.message ? e.message : fallback);

const FORK_INTENT = 'oa-jam-fork-intent:';

/** Remember that this visitor was on their way to fork, so the dialog is back when sign-up returns them here. */
function rememberForkIntent(token: string, on: boolean, ask?: string) {
  try { if (on) window.sessionStorage.setItem(FORK_INTENT + token, ask ? `ask:${ask}` : '1'); else window.sessionStorage.removeItem(FORK_INTENT + token); } catch { /* private mode: they click Fork again */ }
}

/** `fork`: they were on their way to fork. `ask`: they had also typed the message to send to their copy. */
function forkIntent(token: string): { ask: string | null } | null {
  try {
    const kept = window.sessionStorage.getItem(FORK_INTENT + token);
    return kept === null ? null : { ask: kept.startsWith('ask:') ? kept.slice(4) : null };
  } catch { return null; }
}

/** A message carried from the jam's page on another host, in the address's fragment (never sent to a server). */
function takeAskFromAddress(): string | null {
  try {
    const found = /^#ask=(.*)$/.exec(window.location.hash);
    if (!found) return null;
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return decodeURIComponent(found[1]) || null;
  } catch { return null; }
}

/** Fork the jam for this person (signed in or not) and go to their copy; a typed message waits there for the agent. */
async function forkAndGo(token: string, idToken: string | null, ask?: string | null) {
  const made = await forkJam(token, idToken);
  rememberForkIntent(token, false);
  if (ask && made.slug) keepAskFor(made.slug, ask);
  window.location.assign(ownerPathOf(made.ownerUrl));
}

/**
 * The Fork dialog, opened by the button at the top of a jam or by a visitor who starts typing
 * in a published one (`asking`: the dialog then leads with why they need a jam of their own).
 * Signed out, its button goes to sign-up and the dialog is open again on the way back.
 */
export function ForkDialog({ token, idToken, onSignUp, open, onOpenChange, agent, asking = false, ask = null }: {
  token: string; idToken: string | null; onSignUp: () => void; open: boolean; onOpenChange: (open: boolean) => void; agent?: string; asking?: boolean;
  /** The message they typed: it is sent to their copy once they have one. */
  ask?: string | null;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    if (!idToken) { rememberForkIntent(token, true, ask ?? undefined); onSignUp(); return; }
    setBusy(true); setError(null);
    try { await forkAndGo(token, idToken, ask); } catch (e) { setError(said(e, t('jamFork.failed'))); setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (busy) return; if (!next) { setError(null); rememberForkIntent(token, false); } onOpenChange(next); }}>
      <DialogContent className="sm:max-w-md" data-jam-fork-dialog={asking ? 'asking' : ''}>
        <DialogHeader>
          <DialogTitle>{ask && agent ? t('jamFork.askSendTitle', { agent }) : asking && agent ? t('jamFork.askTitle', { agent }) : t('jamFork.title')}</DialogTitle>
          <DialogDescription>{ask && !idToken ? t('jamFork.askSendLead') : asking ? t(idToken ? 'jamFork.askLead' : 'jamFork.askLeadSignUp') : t('jamFork.lead')}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {ask && (
            <div className="mb-3 rounded-lg border bg-muted/40 p-3 text-sm" data-jam-fork-ask="">
              <p className="pb-1 text-xs font-medium text-muted-foreground">{t('jamFork.askYourMessage')}</p>
              <p className="line-clamp-4 whitespace-pre-wrap break-words">{ask}</p>
            </div>
          )}
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>{t('jamFork.point1')}</li>
            <li>{t('jamFork.point2')}</li>
            <li>{t(idToken ? 'jamFork.point3' : 'jamFork.point3SignUp')}</li>
          </ul>
          {error && <p className="mt-3 text-sm text-destructive" role="alert" data-jam-fork-error="">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button disabled={busy} onClick={() => void go()} data-jam-fork-confirm="">
            {busy && <Spinner data-icon="inline-start" />}{t(ask ? (idToken ? 'jamFork.askPrivately' : 'jamFork.askSignUpSend') : idToken ? 'jamFork.confirm' : 'jamFork.signUpToFork')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Guest page: make a jam of your own from this one. Signed out, it asks to sign up first. */
export function ForkButton({ token, idToken, onSignUp, variant = 'outline', label, agent, elsewhere }: {
  token: string; idToken: string | null; onSignUp: () => void; variant?: 'outline' | 'default'; label?: string; agent?: string;
  /** The page is shown on a host without accounts: forking continues on the web app's page. */
  elsewhere?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} size="sm" className={variant === 'default' ? 'bg-violet-700 font-semibold text-white hover:bg-violet-800 dark:bg-violet-400 dark:text-violet-950 dark:hover:bg-violet-300' : undefined} onClick={() => { if (elsewhere) elsewhere(); else setOpen(true); }} data-jam-fork="">
        {variant !== 'default' && <GitFork data-icon="inline-start" />}{label ?? t('jamFork.fork')}
      </Button>
      <ForkDialog token={token} idToken={idToken} onSignUp={onSignUp} open={open} onOpenChange={setOpen} agent={agent} />
    </>
  );
}

/**
 * A published jam's message box for a visitor: "ask privately". They type and send; the message
 * goes to a copy of the agent in a jam of their own, which is made (forked) for them on the way.
 * Signed in, that happens at once. Signed out, sign-up comes first, unless the server makes
 * copies for people with no account (`free`: such a copy answers the free questions; over the
 * server's limits sign-up comes first all the same); the message is kept, and back from sign-up it is sent without another click. On a host
 * without accounts the web app's page takes over, with the message in the address's fragment.
 */
export function VisitorAskBox({ token, idToken, onSignUp, agent, authReady = true, startOpen = false, elsewhere, free = false }: {
  token: string; idToken: string | null; onSignUp: () => void; agent: string; authReady?: boolean;
  /** The server makes a copy for someone with no account (it answers the free questions). Off: sign-up comes first. */
  free?: boolean;
  /** Arrived to fork (`?fork=1`, from the jam's page on another host): the dialog is open. */
  startOpen?: boolean;
  /** The page is shown on a host without accounts: the web app's page continues, with what was typed. */
  elsewhere?: (ask?: string) => void;
}) {
  const t = useT();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [dialogAsk, setDialogAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resumed, setResumed] = useState(false);
  const forkNow = async (ask: string) => {
    setBusy(true); setError(null);
    try { await forkAndGo(token, idToken, ask); } catch (e) {
      setBusy(false);
      // No account, and no copy to be had without one (switched off, or the limits): sign-up first, as before.
      if (!idToken && e instanceof GuestThreadError && (e.status === 401 || e.status === 429)) { setDialogAsk(ask); setOpen(true); return; }
      setError(said(e, t('jamFork.failed')));
    }
  };
  useEffect(() => {
    if (resumed || !authReady) return;
    setResumed(true);
    // Back from sign-up, or sent from the jam's page on another host: carry on with what they typed.
    const intent = forkIntent(token);
    const ask = takeAskFromAddress() ?? intent?.ask ?? null;
    if (ask) {
      setText(ask);
      if (idToken || free) void forkNow(ask); else { setDialogAsk(ask); setOpen(true); }
    } else if (startOpen || intent) setOpen(true);
  }, [token, authReady, resumed, startOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = () => {
    const ask = text.trim();
    if (busy) return;
    if (elsewhere) { elsewhere(ask || undefined); return; }
    if (!ask) { setDialogAsk(null); setOpen(true); return; }
    if (idToken || free) void forkNow(ask); else { setDialogAsk(ask); setOpen(true); }
  };
  return (
    <div className="flex flex-col gap-1.5" data-jam-visitor-ask="">
      <div className="flex items-stretch gap-1.5 rounded-md border bg-card p-1 focus-within:border-foreground">
        <Textarea value={text} rows={1} maxLength={4000} disabled={busy} placeholder={t('jamFork.askPlaceholderShort', { agent })} aria-label={t('jamFork.askPlaceholder', { agent })}
          className="max-h-40 min-h-9 min-w-0 flex-1 resize-none overflow-x-hidden rounded-none border-0 bg-transparent px-2 py-1.5 text-[14.5px] shadow-none placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap focus-visible:ring-0 md:text-[14.5px] dark:bg-transparent"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} data-jam-visitor-input="" />
        <Button size="sm" disabled={busy} onClick={send} className="h-auto min-h-9 self-stretch rounded-[4px] px-3.5 text-sm font-semibold" data-jam-visitor-send="">
          {busy && <Spinner data-icon="inline-start" />}{t(busy ? 'jamFork.askForking' : 'jamFork.askPrivately')}
        </Button>
      </div>
      {error
        ? <p className="text-[12.5px] text-destructive" role="alert" data-jam-visitor-error="">{error}</p>
        : <p className="text-[12.5px] text-muted-foreground" data-jam-visitor-note="">{t(free && authReady && !idToken && !elsewhere ? 'jamFork.readOnlyFree' : 'jamFork.readOnly', { agent })}</p>}
      <ForkDialog token={token} idToken={idToken} onSignUp={onSignUp} open={open} onOpenChange={setOpen} agent={agent} asking ask={dialogAsk} />
    </div>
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
/**
 * A published jam's address, in the Publish dialog: copy it, change its last part, and (for an
 * owner without a profile name) choose the name that replaces the random part.
 */
function PublicAddress({ creds, state, onChange, idToken }: { creds: JamCredentials; state: JamPublicState; onChange: (next: JamPublicState) => void; idToken?: string | null }) {
  const t = useT();
  const copy = useCopyToClipboard();
  const [name, setName] = useState(state.publicName ?? '');
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState<'name' | 'handle' | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setName(state.publicName ?? ''); }, [state.publicName]);
  const clean = (v: string) => v.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-');
  const saveName = async () => {
    setBusy('name'); setError(null);
    try { onChange(await setPublicName(creds, name.replace(/^-+|-+$/g, ''))); } catch (e) { setError(said(e, t('jamFork.publishFailed'))); } finally { setBusy(null); }
  };
  const saveHandle = async () => {
    if (!idToken) return;
    setBusy('handle'); setError(null);
    try {
      await saveAccountPublicProfile(idToken, { handle: handle.replace(/^-+|-+$/g, '') });
      onChange(await setPublicName(creds, state.publicName ?? name));   // the same name: reads the address again
    } catch (e) { setError(e instanceof Error && e.message ? e.message : t('jamFork.publishFailed')); } finally { setBusy(null); }
  };
  return (
    <div className="flex flex-col gap-3 text-sm" data-jam-public-address="">
      <div className="flex flex-col gap-1.5">
        <span className="font-medium">{t('jamFork.address')}</span>
        <div className="flex items-center gap-2">
          <Input readOnly value={state.publicUrl ?? ''} aria-label={t('jamFork.address')} onFocus={(e) => e.currentTarget.select()} className="min-w-0 flex-1 font-mono text-xs" data-jam-public-url="" />
          <Button variant="outline" size="sm" onClick={() => copy.copyToClipboard(state.publicUrl ?? '')} data-jam-public-copy="">
            {copy.isCopied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{t(copy.isCopied ? 'jamFork.copied' : 'jamFork.copy')}
          </Button>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <label className="font-medium" htmlFor="jam-public-name">{t('jamFork.nameLabel')}</label>
        <div className="flex items-center gap-2">
          <Input id="jam-public-name" value={name} maxLength={60} onChange={(e) => setName(clean(e.target.value))} className="min-w-0 flex-1" data-jam-public-name="" />
          <Button variant="outline" size="sm" disabled={busy !== null || !name || name === state.publicName} onClick={() => void saveName()} data-jam-public-name-save="">
            {busy === 'name' && <Spinner data-icon="inline-start" />}{t('common.save')}
          </Button>
        </div>
      </div>
      {state.hasHandle === false && (
        <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/40 p-3" data-jam-public-handle="">
          <p className="text-muted-foreground">{t(idToken ? 'jamFork.handleLead' : 'jamFork.handleSignIn')}</p>
          {idToken && (
            <div className="flex items-center gap-2">
              <Input value={handle} maxLength={28} placeholder={t('jamFork.handlePlaceholder')} aria-label={t('jamFork.handlePlaceholder')} onChange={(e) => setHandle(clean(e.target.value))} className="min-w-0 flex-1" />
              <Button variant="outline" size="sm" disabled={busy !== null || handle.replace(/-/g, '').length < 3} onClick={() => void saveHandle()}>
                {busy === 'handle' && <Spinner data-icon="inline-start" />}{t('jamFork.handleSave')}
              </Button>
            </div>
          )}
        </div>
      )}
      {error && <p className="text-destructive" role="alert">{error}</p>}
    </div>
  );
}

/** What the Publish dialog knows about a cover it can make from one of the jam's artifacts. */
export interface CoverSuggestion {
  /** The drawn picture (a data URL), once ready. */
  image: string | null;
  /** The artifact it was made from. */
  from: CoverCandidate | null;
  busy: boolean;
  /** More than one artifact could be the cover. */
  hasOthers: boolean;
  /** Make it from the next artifact instead. */
  next: () => void;
  /** The owner wants no cover: nothing is set when publishing. */
  declined: boolean;
  setDeclined: (declined: boolean) => void;
}

/**
 * A cover drawn from one of the jam's artifacts, for a jam without one: the artifact is picked
 * for the owner (lib/jam-cover-draft `coverCandidates`), and one that gives no picture is passed
 * over for the next. Nothing is saved here; publishing saves it (PublishButton).
 */
export function useCoverSuggestion(source: ShareResourceSource | null | undefined, pinned: PinnedArtifact | null | undefined, enabled: boolean): CoverSuggestion {
  const [candidates, setCandidates] = useState<CoverCandidate[] | null>(null);
  const [index, setIndex] = useState(0);
  const [drawn, setDrawn] = useState<{ image: string; from: CoverCandidate } | null>(null);
  const [busy, setBusy] = useState(false);
  const [declined, setDeclined] = useState(false);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const key = enabled && source ? source.key : '';
  const pinKey = pinned ? `${pinned.kind}:${pinned.id}` : '';
  useEffect(() => {
    if (!key || !sourceRef.current) { setCandidates(null); setDrawn(null); setIndex(0); return; }
    let stale = false;
    setBusy(true);
    sourceRef.current.fetchResources()
      .then((resources) => { if (!stale) { setCandidates(coverCandidates(resources, pinned)); setIndex(0); } })
      .catch(() => { if (!stale) { setCandidates([]); setBusy(false); } });
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pinKey]);
  useEffect(() => {
    if (!candidates || !sourceRef.current) return;
    if (candidates.length === 0) { setBusy(false); setDrawn(null); return; }
    const abort = new AbortController();
    const from = sourceRef.current;
    setBusy(true);
    void (async () => {
      // From the chosen artifact on, the first one that gives a picture (going round once).
      for (let step = 0; step < candidates.length; step++) {
        const candidate = candidates[(index + step) % candidates.length];
        const image = await drawCover(from, candidate, abort.signal);
        if (abort.signal.aborted) return;
        if (image) { setDrawn({ image, from: candidate }); setBusy(false); return; }
      }
      setDrawn(null); setBusy(false);
    })();
    return () => abort.abort();
  }, [candidates, index]);
  const next = useCallback(() => {
    if (!candidates || candidates.length < 2) return;
    const at = drawn ? candidates.indexOf(drawn.from) : index;
    setIndex((at + 1) % candidates.length);
  }, [candidates, drawn, index]);
  return { image: drawn?.image ?? null, from: drawn?.from ?? null, busy, hasOthers: (candidates?.length ?? 0) > 1, next, declined, setDeclined };
}

/**
 * The jam's cover image, in the Publish dialog: the picture on its link preview and on its card
 * in the feed. Set before publishing or changed at any time after. A jam without one is offered
 * a cover made from one of its artifacts (`suggestion`), which publishing sets unless the owner
 * picks another artifact, uploads a picture, or wants none; then the jam keeps the card drawn
 * from its title.
 */
function CoverImage({ creds, state, onChange, suggestion }: { creds: JamCredentials; state: JamPublicState; onChange: (next: JamPublicState) => void; suggestion?: CoverSuggestion | null }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<'set' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy('set'); setError(null);
    try { onChange(await setJamCover(creds, await pictureForUpload(file))); }
    catch (e) { setError(said(e, t('jamFork.coverFailed'))); }
    finally { setBusy(null); if (input.current) input.current.value = ''; }
  };
  const remove = async () => {
    setBusy('remove'); setError(null);
    // Taken off on purpose: the suggestion is not put back in its place at the next publish.
    try { onChange(await removeJamCover(creds)); suggestion?.setDeclined(true); } catch (e) { setError(said(e, t('jamFork.coverFailed'))); } finally { setBusy(null); }
  };
  const useSuggested = async () => {
    if (!suggestion?.image) return;
    setBusy('set'); setError(null);
    try { onChange(await setJamCover(creds, suggestion.image)); } catch (e) { setError(said(e, t('jamFork.coverFailed'))); } finally { setBusy(null); }
  };
  const suggested = !state.cover && !!suggestion && !suggestion.declined && (!!suggestion.image || suggestion.busy) ? suggestion : null;
  return (
    <div className="flex flex-col gap-1.5 text-sm" data-jam-cover={state.cover ? 'set' : suggested ? 'suggested' : 'none'}>
      <span className="font-medium">{t('jamFork.cover')}</span>
      <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={(e) => void pick(e.target.files?.[0])} data-jam-cover-input="" />
      {state.cover
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={state.cover} alt={t('jamFork.cover')} className="aspect-[1200/630] w-full rounded-lg border object-cover" data-jam-cover-image="" />
        : suggested ? (
          <div className="relative aspect-[1200/630] w-full overflow-hidden rounded-lg border bg-muted/40" data-jam-cover-suggested={suggested.image ? 'ready' : 'drawing'}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {suggested.image && <img src={suggested.image} alt={t('jamFork.cover')} className="size-full object-cover" />}
            {suggested.busy && <span className="absolute inset-0 grid place-items-center bg-background/60"><Spinner /></span>}
          </div>
        ) : (
          <button type="button" disabled={busy !== null} onClick={() => input.current?.click()} data-jam-cover-add=""
            className="flex aspect-[1200/630] w-full flex-col items-center justify-center gap-1 rounded-lg border border-dashed text-muted-foreground outline-none hover:border-foreground/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60">
            {busy === 'set' ? <Spinner /> : <span className="font-medium text-foreground">{t('jamFork.coverAdd')}</span>}
            <span className="px-6 text-center text-xs">{t('jamFork.coverHint')}</span>
          </button>
        )}
      {state.cover && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => input.current?.click()} data-jam-cover-change="">
            {busy === 'set' && <Spinner data-icon="inline-start" />}{t('jamFork.coverChange')}
          </Button>
          <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void remove()} data-jam-cover-remove="">
            {busy === 'remove' && <Spinner data-icon="inline-start" />}{t('jamFork.coverRemove')}
          </Button>
          <span className="ml-auto text-xs text-muted-foreground">{t('jamFork.coverHint')}</span>
        </div>
      )}
      {suggested && (
        <>
          <p className="text-xs text-muted-foreground" data-jam-cover-suggested-note="">
            {suggested.from ? t(state.published ? 'jamFork.coverSuggestedPublished' : 'jamFork.coverSuggested', { name: suggested.from.name }) : t('jamFork.coverDrawing')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {state.published && (
              <Button size="sm" disabled={busy !== null || !suggested.image} onClick={() => void useSuggested()} data-jam-cover-use="">
                {busy === 'set' && <Spinner data-icon="inline-start" />}{t('jamFork.coverUse')}
              </Button>
            )}
            {suggested.hasOthers && <Button variant="outline" size="sm" disabled={busy !== null || suggested.busy} onClick={suggested.next} data-jam-cover-next="">{t('jamFork.coverNext')}</Button>}
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => input.current?.click()} data-jam-cover-upload="">{t('jamFork.coverUpload')}</Button>
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => suggested.setDeclined(true)} data-jam-cover-none="">{t('jamFork.coverNone')}</Button>
          </div>
        </>
      )}
      {error && <p className="text-destructive" role="alert" data-jam-cover-error="">{error}</p>}
    </div>
  );
}

export function PublishButton({ creds, state, onChange, idToken, claimed = true, signedIn = true, onClaim, artifacts, pinned }: { creds: JamCredentials; state: JamPublicState; onChange: (next: JamPublicState) => void; idToken?: string | null;
  /** Where the jam's artifacts are read: a jam without a cover is offered one made from them. */
  artifacts?: ShareResourceSource | null; pinned?: PinnedArtifact | null;
  /** A public jam is listed under an account: one nobody has claimed is claimed first, from this dialog. */
  claimed?: boolean; signedIn?: boolean; onClaim?: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const published = !!state.published;
  const needsClaim = !claimed && !published && !!onClaim && !!state.cloudReady && !state.forkedFrom;
  // Publishing is refused while the conversation holds a secret: the dialog shows what was found.
  const [refusal, setRefusal] = useState<SafetyReport | null>(null);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(() => new Set());
  const safety = refusal ? applySelection(refusal, null, ignored) : null;
  // Drawn while the dialog is open and the jam has no cover (and could have one).
  const suggestion = useCoverSuggestion(artifacts, pinned, open && !state.cover && !state.forkedFrom && (published || !!state.cloudReady));
  const act = async () => {
    setBusy(true); setError(null);
    try {
      let next = await publishJam(creds, !published, { ignore: [...ignored] });
      if (next.published && !next.cover && suggestion.image && !suggestion.declined) {
        // No cover chosen: the jam goes out with the one made from its artifact. (A failure here leaves the jam published without it.)
        try { next = { ...next, ...(await setJamCover(creds, suggestion.image)) }; } catch { /* the card drawn from the title stands in */ }
      }
      onChange(next);
      // Just published: the dialog stays to show the address to pass on.
      setOpen(!!next.published && !!next.publicUrl); setRefusal(null); setIgnored(new Set());
    } catch (e) {
      const report = safetyOf(e);
      if (report) setRefusal(report); else setError(said(e, t('jamFork.publishFailed')));
    } finally { setBusy(false); }
  };
  return (
    <>
      <Button variant={published ? 'secondary' : 'outline'} size="sm" onClick={() => { setError(null); setRefusal(null); setIgnored(new Set()); setOpen(true); }} data-jam-publish={published ? 'on' : 'off'}>
        <Globe data-icon="inline-start" />{t(published ? 'jamFork.public' : 'jamFork.publish')}
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <DialogContent className="sm:max-w-md" data-jam-publish-dialog={published ? 'on' : 'off'}>
          <DialogHeader>
            <DialogTitle>{safety ? t('jamSafety.publishTitle') : t(published ? (state.publicUrl ? 'jamFork.publicTitle' : 'jamFork.unpublishTitle') : 'jamFork.publishTitle')}</DialogTitle>
            <DialogDescription>{safety ? t('jamSafety.publishBody') : t(published ? (state.publicUrl ? 'jamFork.publicLead' : 'jamFork.unpublishLead') : 'jamFork.publishLead')}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {safety && <JamSafetyCheck report={safety} state="ready" className="border-t-0 pt-0"
              onIgnore={(finding, on) => setIgnored((now) => { const next = new Set(now); if (on) next.add(finding.id); else next.delete(finding.id); return next; })} />}
            {safety?.blocked && safety.checkers.some((c) => c.findings.some((f) => f.blocking && !f.overridable))
              && <p className="mt-3 text-sm text-muted-foreground" data-jam-publish-blocked="">{t('jamSafety.publishBlocked')}</p>}
            {!safety && !published && state.forkedFrom && <p className="text-sm" data-jam-publish-fork="">{t('jamFork.cantPublishFork')}</p>}
            {!safety && !published && !state.forkedFrom && (state.cloudReady
              ? <ul className="list-disc space-y-1 pl-5 text-sm">
                  <li>{t('jamFork.publish1')}</li>
                  <li>{t('jamFork.publish2')}</li>
                  <li>{t('jamFork.publish3')}</li>
                  <li>{t('jamFork.publish4')}</li>
                </ul>
              : <p className="text-sm" data-jam-publish-needs-cloud="">{t('jamFork.publishNeedsCloud')}</p>)}
            {!safety && published && state.publicUrl && <PublicAddress creds={creds} state={state} onChange={onChange} idToken={idToken} />}
            {/* Before publishing (once the jam can be published) and at any time after. */}
            {!safety && (published || (!!state.cloudReady && !state.forkedFrom)) && <div className="mt-4"><CoverImage creds={creds} state={state} onChange={onChange} suggestion={artifacts ? suggestion : null} /></div>}
            {!safety && published && <div className="mt-3 divide-y rounded-lg border"><ForkSettingRow creds={creds} state={state} onChange={onChange} /><LiveSettingRow creds={creds} state={state} onChange={onChange} /></div>}
            {needsClaim && <p className="mt-3 text-sm text-muted-foreground" data-jam-publish-claim="">{t('jamFork.publishNeedsClaim')}</p>}
            {error && <p className="mt-3 text-sm text-destructive" role="alert" data-jam-publish-error="">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t(published && state.publicUrl ? 'common.close' : 'common.cancel')}</Button>
            {needsClaim
              ? <Button onClick={() => { setOpen(false); onClaim?.(); }} data-jam-publish-claim-action="">{t(signedIn ? 'shareJam.keep' : 'shareJam.signInToSave')}</Button>
              : (published || (state.cloudReady && !state.forkedFrom)) && <Button variant={published ? 'destructive' : 'default'} disabled={busy || !!safety?.blocked} onClick={() => void act()} data-jam-publish-confirm="">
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
  const allowed = possible && !!state.allowFork;
  return (
    <div data-guest-link-section="fork" data-jam-fork-settings="">
      <label className={cn('flex cursor-pointer items-center justify-between gap-3 px-3 py-2', !possible && 'cursor-default opacity-60')}>
        <span className="grid gap-0.5">
          <span className="flex items-center gap-1.5 text-sm font-medium leading-tight">{t('jamFork.allow')}{busy && <Spinner className="size-3.5" />}</span>
          <span className="text-xs text-muted-foreground">{t(!possible ? 'jamFork.allowNeedsCloud' : state.published ? 'jamFork.allowPublished' : 'jamFork.allowHint')}</span>
        </span>
        <Switch checked={allowed} disabled={busy || !possible} aria-label={t('jamFork.allow')} data-jam-fork-allow=""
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
