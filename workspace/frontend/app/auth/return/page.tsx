'use client';

import { useEffect, useState } from 'react';
import { JamLogo } from '@/components/jam/jam-logo';
import { bridgeClientOrigins } from '@/lib/auth-bridge';
import { redirectToLogin } from '@/lib/auth-redirects';
import { useT } from '@/lib/i18n';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';

/**
 * Where a sign-in started on the Jam host ends, in its own tab (lib/auth-bridge): the page the
 * person came from is still open and picks the sign-in up when they go back to it. Opened signed
 * out, this page sends the person to sign in first and comes back here.
 *
 * `?next=<address>`: the sign-in left a jam's page in the same tab, and that is where the person
 * goes back to. Only an address on a host that asks this app for the sign-in is followed.
 */
function nextAddress(): string | null {
  try {
    const next = new URLSearchParams(window.location.search).get('next');
    if (!next) return null;
    const url = new URL(next);
    return bridgeClientOrigins(window.location.hostname).includes(url.origin) ? url.toString() : null;
  } catch { return null; }
}

export default function AuthReturnPage() {
  const t = useT();
  const { user, loading } = useOpenAgentsAuth();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (loading) return;
    if (!user) { redirectToLogin(); return; }
    const next = nextAddress();
    if (next) { setLeaving(true); window.location.replace(next); }
  }, [loading, user]);
  return <main className="grid min-h-dvh place-items-center bg-background px-6 text-foreground">
    <div className="w-full max-w-sm space-y-4 text-center">
      <JamLogo size={32} className="justify-center" />
      {user && !leaving ? <>
        <h1 className="text-xl font-semibold" data-auth-return="signed-in">{t('authReturn.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('authReturn.signedInAs', { name: user.displayName || user.email })} {t('authReturn.body')}</p>
        <p className="text-sm"><a href="/jams" className="font-medium underline underline-offset-2">{t('authReturn.myJams')}</a></p>
      </> : <p role="status" className="text-sm text-muted-foreground">{t('authReturn.checking')}</p>}
    </div>
  </main>;
}
