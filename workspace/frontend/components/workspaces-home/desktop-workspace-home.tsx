'use client';

import React, { useMemo, useState } from 'react';
import { ArrowRight, Plus, RotateCw, Search } from 'lucide-react';

import { Button } from '@/components/ui/reui/button';
import { Input } from '@/components/ui/reui/input';
import type { AccountWorkspace } from '@/lib/account-api';
import { useFormatters, useT, type MessageKey } from '@/lib/i18n';
import { Spinner } from '@/components/ui/spinner';
import { byLastUsed, lastUsedLabel, matchWorkspaces, usedGroup, type UsedGroup } from '@/lib/workspace-last-used';

const ROLE_LABEL: Record<AccountWorkspace['role'], MessageKey> = {
  owner: 'admin.roleOwner',
  admin: 'admin.roleAdmin',
  member: 'admin.roleMember',
  viewer: 'admin.roleViewer',
};

function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

const GROUPS: Array<[UsedGroup, MessageKey]> = [
  ['today', 'dashboard.groupToday'],
  ['week', 'dashboard.groupWeek'],
  ['month', 'dashboard.groupMonth'],
  ['older', 'dashboard.groupOlder'],
];

/** From this many workspaces on, the list gets a search field. */
const SEARCH_FROM = 8;

/**
 * One line per workspace: its name, then when it was last used at the right
 * edge, where the eye can run down the column and see the order.
 */
function WorkspaceRow({ workspace, onOpen }: { workspace: AccountWorkspace; onOpen: () => void }) {
  const t = useT();
  const { locale, formatDateTime } = useFormatters();
  // The owner's own workspaces are the usual case and carry no badge.
  const role = workspace.role === 'owner' ? null : ROLE_LABEL[workspace.role];
  const used = workspace.hasMessages === false || !workspace.lastActivityAt
    ? null
    : lastUsedLabel(workspace.lastActivityAt, locale, t('common.justNow'));
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        data-testid="workspace-row"
        className="group flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted text-xs font-semibold">
          {initialsOf(workspace.name)}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate text-sm font-medium">{workspace.name}</span>
          {role && (
            <span className="shrink-0 rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground">{t(role)}</span>
          )}
        </span>
        <span
          className="shrink-0 text-xs text-muted-foreground tabular-nums"
          title={used && workspace.lastActivityAt ? formatDateTime(workspace.lastActivityAt) : undefined}
        >
          {used ?? t('dashboard.noMessages')}
        </span>
        <ArrowRight className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
      </button>
    </li>
  );
}

function WorkspaceRows({ workspaces, onOpen }: { workspaces: AccountWorkspace[]; onOpen: (workspace: AccountWorkspace) => void }) {
  return (
    <ul className="m-0 list-none divide-y overflow-hidden rounded-xl border bg-card p-0 shadow-xs">
      {workspaces.map((ws) => <WorkspaceRow key={ws.workspaceId} workspace={ws} onOpen={() => onOpen(ws)} />)}
    </ul>
  );
}

export interface DesktopWorkspaceHomeProps {
  workspaces: AccountWorkspace[];
  loading: boolean;
  /** Already translated. */
  error: string | null;
  onRetry: () => void;
  onOpen: (workspace: AccountWorkspace) => void;
  create: {
    open: boolean;
    name: string;
    pending: boolean;
    /** The request is out: the form neither starts over nor looks cancellable. */
    locked: boolean;
    /** What the request is waiting on, and the way on when it stalls. */
    status: React.ReactNode;
    onOpen: () => void;
    onClose: () => void;
    onName: (name: string) => void;
    onSubmit: (e: React.FormEvent) => void;
  };
}

/**
 * All Workspaces inside the desktop app, in the launcher's own look — shadcn's
 * neutral cards, hairline borders and semantic colours, so it follows the
 * app's light and dark themes — instead of the website's thick black frames
 * and offset shadows, which read as a different app inside the window.
 *
 * Presentation only: the list, the create flow and the auto-enter rules stay
 * in MembershipHome (app/page.tsx), which renders this when it runs in the
 * desktop app. The launcher's sidebar carries the brand and the account, so
 * there is no header here.
 */
