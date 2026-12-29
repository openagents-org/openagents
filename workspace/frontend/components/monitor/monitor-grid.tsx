'use client';

import { markCommandCenterSeen } from '@/lib/command-center-seen';
import { useEffect, useMemo, useRef, useState } from 'react';
import { List, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useWorkspace } from '@/lib/workspace-context';
import { useLayout } from '@/components/layout/layout-context';
import { AppHeaderActions, AppHeaderTitle } from '@/components/layout/app-header';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { cn } from '@/lib/utils';
import { isIssueWorkSession, isRoutineSession, monitorOrder } from '@/lib/conversation-list';
import { useT } from '@/lib/i18n';
import { MonitorTile } from './monitor-tile';
import { MonitorOverlay } from './monitor-overlay';
import { MonitorSearchPanel } from './monitor-search-panel';
import { useMonitorTiles } from './use-monitor-tiles';

export type { TileData } from './use-monitor-tiles';

export function MonitorGrid() {
  const { sessions, activeSessionIds, completedSessionIds, agents, acknowledgeCompletion, lastMessageBySession, currentSessionId, setMonitorMode, setMonitorOpenSessionId } = useWorkspace();
  const { openNewThread } = useLayout();
  const t = useT();
  const [overlaySessionId, setOverlaySessionId] = useState<string | null>(null);
  // Being on the wall counts as having opened it, also when the workspace starts here.
  useEffect(() => { markCommandCenterSeen(); }, []);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);

  // The threads the thread list shows. An agent's routine queue
  // (`routines:<agent>`, titled with the agent's name) and issue work are not
  // conversations to watch: they have their own views. The check here used
  // to match only `routine:`, so the queues took tiles on the grid.
  const activeSessions = useMemo(() => {
    // Threads waiting for the person come first, then the ones being worked on, then the rest.
    return monitorOrder(
      sessions.filter((s) => s.status === 'active' && !isRoutineSession(s) && !isIssueWorkSession(s)),
      completedSessionIds, activeSessionIds,
    );
  }, [sessions, completedSessionIds, activeSessionIds]);

  const tileCount = activeSessions.length >= 9 ? 9 : 6;
  const topSessions = useMemo(() => activeSessions.slice(0, tileCount), [activeSessions, tileCount]);
  const { tileData, messageCacheRef } = useMonitorTiles(topSessions);


  const overlaySession = sessions.find((s) => s.sessionId === overlaySessionId);

  // The thread opened full screen is the one being read: replies arriving in
  // it are seen, so they do not glow once it is closed. No other thread is.
  useEffect(() => {
    setMonitorOpenSessionId(overlaySessionId);
    return () => setMonitorOpenSessionId(null);
  }, [overlaySessionId, setMonitorOpenSessionId]);
  const closeOverlay = () => {
    // A reply that came in since the last poll was on screen too.
    if (overlaySessionId) acknowledgeCompletion(overlaySessionId);
    setOverlaySessionId(null);
  };

  const handleTileClick = (sessionId: string) => {
    acknowledgeCompletion(sessionId);
    setOverlaySessionId(sessionId);
  };

  // A thread created from the "New thread" FAB becomes the current session
  // (createSession selects it). In monitor mode there is no thread pane to
  // land in, so open it in the overlay — otherwise the user is left staring
  // at the grid with the new tile somewhere in it.
  const seenSessionRef = useRef(currentSessionId);
  useEffect(() => {
    if (currentSessionId && currentSessionId !== seenSessionRef.current) {
      setOverlaySessionId(currentSessionId);
    }
    seenSessionRef.current = currentSessionId;
  }, [currentSessionId]);

  const closeSearch = () => { setSearchOpen(false); setSearchQuery(''); };

  // Keyboard shortcuts: 1-9 opens corresponding tile overlay, / opens search, n starts a new thread
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Ignore when typing in an input/textarea or when overlay is open
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (overlaySessionId) return;

      // "/" to open search
      if (e.key === '/') {
        e.preventDefault();
        setSearchOpen(true);
        setSearchQuery('');
        setTimeout(() => searchInputRef.current?.focus(), 50);
        return;
      }

      // "n" to start a new thread (same picker as the sidebar button)
      if (e.key === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        openNewThread();
        return;
      }

      const num = parseInt(e.key, 10);
      if (num >= 1 && num <= 9) {
        const idx = num - 1;
        const session = topSessions[idx];
        if (session) {
          e.preventDefault();
          handleTileClick(session.sessionId);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [topSessions, overlaySessionId]); // eslint-disable-line react-hooks/exhaustive-deps


  // Focus search input when opened
  useEffect(() => {
    if (searchOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 50);
    }
  }, [searchOpen]);

  // Search covers every thread, beyond the ones on the grid.
  const allActiveSessions = activeSessions;

  const filteredSessions = useMemo(() => {
    if (!searchQuery.trim()) return allActiveSessions;
    const q = searchQuery.toLowerCase();
    return allActiveSessions.filter((s) => {
      const title = (s.title || '').toLowerCase();
      const preview = lastMessageBySession[s.sessionId]?.content?.toLowerCase() || '';
      return title.includes(q) || preview.includes(q);
    });
  }, [allActiveSessions, searchQuery, lastMessageBySession]);

  const handleSearchSelect = (sessionId: string) => {
    setSearchOpen(false);
    setSearchQuery('');
    handleTileClick(sessionId);
  };

  const gridIds = useMemo(() => new Set(topSessions.map((s) => s.sessionId)), [topSessions]);
  // What the wall is showing, in the header: how many of the threads are on
  // it, and how many of all threads are working or finished and unopened —
  // including ones that did not make the grid.
  // A tile's own messages can show work a few seconds before the workspace's
  // list does; the header counts what the tiles show.
  const isWorking = (id: string) => {
    if (activeSessionIds.has(id)) return true;
    const kind = tileData[id]?.lastAgentMessage?.messageType;
    return kind === 'status' || kind === 'thinking';
  };
  const workingCount = activeSessions.filter((s) => isWorking(s.sessionId)).length;
  const finishedCount = activeSessions.filter((s) => completedSessionIds.has(s.sessionId) && !isWorking(s.sessionId)).length;
  const openSearch = () => { setSearchOpen(true); setSearchQuery(''); };


  return (
    <>
      {/* The app header carries the view's name, its counts and its controls,
          so nothing floats over the tiles. "Thread list" is the way back. */}
      <AppHeaderTitle>
        <h3 className="font-heading shrink-0 text-base font-medium text-foreground">{t('monitor.title')}</h3>
        <p className="flex min-w-0 items-center gap-3 truncate text-xs text-muted-foreground">
          <span className="truncate tabular-nums">{t('monitor.showing', { shown: topSessions.length, total: activeSessions.length })}</span>
          {workingCount > 0 && (
            <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
              <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-foreground/60" />
              {t('monitor.working', { count: workingCount })}
            </span>
          )}
          {finishedCount > 0 && (
            <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-success">
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
              {t('monitor.finished', { count: finishedCount })}
            </span>
          )}
        </p>
      </AppHeaderTitle>
      <AppHeaderActions>
        <WithTooltip label={t('monitor.searchThreads')}>
          <Button variant="ghost" size="icon-sm" onClick={openSearch} aria-label={t('monitor.searchThreads')}>
            <Search />
          </Button>
        </WithTooltip>
        <Button variant="outline" size="sm" onClick={openNewThread}>
          <Plus data-icon="inline-start" />
          {t('threads.newThread')}
        </Button>
        <WithTooltip label={t('monitor.exitHint')}>
          <Button variant="outline" size="sm" onClick={() => setMonitorMode(false)}>
            <List data-icon="inline-start" />
            {t('monitor.exit')}
          </Button>
        </WithTooltip>
      </AppHeaderActions>

      <div className="relative flex h-full flex-col bg-background p-3">
        {/* Tile grid */}
        <div className={cn('grid min-h-0 flex-1 grid-cols-3 gap-3', tileCount === 9 ? 'grid-rows-3' : 'grid-rows-2')}>
          {topSessions.map((session, idx) => (
            <MonitorTile
              key={session.sessionId}
              session={session}
              tileData={tileData[session.sessionId]}
              isActive={activeSessionIds.has(session.sessionId)}
              isCompleted={completedSessionIds.has(session.sessionId)}
              agents={agents}
              onClick={() => handleTileClick(session.sessionId)}
              shortcutKey={idx + 1}
            />
          ))}
          {Array.from({ length: Math.max(0, tileCount - topSessions.length) }).map((_, i) => (
            <div
              key={`empty-${i}`}
              className="flex items-center justify-center rounded-xl border border-dashed border-border/70 text-xs text-muted-foreground/50"
            >
              {t('monitor.noThread')}
            </div>
          ))}
        </div>

        <MonitorSearchPanel
          open={searchOpen}
          inputRef={searchInputRef}
          query={searchQuery}
          onQuery={setSearchQuery}
          sessions={filteredSessions}
          gridIds={gridIds}
          lastMessageBySession={lastMessageBySession}
          agents={agents}
          onSelect={handleSearchSelect}
          onClose={closeSearch}
        />
      </div>

      {overlaySessionId && overlaySession && (
        <MonitorOverlay
          sessionId={overlaySessionId}
          session={overlaySession}
          initialMessages={messageCacheRef.current[overlaySessionId]}
          open
          onOpenChange={(open) => { if (!open) closeOverlay(); }}
        />
      )}
    </>
  );
}
