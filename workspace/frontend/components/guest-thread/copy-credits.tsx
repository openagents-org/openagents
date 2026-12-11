'use client';

import { useEffect, useState } from 'react';
import { Coins, MailCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useFormatters, useT } from '@/lib/i18n';
import { formatMicros } from '@/lib/guest-thread';
import type { JamCredits } from '@/lib/jam-api';

/** Loads the signed-in person's credits; null when nobody is signed in. */
export type LoadCredits = () => Promise<JamCredits | null>;

export type CreditsState =
  | { kind: 'unknown' }      // not loaded yet, or the call failed: the line shows without an amount
  | { kind: 'signed_out' }
  | { kind: 'ready'; credits: JamCredits };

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
    const read = () => {
      load()
        .then((credits) => { if (active) setState(credits ? { kind: 'ready', credits } : { kind: 'signed_out' }); })
        .catch(() => { /* the line stays, with what it last knew */ });
    };
    read();
    const onVisible = () => { if (document.visibilityState === 'visible') read(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      active = false;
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
  /** The balance already shows in the account row of the sidebar: on wide screens this line then
   *  appears only when something needs doing (sign in, verify, add credits). */
  inAccountRow?: boolean;
  /** Send the verification email again; resolves to whether the address turned out to be verified already. */
  onResendVerification?: () => Promise<{ alreadyVerified: boolean }> }) {
  const t = useT();
  const { formatNumber } = useFormatters();
  const [resend, setResend] = useState<'idle' | 'busy' | 'sent' | 'verified' | 'failed'>('idle');
  const className = 'mb-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-xs text-muted-foreground';
  if (state.kind === 'signed_out') {
    return (
      <p className={className} data-copy-credits="signed-out">
        <Coins className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{t('jamCopy.creditsSignedOut', { agent })}</span>
        {onSignIn && <Button type="button" variant="link" size="xs" className="h-auto p-0 text-xs" onClick={() => onSignIn('signup')} data-copy-credits-sign-up="">{t('jamCopy.creditsSignUp')}</Button>}
        {onSignIn && <Button type="button" variant="link" size="xs" className="h-auto p-0 text-xs text-muted-foreground" onClick={() => onSignIn('signin')} data-copy-credits-sign-in="">{t('jamCopy.creditsSignIn')}</Button>}
      </p>
    );
  }
  const credits = state.kind === 'ready' && state.credits.available ? state.credits : null;
  if (credits?.free) {
    return <p className={className} data-copy-credits="free"><Coins className="size-3.5 shrink-0" aria-hidden="true" /><span>{t('jamCopy.creditsFree', { agent })}</span></p>;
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
        <Coins className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{t('jamCopy.creditsOut', { agent })}</span>
        {credits.topUpUrl && <a href={credits.topUpUrl} target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2" data-copy-credits-add="">{t('jamCopy.creditsAdd')}</a>}
      </p>
    );
  }
  return (
    <p className={inAccountRow ? `${className} lg:hidden` : className} data-copy-credits={left === null ? 'unknown' : 'amount'}>
      <Coins className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{t('jamCopy.creditsLine', { agent })}</span>
      {left !== null && <><span aria-hidden="true">·</span><span className="tabular-nums" data-copy-credits-left="">{t('jamCopy.creditsLeft', { amount: formatMicros(left, formatNumber) })}</span></>}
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
