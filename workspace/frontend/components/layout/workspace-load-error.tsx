'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { getApiBaseUrl, isHostedApi } from '@/lib/api-base';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { useT } from '@/lib/i18n';
import {
  checkServiceConnection,
  type ServiceConnectionCheck,
  type WorkspaceLoadFailureReason,
} from '@/lib/workspace-load-failure';

export function WorkspaceLoadError({ status, reason, message, onRetry }: {
  status: number | null;
  /** Defaults to what `status` implies: an HTTP answer, or no answer at all. */
  reason?: WorkspaceLoadFailureReason;
  message?: string;
  onRetry: () => void;
}) {
  const t = useT();
  const { user, signIn, isOpenAgentsDomain } = useOpenAgentsAuth();
  const [signingIn, setSigningIn] = useState(false);
  const [signInFailed, setSignInFailed] = useState(false);
  const failure = reason ?? (status === null ? 'network' : 'http');
  // The browser hides why a request got no response; look again to tell the
  // person whether it is their connection, a gateway, or a passing outage.
  const checksConnection = status === null && failure === 'network';
  const [check, setCheck] = useState<ServiceConnectionCheck | null>(null);
  useEffect(() => {
    if (!checksConnection) return;
    let live = true;
    void checkServiceConnection().then((result) => { if (live) setCheck(result); });
    return () => { live = false; };
  }, [checksConnection]);

  function connectionBody(): string {
    switch (check?.kind) {
      case undefined: return t('workspaceGate.checkingBody');
      case 'offline': return t('workspaceGate.offlineBody');
      case 'reachable': return t('workspaceGate.reachableBody');
      case 'unavailable': return t('workspaceGate.unavailableBody', { status: check.status });
      case 'blocked': return isHostedApi() ? t('workspaceGate.blockedBody')
        : t('workspaceGate.blockedSelfHostedBody', { origin: window.location.origin });
      case 'unreachable':
        return t('workspaceGate.unreachableBody', { host: new URL(getApiBaseUrl(), window.location.href).host });
    }
  }

  const accessError = status === 401 || status === 403;
  const notFound = status === 404;
  const title = notFound ? t('workspaceGate.notFoundTitle')
    : accessError ? t('workspaceGate.accessRequiredTitle') : t('admin.loadFailed');
  const body = notFound ? t('workspaceGate.notFoundBody')
    : accessError ? t('workspaceGate.accessRequiredBody')
    : status !== null ? t('workspaceGate.serviceFailedBody')
    : failure === 'timeout' ? t('workspaceGate.timeoutBody')
    : failure === 'unexpected' ? t('workspaceGate.unexpectedBody')
    : connectionBody();

  async function chooseAccount() {
    setSigningIn(true);
    setSignInFailed(false);
    try {
      // The existing sign-in flow prompts for an account. Keep the current
      // identity until it succeeds; never fall back to token-only access.
      await signIn();
    } catch {
      setSignInFailed(true);
    } finally {
      setSigningIn(false);
    }
  }

  return <Empty role="alert" className="fixed inset-0 z-50 overflow-y-auto rounded-none bg-background">
    <EmptyHeader>
      <EmptyTitle className="text-lg font-semibold">{title}</EmptyTitle>
      <EmptyDescription>{body}</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {accessError && user?.email && <p>{t('workspaceGate.currentAccount', { email: user.email })}</p>}
      {signInFailed && <p className="text-destructive">{t('workspaceGate.googleAuthFailed')}</p>}
      {status === null && failure === 'unexpected' && message
        && <p className="max-w-md break-all font-mono text-xs text-muted-foreground">{message}</p>}
      <div className="flex flex-wrap justify-center gap-2">
        {accessError && <Button onClick={chooseAccount} disabled={signingIn}>
          {signingIn ? t('auth.signingIn') : user ? t('workspaceGate.chooseAccount') : t('workspaceGate.logIn')}
        </Button>}
        {!notFound && <Button variant="outline" onClick={onRetry} disabled={signingIn}>{t('common.retry')}</Button>}
        <Button variant="outline" asChild><a href="/">{t('workspaceGate.goHome')}</a></Button>
        {/* Self-hosted: the saved token is the only credential, so offer a way to replace it. */}
        {!isOpenAgentsDomain && <Button variant="outline" asChild>
          <a href="/?switch=1">{t('workspaceGate.useDifferentToken')}</a>
        </Button>}
      </div>
    </EmptyContent>
  </Empty>;
}
