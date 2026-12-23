'use client';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { CatalogState } from './agent-setup-types';

/**
 * What to show while the catalog is empty because it has not loaded: a
 * spinner, or the failure with a retry. Nothing once it has loaded.
 */
export function CatalogStateNotice({ state }: { state?: CatalogState }) {
  const t = useT();
  if (!state || state.status === 'ready') return null;
  if (state.status === 'loading') {
    return (
      <Empty role="status" className="border">
        <EmptyHeader>
          <EmptyMedia><Spinner /></EmptyMedia>
          <EmptyDescription>{t('connect.marketLoading')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <Empty role="alert" className="border">
      <EmptyHeader>
        <EmptyDescription>{t('connect.marketLoadFailed')}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" size="sm" onClick={state.retry}>{t('connect.marketRetry')}</Button>
      </EmptyContent>
    </Empty>
  );
}

/** Derive the per-type detection status shown as a badge in the gallery.
 *  `onKey`: the agent being edited runs on a key of its own. */
export function runtimeStatus(rt: import('@/lib/types').NodeRuntime | undefined, onKey = false) {
  if (!rt) return 'unknown' as const;
  if (!rt.installed) return 'not_installed' as const;
  // `ready` also counts a key one agent of the type holds, which a new agent,
  // or one with no key of its own, never gets: the add form said a keyless
  // DeepSeek was ready, and it failed on its first message. A type with a
  // sign-in is ready on the sign-in alone, the only choice besides a key the
  // form offers it. Devices too old to say are judged on `ready`.
  if (rt.signedIn ?? rt.typeReady ?? rt.ready) return 'ready' as const;
  if (onKey && rt.reason !== 'version_incompatible') return 'ready' as const;
  return 'needs_login' as const;
}

/**
 * The device gave a definite answer that the type is signed out: its CLI said
 * "not logged in", the only place a sign-in could be is empty, or a sign-in
 * was proven dead (`expired`). `unknown` is the device saying it cannot tell
 * (codex, codebuddy), and a device too old to report `authStatus` never said:
 * neither is a definite answer. `signedIn: false` alone is not one either;
 * the device sends it for every type that is not ready.
 */
export function signedOutForSure(rt: import('@/lib/types').NodeRuntime | undefined) {
  return rt?.authStatus === 'no_credentials' || rt?.authStatus === 'expired';
}

/** The gallery's badge state: `runtimeStatus`, with a type that has a sign-in
 *  of its own, and no definite "signed out" from the device, told apart from
 *  one with no credentials. The gallery has no catalog detail, so whether the
 *  type has a sign-in comes from the device (`signedIn` is null without one). */
export function galleryStatus(rt: import('@/lib/types').NodeRuntime | undefined) {
  const status = runtimeStatus(rt);
  if (status !== 'needs_login' || !rt) return status;
  const hasSignIn = (rt.signedIn !== undefined && rt.signedIn !== null) || !!rt.loginCommand;
  return hasSignIn && !signedOutForSure(rt) ? 'sign_in_unconfirmed' as const : status;
}

// ── Marketplace building blocks (Add-agent gallery) ─────────────────────────
// Shared by the gallery (agent-setup-market) and the desktop app's compact
// picker (agent-setup-compact).

export type GalleryStatus = ReturnType<typeof galleryStatus>;

export function marketStatusMeta(t: ReturnType<typeof useT>, status: GalleryStatus) {
  switch (status) {
    case 'ready':
      return { label: t('connect.nodeRuntimeReady'), dot: 'bg-success', text: 'text-success' };
    case 'needs_login':
      return { label: t('connect.nodeRuntimeNeedsLogin'), dot: 'bg-warning', text: 'text-warning' };
    case 'sign_in_unconfirmed':
      return { label: t('connect.nodeRuntimeSignInUnconfirmed'), dot: 'bg-warning', text: 'text-warning' };
    default:
      return { label: t('connect.nodeRuntimeWillInstall'), dot: 'bg-muted-foreground/60', text: 'text-muted-foreground' };
  }
}

export function MarketStatusBadge({ status, checking, className }: { status: GalleryStatus; checking?: boolean; className?: string }) {
  const t = useT();
  if (checking) {
    return (
      <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium text-primary whitespace-nowrap', className)}>
        <Spinner className="size-2.5" />{t('connect.nodeChecking')}
      </span>
    );
  }
  const meta = marketStatusMeta(t, status);
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap', meta.text, className)}>
      <span className={cn('size-1.5 rounded-full', meta.dot)} />
      {meta.label}
    </span>
  );
}
