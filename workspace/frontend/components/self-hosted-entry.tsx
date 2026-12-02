'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { clearWorkspaceCookie, readWorkspaceCookie, setWorkspaceCookie } from '@/lib/workspace-cookie';
import { resolveWorkspaceToken } from '@/lib/workspace-token';
import { currentRouteSearch } from '@/lib/route-search';
import { WorkspaceAccessGate, type WorkspaceGateError } from './workspace-access-gate';
import { useT } from '@/lib/i18n';

function failureKind(failure: unknown): 'invalid' | 'unavailable' {
  return failure instanceof Error && failure.message === 'invalid' ? 'invalid' : 'unavailable';
}

export function SelfHostedEntry() {
  const router = useRouter();
  const t = useT();
  const [resolved, setResolved] = useState(false);
  const [error, setError] = useState<WorkspaceGateError | null>(null);
  useEffect(() => {
    let active = true;
    const search = new URLSearchParams(currentRouteSearch());
    const token = search.get('token')?.trim();
    const saved = readWorkspaceCookie();
    if (token) {
      // An explicit token takes precedence over a previous workspace cookie.
      void resolveWorkspaceToken(token).then((slug) => {
        if (!active) return;
        setWorkspaceCookie(slug, token);
        router.replace(`/${encodeURIComponent(slug)}`);
      }).catch((failure) => {
        if (!active) return;
        setError(failureKind(failure));
        setResolved(true);
      });
    } else if (search.has('switch')) {
      // "Use a different token": forget the saved workspace and ask again.
      clearWorkspaceCookie();
      setResolved(true);
    } else if (saved) {
      // Check the saved token first so a revoked one can't lock the user into
      // a workspace that will only reject it.
      void resolveWorkspaceToken(saved.token).then((slug) => {
        if (!active) return;
        if (slug !== saved.slug) setWorkspaceCookie(slug, saved.token);
        router.replace(`/${encodeURIComponent(slug)}`);
      }).catch((failure) => {
        if (!active) return;
        if (failureKind(failure) === 'invalid') {
          clearWorkspaceCookie();
          setError('expired');
          setResolved(true);
        } else {
          // The workspace page has its own retry for a passing outage.
          router.replace(`/${encodeURIComponent(saved.slug)}`);
        }
      });
    } else {
      setResolved(true);
    }
    return () => { active = false; };
  }, [router]);
  return resolved ? <WorkspaceAccessGate error={error} /> : (
    <div className="flex min-h-screen items-center justify-center" role="status">{t('workspaceGate.opening')}</div>
  );
}