export function DesktopWorkspaceHome({ workspaces, loading, error, onRetry, onOpen, create }: DesktopWorkspaceHomeProps) {
  const t = useT();
  const [query, setQuery] = useState('');
  // Most recently used first, whatever order the server sent.
  const ordered = useMemo(() => byLastUsed(workspaces), [workspaces]);
  const searching = query.trim() !== '';
  const matches = useMemo(() => matchWorkspaces(ordered, query), [ordered, query]);
  const groups = useMemo(() => {
    const now = Date.now();
    return GROUPS
      .map(([group, label]) => ({ group, label, items: ordered.filter((ws) => usedGroup(ws.lastActivityAt, now) === group) }))
      .filter((g) => g.items.length > 0);
  }, [ordered]);

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* The launcher's page frame (its PageHeader: `px-9 pt-7`, a bold
          2xl title, the content 24px under it), so moving between This
          Computer's pages and this one does not shift the title. The list
          itself stops at a readable width: a name and its date at opposite
          edges of a wide window can't be read as one line. */}
      <main className="max-w-4xl px-9 pt-7 pb-8">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <h1 className="m-0 text-2xl font-bold tracking-tight">{t('dashboard.desktopHeading')}</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('dashboard.subtitle')}
              {!loading && workspaces.length > 0 && <> · {t('dashboard.workspaceCount', { count: workspaces.length })}</>}
            </p>
          </div>
          {!loading && (
            <div className="flex items-center gap-2">
              {workspaces.length >= SEARCH_FROM && (
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('dashboard.searchPlaceholder')}
                    aria-label={t('dashboard.searchPlaceholder')}
                    data-testid="workspace-search"
                    className="w-56 pl-8"
                  />
                </div>
              )}
              {/* Gone while its form is open below, as on the web. */}
              {!create.open && (
                <Button variant="primary" onClick={create.onOpen} data-testid="create-workspace-card">
                  <Plus className="size-4" />{t('dashboard.newWorkspace')}
                </Button>
              )}
            </div>
          )}
        </div>

        {error && (
          <div role="alert" className="mb-6 flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={onRetry} className="shrink-0">
              <RotateCw className="size-3.5" />{t('common.retry')}
            </Button>
          </div>
        )}

        {create.open && (
          <form onSubmit={create.onSubmit} className="mb-6 space-y-3 rounded-xl border bg-card p-4 shadow-xs">
            <h2 className="text-sm font-semibold">{t('dashboard.nameTitle')}</h2>
            <Input autoFocus value={create.name} onChange={(e) => create.onName(e.target.value)} placeholder={t('dashboard.namePlaceholder')} />
            <div className="flex items-center gap-2">
              <Button type="submit" variant="primary" disabled={create.pending}>
                {create.pending ? <Spinner aria-hidden="true" className="size-4" /> : <Plus className="size-4" />}
                {t('dashboard.createWorkspace')}
              </Button>
              <Button type="button" variant="ghost" onClick={create.onClose} disabled={create.locked}>
                {t('common.cancel')}
              </Button>
            </div>
            {create.status}
          </form>
        )}

        {loading ? (
          <div className="divide-y overflow-hidden rounded-xl border bg-card">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                <div className="size-8 animate-pulse rounded-md bg-muted" />
                <div className="h-3.5 w-40 animate-pulse rounded bg-muted" />
              </div>
            ))}
          </div>
        ) : workspaces.length === 0 ? (
          !error && !create.open && (
            <div className="rounded-xl border border-dashed px-4 py-10 text-center">
              <p className="text-sm font-medium">{t('dashboard.emptyTitle')}</p>
              <p className="mt-1 text-sm text-muted-foreground">{t('dashboard.emptyBody')}</p>
            </div>
          )
        ) : searching ? (
          matches.length > 0
            ? <WorkspaceRows workspaces={matches} onOpen={onOpen} />
            : <p className="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">{t('dashboard.noMatch', { query: query.trim() })}</p>
        ) : (
          <div className="space-y-6">
            {groups.map(({ group, label, items }) => (
              <section key={group} data-testid={`workspace-group-${group}`}>
                <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">{t(label)}</h2>
                <WorkspaceRows workspaces={items} onOpen={onOpen} />
              </section>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
