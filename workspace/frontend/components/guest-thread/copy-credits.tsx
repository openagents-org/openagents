'use client';

import { useEffect, useState } from 'react';
import { MailCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useFormatters, useT } from '@/lib/i18n';
import { formatBalance } from '@/lib/guest-thread';
import type { JamCredits } from '@/lib/jam-api';

/** Loads the signed-in person's credits; null when nobody is signed in. */
export type LoadCredits = () => Promise<JamCredits | null>;

export type CreditsState =
  | { kind: 'unknown' }      // not loaded yet, or the call failed: the line shows without an amount
  | { kind: 'signed_out' }
  | { kind: 'ready'; credits: JamCredits };

/** How often an open page asks again while the person's address is unconfirmed. */
export const VERIFY_RECHECK_MS = 8000;

/**
 * A person's credits for the jam's cloud copy. Read when the line first shows,
 * again whenever `refreshKey` changes (a reply of the copy arrived: it was just
 * paid for) and when the tab is looked at again (they may have added credits in
 * another tab). A failed read keeps the last known amount.
 */
export function useJamCredits(load: LoadCredits | null | undefined, enabled: boolean, refreshKey: unknown): CreditsState {
  const [state, setState] = useState<CreditsState>({ kind: 'unknown' });
  useEffect(() => {
    if (!enabled || !load) return;
    let active = true;
    let waiting = false;   // the address is not confirmed yet
    const read = () => {
      load()
        .then((credits) => {
          if (!active) return;
          waiting = !!credits?.needsVerification;
          setState(credits ? { kind: 'ready', credits } : { kind: 'signed_out' });
        })
        .catch(() => { /* the line stays, with what it last knew */ });
    };
    read();
    const onVisible = () => { if (document.visibilityState === 'visible') read(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    // The link may be opened on another device, or in a window that never takes the focus
    // from this one: while the address is unconfirmed, look again every few seconds.
    const again = window.setInterval(() => { if (waiting && document.visibilityState === 'visible') read(); }, VERIFY_RECHECK_MS);
    return () => {
      active = false;
      window.clearInterval(again);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [enabled, load, refreshKey]);
  return state;
}

/** What a person has left to spend, in micro-dollars. */
export function creditsLeft(credits: JamCredits): number {
  return credits.trialMicros + credits.balanceMicros;
}

/**
 * By the composer, when the agent a message would ask is a cloud copy: its
 * answers run on the asker's own credits, and how much they have left.
 */
export function CopyCreditsLine({ agent, state, onSignIn, onResendVerification, inAccountRow = false }: { agent: string; state: CreditsState; onSignIn?: (mode?: 'signup' | 'signin') => void;
  /** The balance also shows in the account row. This line stays at every width all the same:
   *  that row is on the People tab, and the balance belongs where the question is typed. */
  inAccountRow?: boolean;
  /** Send the verification email again; resolves to whether the address turned out to be verified already. */
  onResendVerification?: () => Promise<{ alreadyVerified: boolean }> }) {
  const t = useT();
  const { formatNumber } = useFormatters();
  const [resend, setResend] = useState<'idle' | 'busy' | 'sent' | 'verified' | 'failed'>('idle');
  const className = 'mt-[7px] flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] text-muted-foreground';
  if (state.kind === 'signed_out') {
    // A thin box over the message box (the page places it there): what asking costs, and the way in.
    return (
      <div className="mb-2 flex items-center gap-x-3 rounded-lg border border-violet-600/20 bg-violet-600/[0.06] px-2.5 py-1 text-[12.5px] leading-snug text-muted-foreground dark:border-violet-400/25 dark:bg-violet-400/10" data-copy-credits="signed-out">
        <span className="min-w-0 flex-1">{t('jamCopy.creditsSignedOut', { agent })}</span>
        {onSignIn && (
          <span className="flex shrink-0 items-center gap-x-2.5">
            <Button type="button" variant="link" size="xs" className="h-auto p-0 text-[12.5px] font-medium text-violet-700 dark:text-violet-300" onClick={() => onSignIn('signup')} data-copy-credits-sign-up="">{t('jamCopy.creditsSignUp')}</Button>
            <Button type="button" variant="link" size="xs" className="h-auto p-0 text-[12.5px] text-muted-foreground" onClick={() => onSignIn('signin')} data-copy-credits-sign-in="">{t('jamCopy.creditsSignIn')}</Button>
          </span>
        )}
      </div>
    );
  }
  const credits = state.kind === 'ready' && state.credits.available ? state.credits : null;
  if (credits?.free) {
    return <p className={className} data-copy-credits="free"><span>{t('jamCopy.creditsFree', { agent })}</span></p>;
  }
  // The account's free questions come first: nothing is charged, and nothing has to be verified, while some are left.
  const freeLeft = credits?.freeQuestions?.left ?? 0;
  if (credits && freeLeft > 0) {
    return <p className={className} data-copy-credits="free-questions"><span>{t(freeLeft === 1 ? 'jamCopy.creditsFreeOne' : 'jamCopy.creditsFreeLeft', { count: freeLeft, agent })}</span></p>;
  }
  const left = credits ? creditsLeft(credits) : null;
  if (credits && left === 0 && credits.needsVerification) {
    // Not "out of credits": one click on the link in their inbox brings the trial credits.
    return (
      <p className={`${className} text-warning`} role="status" data-copy-credits="verify">
        <MailCheck className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{t(resend === 'sent' ? 'jamCopy.creditsVerifySent' : resend === 'verified' ? 'jamCopy.creditsVerifyDone' : 'jamCopy.creditsVerify', { agent })}</span>
        {onResendVerification && resend !== 'sent' && resend !== 'verified' && (
          <Button type="button" variant="link" size="xs" className="h-auto p-0 text-xs font-medium text-current underline underline-offset-2" disabled={resend === 'busy'}
            onClick={() => {
              setResend('busy');
              onResendVerification().then((r) => setResend(r.alreadyVerified ? 'verified' : 'sent')).catch(() => setResend('failed'));
            }} data-copy-credits-resend="">{t(resend === 'failed' ? 'jamCopy.creditsVerifyRetry' : 'jamCopy.creditsVerifyResend')}</Button>
        )}
        {credits.topUpUrl && <a href={credits.topUpUrl} target="_blank" rel="noopener noreferrer" className="text-muted-foreground underline underline-offset-2" data-copy-credits-add="">{t('jamCopy.creditsAdd')}</a>}
      </p>
    );
  }
  if (credits && left === 0) {
    return (
      <p className={`${className} text-warning`} role="status" data-copy-credits="out">
        <span>{t('jamCopy.creditsOut', { agent })}</span>
        {credits.topUpUrl && <a href={credits.topUpUrl} target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2" data-copy-credits-add="">{t('jamCopy.creditsAdd')}</a>}
      </p>
    );
  }
  return (
    <p className={className} data-copy-credits={left === null ? 'unknown' : 'amount'}>
      <span>{t('jamCopy.creditsLine', { agent })}</span>
      {left !== null && <><span aria-hidden="true">·</span><span className="tabular-nums" data-copy-credits-left="">{t('jamCopy.creditsLeft', { amount: formatBalance(left, formatNumber) })}</span></>}
    </p>
  );
}

/**
 * At the foot of the sidebar, above the account row, for a signed-in person whose email isn't
 * verified and who has nothing to spend: the $20 of trial credits wait for the link in their
 * inbox. Says where the link went and sends it again.
 */
export function VerifyCreditsCard({ email, onResend }: { email: string; onResend?: () => Promise<{ alreadyVerified: boolean }> }) {
  const t = useT();
  const [resend, setResend] = useState<'idle' | 'busy' | 'sent' | 'verified' | 'failed'>('idle');
  return (
    <div className="mx-1.5 mb-1 grid gap-1 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-2 text-xs" role="status" data-verify-credits={resend}>
      <span className="flex items-center gap-1.5 font-medium text-foreground"><MailCheck className="size-3.5 shrink-0 text-warning" aria-hidden="true" />{t('jamAccount.verifyCardTitle')}</span>
      <span className="text-muted-foreground">
        {resend === 'sent' ? t('jamCopy.creditsVerifySent') : resend === 'verified' ? t('jamCopy.creditsVerifyDone') : t('jamAccount.verifyCardBody', { email })}
      </span>
      {onResend && resend !== 'sent' && resend !== 'verified' && (
        <Button type="button" variant="link" size="xs" className="h-auto justify-self-start p-0 text-xs font-medium text-foreground underline underline-offset-2" disabled={resend === 'busy'}
          onClick={() => {
            setResend('busy');
            onResend().then((r) => setResend(r.alreadyVerified ? 'verified' : 'sent')).catch(() => setResend('failed'));
          }} data-verify-credits-resend="">{t(resend === 'failed' ? 'jamCopy.creditsVerifyRetry' : 'jamCopy.creditsVerifyResend')}</Button>
      )}
    </div>
  );
}
