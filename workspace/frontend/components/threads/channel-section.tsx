'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Hash, Plus } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { WithTooltip } from '@/components/ui/with-tooltip';

const collapsedKey = (workspaceId: string) => `oa:channels-collapsed:${workspaceId}`;

/**
 * The workspace's channels as the first group of the conversation list. It is
 * built like a project group (same header, guide line and rows), so the list
 * reads as one; what sets it apart is that it is always first and its rows are
 * ordered by name, so a channel keeps its place however busy the threads are.
 */
export function ChannelGroup({ workspaceId, count, unread, onNew, children }: {
  workspaceId: string;
  count: number;
  /** Channels with something unread: a dot on the icon, like a project's. */
  unread: number;
  onNew: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try { setCollapsed(localStorage.getItem(collapsedKey(workspaceId)) === '1'); } catch { /* storage unavailable */ }
  }, [workspaceId]);
  const toggle = () => setCollapsed(prev => {
    try { localStorage.setItem(collapsedKey(workspaceId), prev ? '0' : '1'); } catch { /* storage unavailable */ }
    return !prev;
  });

  if (!count) return null;
  return (
    <section className="relative mb-2 rounded-xl pb-1" aria-label={t('threads.tabChannels')}>
      <div className="flex items-center gap-1 px-1 pt-2 pb-1">
        <Button variant="ghost" size="sm" className="min-w-0 flex-1 shrink justify-start gap-2 px-1 text-xs font-semibold" aria-expanded={!collapsed} onClick={toggle}>
          {collapsed ? <ChevronRight className="size-3 shrink-0 text-muted-foreground" /> : <ChevronDown className="size-3 shrink-0 text-muted-foreground" />}
          <span className="relative shrink-0">
            <Hash className="size-4 text-muted-foreground" />
            {unread > 0 && <span className="absolute -top-0.5 -left-0.5 size-2 rounded-full bg-destructive ring-2 ring-background" role="status" aria-label={t('threadProjects.unread', { count: unread })} />}
          </span>
          <span className="truncate">{t('threads.tabChannels')}</span>
          <span className="font-normal tabular-nums text-muted-foreground">{count}</span>
        </Button>
        <WithTooltip label={t('threads.newChannel')}>
          <Button variant="ghost" size="icon-xs" aria-label={t('threads.newChannel')} onClick={onNew}><Plus /></Button>
        </WithTooltip>
      </div>
      {!collapsed && <div className="ml-2 border-l border-border/60 pl-1">{children}</div>}
    </section>
  );
}
