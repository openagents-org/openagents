'use client';

import { useEffect } from 'react';
import { JamLogo } from '@/components/jam/jam-logo';
import { redirectToLogin } from '@/lib/auth-redirects';
import { useT } from '@/lib/i18n';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';

/**
 * Where a sign-in started on the Jam host ends, in its own tab (lib/auth-bridge): the page the
 * person came from is still open and picks the sign-in up when they go back to it. Opened signed
 * out, this page sends the person to sign in first and comes back here.
 */
export default function AuthReturnPage() {
  const t = useT();
  const { user, loading } = useOpenAgentsAuth();
  useEffect(() => { if (!loading && !user) redirectToLogin(); }, [loading, user]);
  return <main className="grid min-h-dvh place-items-center bg-background px-6 text-foreground">
    <div className="w-full max-w-sm space-y-4 text-center">
      <JamLogo size={32} className="justify-center" />
      {user ? <>
        <h1 className="text-xl font-semibold" data-auth-return="signed-in">{t('authReturn.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('authReturn.signedInAs', { name: user.displayName || user.email })} {t('authReturn.body')}</p>
        <p className="text-sm"><a href="/jams" className="font-medium underline underline-offset-2">{t('authReturn.myJams')}</a></p>
      </> : <p role="status" className="text-sm text-muted-foreground">{t('authReturn.checking')}</p>}
    </div>
  </main>;
}
