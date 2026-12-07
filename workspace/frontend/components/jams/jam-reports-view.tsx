'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { ExternalLink, Flag, Globe, LogIn, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/dialogs-provider';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { goToCentralLogin } from '@/lib/auth-redirects';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { useFormatters, useT } from '@/lib/i18n';
import { decideJamReport, listJamReports, type ReportedJam } from '@/lib/jam-api';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';

/**
 * For the OpenAgents team: every published jam somebody reported, the ones still
 * waiting first, with what was said and by whom. A reviewer opens the jam, then
 * unpublishes it or dismisses the reports. Anyone else gets "not found".
 */
export function JamReportsView() {
  const t = useT();
  const confirm = useConfirm();
  const { formatDateTime } = useFormatters();
  const { user, idToken, loading, signIn } = useOpenAgentsAuth();
  const [jams, setJams] = useState<ReportedJam[] | null>(null);
  const [state, setState] = useState<'ok' | 'failed' | 'notTeam'>('ok');
  const [busy, setBusy] = useState<string | null>(null);
  const idTokenRef = useRef(idToken);
  idTokenRef.current = idToken;
  const signedIn = !!user && !!idToken;

  const load = useCallback(async () => {
    const token = idTokenRef.current;
    if (!token) return;
    setState('ok');
    try {
      setJams(await listJamReports(token));
    } catch (e) {
      setState(e instanceof GuestThreadError && e.status === 404 ? 'notTeam' : 'failed');
    }
  }, []);

  useEffect(() => { if (signedIn) void load(); }, [signedIn, load]);

  const decide = async (jam: ReportedJam, action: 'unpublish' | 'dismiss') => {
    const token = idTokenRef.current;
    if (!token) return;
    if (action === 'unpublish' && !(await confirm({
      title: t('jamReports.unpublishTitle'), description: t('jamReports.unpublishBody', { title: jam.title }),
      confirmText: t('jamReports.unpublish'), destructive: true,
    }))) return;
    setBusy(jam.workspaceId);
    try {
      const updated = await decideJamReport(token, jam.workspaceId, action);
      setJams((prev) => (prev || []).map((j) => (j.workspaceId === updated.workspaceId ? updated : j)));
      toast.success(t(action === 'unpublish' ? 'jamReports.unpublished' : 'jamReports.dismissed'));
    } catch {
      toast.error(t('jamReports.actionFailed'));
    } finally {
      setBusy(null);
    }
  };

  let body: React.ReactNode;
  if (loading) {
    body = <ReportsSkeleton />;
  } else if (!signedIn) {
    body = (
      <Empty className="py-16" data-reports-state="sign-in">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Flag /></EmptyMedia>
          <EmptyTitle>{t('jamReports.signInTitle')}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <Button onClick={() => goToCentralLogin(() => { void signIn(); })}><LogIn data-icon="inline-start" />{t('jams.signIn')}</Button>
        </EmptyContent>
      </Empty>
    );
  } else if (state === 'notTeam') {
    body = (
      <Empty className="py-16" data-reports-state="not-team">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Flag /></EmptyMedia>
          <EmptyTitle>{t('jamReports.notTeamTitle')}</EmptyTitle>
          <EmptyDescription>{t('jamReports.notTeamBody', { email: user?.email || '' })}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  } else if (state === 'failed') {
    body = (
      <Empty className="py-16" data-reports-state="error">
        <EmptyHeader><EmptyTitle>{t('jamReports.loadFailed')}</EmptyTitle></EmptyHeader>
        <EmptyContent><Button variant="outline" onClick={() => void load()}><RefreshCw data-icon="inline-start" />{t('jams.retry')}</Button></EmptyContent>
      </Empty>
    );
  } else if (!jams) {
    body = <ReportsSkeleton />;
  } else if (jams.length === 0) {
    body = (
      <Empty className="rounded-xl border border-dashed py-12" data-reports-state="empty">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Flag /></EmptyMedia>
          <EmptyTitle>{t('jamReports.emptyTitle')}</EmptyTitle>
          <EmptyDescription>{t('jamReports.emptyBody')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  } else {
    body = (
      <ul className="flex flex-col gap-3" aria-label={t('jamReports.title')} data-reports-list="">
        {jams.map((jam) => (
          <li key={jam.workspaceId} className="flex flex-col gap-3 rounded-xl border bg-background p-4" data-reported-jam={jam.workspaceId} data-open={jam.open ? '' : undefined}>
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium">{jam.title}</span>
                  {jam.open
                    ? <Badge variant="destructive">{t('jamReports.waiting')}</Badge>
                    : <Badge variant="secondary">{t('jamReports.reviewed')}</Badge>}
                  {jam.deleted
                    ? <Badge variant="outline">{t('jamReports.deleted')}</Badge>
                    : jam.published
                      ? <Badge variant="outline"><Globe />{t('jamReports.published')}</Badge>
                      : <Badge variant="outline">{t('jamReports.notPublished')}</Badge>}
                </div>
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {t('jamReports.owner', { name: jam.owner.name || '—', email: jam.owner.email || '—' })}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {jam.url && !jam.deleted && (
                  <Button size="sm" variant="outline" asChild>
                    <a href={jam.url} target="_blank" rel="noreferrer"><ExternalLink data-icon="inline-start" />{t('jams.open')}</a>
                  </Button>
                )}
                {jam.open && (
                  <Button size="sm" variant="outline" disabled={busy === jam.workspaceId} onClick={() => void decide(jam, 'dismiss')} data-report-dismiss="">
                    {t('jamReports.dismiss')}
                  </Button>
                )}
                {jam.published && !jam.deleted && (
                  <Button size="sm" variant="destructive" disabled={busy === jam.workspaceId} onClick={() => void decide(jam, 'unpublish')} data-report-unpublish="">
                    {t('jamReports.unpublish')}
                  </Button>
                )}
              </div>
            </div>
            <ul className="flex flex-col gap-2">
              {jam.reports.map((report, i) => (
                <li key={`${report.at}-${i}`} className="rounded-lg bg-muted/50 px-3 py-2" data-report="">
                  <p className="whitespace-pre-wrap break-words text-sm">{report.reason}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('jamReports.reportedBy', { who: report.by || t('jamReports.anonymous'), date: formatDateTime(report.at) })}
                  </p>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col bg-background lg:bg-sidebar lg:p-2">
      <div className="flex min-h-0 flex-1 flex-col lg:rounded-xl lg:border lg:bg-background">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4 lg:h-12">
          <a href="/" className="flex items-center gap-2" aria-label="OpenAgents">
            <span className="flex size-5 items-center justify-center overflow-hidden">
              <Image src="/logo-black.png" alt="" width={20} height={20} className="size-full object-contain dark:hidden" />
              <Image src="/logo-white.png" alt="" width={20} height={20} className="hidden size-full object-contain dark:block" />
            </span>
          </a>
          <h1 className="font-heading text-base font-medium">{t('jamReports.title')}</h1>
        </header>
        <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-6 lg:px-8">
          <p className="mb-5 text-sm text-muted-foreground">{t('jamReports.subtitle')}</p>
          {body}
        </main>
      </div>
    </div>
  );
}

function ReportsSkeleton() {
  return (
    <div className="flex flex-col gap-3" role="status" aria-busy="true" data-reports-state="loading">
      {[0, 1].map((i) => (
        <div key={i} className="flex flex-col gap-3 rounded-xl border p-4">
          <Skeleton className="h-4 w-56" /><Skeleton className="h-3 w-72" /><Skeleton className="h-12 w-full" />
        </div>
      ))}
    </div>
  );
}
