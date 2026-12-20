'use client';

import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { List, Mic, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useWorkspace } from '@/lib/workspace-context';
import { useLayout } from '@/components/layout/layout-context';
import { AppHeaderActions, AppHeaderTitle } from '@/components/layout/app-header';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { cn } from '@/lib/utils';
import { isIssueWorkSession, isRoutineSession, monitorOrder } from '@/lib/conversation-list';
import { useI18n } from '@/lib/i18n';
import { MonitorTile } from './monitor-tile';
import { MonitorOverlay } from './monitor-overlay';
import { MonitorSearchPanel } from './monitor-search-panel';
import { useMonitorTiles } from './use-monitor-tiles';
import { useMonitorVoice } from './use-monitor-voice';
import { MonitorVoiceStatus, type VoiceConfirm } from './monitor-voice-status';
import { workspaceApi } from '@/lib/api';
import { agentLabel } from '@/lib/helpers';
import type { VoiceAction, VoiceScreen } from '@/lib/voice/types';
import { spokenAnswer } from '@/lib/voice/confirm';
import { readInThread } from '@/lib/voice/interpret';

export type { TileData } from './use-monitor-tiles';

/** How long a spoken reply or new thread waits for its yes before it is dropped. */
const VOICE_CONFIRM_MS = 15_000;

export function MonitorGrid() {
  const { sessions, activeSessionIds, completedSessionIds, agents, acknowledgeCompletion, lastMessageBySession, currentSessionId, setMonitorMode, currentUser, createSession, stopAllAgents, markSessionUnarchived } = useWorkspace();
  const { openNewThread } = useLayout();
  const { t, locale } = useI18n();
  const [overlaySessionId, setOverlaySessionId] = useState<string | null>(null);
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
  // The grid shows the top of that order; a spoken "next page" moves it down the list.
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(activeSessions.length / tileCount) - 1);
  const shownPage = Math.min(page, lastPage);
  const topSessions = useMemo(() => activeSessions.slice(shownPage * tileCount, (shownPage + 1) * tileCount), [activeSessions, tileCount, shownPage]);
  const { tileData, messageCacheRef } = useMonitorTiles(topSessions);


  const overlaySession = sessions.find((s) => s.sessionId === overlaySessionId);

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

  // The open thread's composer text lives here, so dictation can add to it and a spoken "send" can send it.
  const [draft, setDraft] = useState('');
  const sendRef = useRef<((text: string) => void) | null>(null);
  useEffect(() => { setDraft(''); }, [overlaySessionId]);

  const closeSearch = () => { setSearchOpen(false); setSearchQuery(''); };

  // ── Voice control ────────────────────────────────────────────────────────
  // A spoken reply to a tile and a spoken new thread go out unseen, so they wait for a spoken or clicked yes.
  // Without it, anything misheard as one of them (a cough, a voice in the room) reached an agent as a message.
  const [voiceConfirm, setVoiceConfirmState] = useState<VoiceConfirm | null>(null);
  const voiceConfirmRef = useRef<VoiceConfirm | null>(null);
  const setVoiceConfirm = (next: VoiceConfirm | null) => { voiceConfirmRef.current = next; setVoiceConfirmState(next); };
  /** The draft as it was before each dictated phrase, so "undo" can take the last one back. */
  const draftBeforeRef = useRef<string[]>([]);

  const titleOf = (sessionId?: string | null) => sessions.find((s) => s.sessionId === sessionId)?.title || t('monitor.threadFallback');
  const searchMatches = (query: string) => {
    const q = query.trim().toLowerCase();
    if (!q) return activeSessions;
    return activeSessions.filter((s) => (s.title || '').toLowerCase().includes(q)
      || (lastMessageBySession[s.sessionId]?.content?.toLowerCase() || '').includes(q));
  };

  /** What is on screen now, for the speech server: it resolves "three", a thread's name or "the second result" against this. */
  const voiceScreen = (): VoiceScreen => {
    const onGrid = new Set(topSessions.map((s) => s.sessionId));
    return {
      tiles: topSessions.map((s, i) => ({
        n: i + 1, id: s.sessionId, title: s.title || t('monitor.untitled'),
        agents: s.participants || [], working: activeSessionIds.has(s.sessionId),
      })),
      other_threads: activeSessions.filter((s) => !onGrid.has(s.sessionId)).slice(0, 40)
        .map((s) => ({ id: s.sessionId, title: s.title || t('monitor.untitled') })),
      agents: agents.map((a) => a.agentName),
      open_thread: overlaySessionId,
      ui_language: locale.toLowerCase().startsWith('zh') ? 'zh' : 'en',
      dictation: true,
      draft: voiceConfirmRef.current ? voiceConfirmRef.current.text || null : overlaySessionId && draft.trim() ? draft : null,
      ...(searchOpen && searchQuery.trim() && !overlaySessionId
        ? { search_results: searchMatches(searchQuery).slice(0, 9).map((s, i) => ({ n: i + 1, id: s.sessionId, title: s.title || t('monitor.untitled') })) }
        : {}),
    };
  };

  const sendTo = async (sessionId: string, text: string) => {
    if (sessionId === overlaySessionId && sendRef.current) { sendRef.current(text); return; }
    const sent = await workspaceApi.sendMessage(sessionId, text, currentUser.name, undefined, undefined, currentUser.id);
    if (sent.metadata?.thread_unarchived) markSessionUnarchived(sessionId);
  };

  /** Carries out one spoken action; returns what was done in words, or null when nothing was. */
  const performVoice = async (action: VoiceAction, transcript: string): Promise<string | null> => {
    const known = (id?: string) => (id && sessions.some((s) => s.sessionId === id) ? id : null);
    const text = (action.text || '').trim();
    const waiting = voiceConfirmRef.current;
    if (waiting) {
      const answer = spokenAnswer(transcript);
      if (answer === 'yes' || (!answer && action.action === 'send')) { setVoiceConfirm(null); return waiting.run(); }
      if (answer === 'no' || action.action === 'cancel') { setVoiceConfirm(null); return t('monitor.voice.notSent'); }
      // Not an answer and not a command: keep waiting. Anything typed-out ("dictate") is not added anywhere.
      if (action.action === 'none' || action.action === 'dictate') return null;
      setVoiceConfirm(null);      // a different command replaces the question
    }
    // With a thread open, speech is text for the message box unless it is plainly an order.
    if (overlaySessionId) {
      const reading = readInThread(action, transcript);
      if (reading.kind === 'send') {
        if (!draft.trim() || !sendRef.current) return t('monitor.voice.nothingToSend');
        sendRef.current(draft.trim());
        setDraft(''); draftBeforeRef.current = [];
        return t('monitor.voice.sent', { title: titleOf(overlaySessionId) });
      }
      if (reading.kind === 'clear') {
        if (!draft) return null;
        draftBeforeRef.current.push(draft); setDraft('');
        return t('monitor.voice.draftCleared');
      }
      if (reading.kind === 'undo') {
        const before = draftBeforeRef.current.pop();
        if (before === undefined) return null;
        setDraft(before);
        return t('monitor.voice.undone');
      }
      if (reading.kind === 'text') {
        if (!reading.text) return null;
        const said = reading.text;
        draftBeforeRef.current.push(draft);
        // Phrases join with a space, except where either side is Chinese, Japanese or Korean text.
        setDraft((d) => {
          const cjk = /[\u3000-\u9fff\uff00-\uffef]/;
          return !d.trim() ? said : d.replace(/\s+$/, '') + (cjk.test(d.slice(-1)) || cjk.test(said[0]) ? '' : ' ') + said;
        });
        return t('monitor.voice.drafted');
      }
      if (reading.kind === 'command') action = reading.action;
    }
    switch (action.action) {
      case 'open_thread': {
        const id = known(action.target);
        if (!id) return null;
        closeSearch();
        handleTileClick(id);
        return t('monitor.voice.opened', { title: titleOf(id) });
      }
      case 'close_thread':
        if (overlaySessionId) { setOverlaySessionId(null); return t('monitor.voice.closed'); }
        if (searchOpen) { closeSearch(); return t('monitor.voice.closed'); }
        return null;
      case 'reply': {
        const id = known(action.target);
        if (!id || !text || !currentUser.id || !currentUser.name.trim()) return null;
        setVoiceConfirm({
          summary: t('monitor.voice.confirmReply', { title: titleOf(id) }), text,
          run: async () => { await sendTo(id, text); return t('monitor.voice.sent', { title: titleOf(id) }); },
        });
        return t('monitor.voice.confirmAsked');
      }
      case 'dictate':
        return text ? t('monitor.voice.needThread') : null;
      case 'cancel':
        if (searchOpen) { closeSearch(); return t('monitor.voice.closed'); }
        return null;
      case 'new_thread': {
        const wanted = (action.agents || []).map((name) => name.trim().toLowerCase());
        const chosen = agents.filter((a) => wanted.includes(a.agentName.toLowerCase()) || wanted.includes(agentLabel(a).toLowerCase()));
        if (chosen.length === 0) { openNewThread(); return t('monitor.voice.newThreadPicker'); }
        const names = chosen.map((a) => a.agentName);
        const who = chosen.map(agentLabel).join(', ');
        setVoiceConfirm({
          summary: t('monitor.voice.confirmNewThread', { agents: who }), text,
          run: async () => {
            const session = await createSession({ master: names.length === 1 ? names[0] : undefined, participants: names });
            if (text && currentUser.id) await workspaceApi.sendMessage(session.sessionId, text, currentUser.name, undefined, undefined, currentUser.id);
            return t('monitor.voice.newThread', { agents: who });
          },
        });
        return t('monitor.voice.confirmAsked');
      }
      case 'search': {
        const query = (action.query || '').trim();
        if (!query) return null;
        setOverlaySessionId(null);
        setSearchOpen(true);
        setSearchQuery(query);
        return t('monitor.voice.searching', { query });
      }
      case 'scroll': {
        const log = document.querySelector<HTMLElement>('[role="dialog"] [data-thread-conversation] .overflow-y-auto');
        if (!overlaySessionId || !log) return null;
        const step = log.clientHeight * 0.8;
        // The message list follows new messages unless the reader has scrolled away, and it only
        // takes a real gesture as that. Announce this scroll as one, or the list snaps back to the end.
        log.dispatchEvent(new WheelEvent('wheel', { deltaY: action.direction === 'up' || action.direction === 'top' ? -1 : 1 }));
        // The ends are jumped to: a smooth scroll over a long thread stops part-way when rows are re-measured.
        if (action.direction === 'top') log.scrollTo({ top: 0 });
        else if (action.direction === 'bottom') log.scrollTo({ top: log.scrollHeight });
        else log.scrollBy({ top: action.direction === 'up' ? -step : step, behavior: 'smooth' });
        return t('monitor.voice.scrolled');
      }
      case 'page': {
        if (overlaySessionId) return null;
        const next = Math.max(0, Math.min(lastPage, shownPage + (action.direction === 'prev' ? -1 : 1)));
        if (next === shownPage) return null;
        setPage(next);
        return t('monitor.voice.page', { page: next + 1, pages: lastPage + 1 });
      }
      case 'stop_agent': {
        const id = known(action.target) || overlaySessionId;
        if (!id) return null;
        await stopAllAgents(id);
        return t('monitor.voice.stopped', { title: titleOf(id) });
      }
      default:
        return null;
    }
  };

  const voice = useMonitorVoice({
    screen: voiceScreen,
    perform: performVoice,
    onProblem: (problem) => {
      if (problem === 'short') toast(t('monitor.voice.holdHint'));
      else if (problem === 'long') toast(t('monitor.voice.tooLong'));
      else toast.error(t(problem === 'microphone' ? 'monitor.voice.noMicrophone' : problem === 'action' ? 'monitor.voice.notDone' : 'monitor.voice.noAnswer'));
    },
  });

  // An unanswered question is dropped after a while; speaking, or an answer being worked out, holds the clock.
  useEffect(() => {
    if (!voiceConfirm || voice.phase !== 'idle') return;
    const timer = setTimeout(() => { setVoiceConfirm(null); voice.report(t('monitor.voice.notSent')); }, VOICE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [voiceConfirm, voice.phase]); // eslint-disable-line react-hooks/exhaustive-deps
  // The draft belongs to the open thread: what was dictated into one is not undone into another.
  useEffect(() => { draftBeforeRef.current = []; }, [overlaySessionId]);
  const answerVoiceConfirm = (yes: boolean) => {
    const waiting = voiceConfirmRef.current;
    if (!waiting) return;
    setVoiceConfirm(null);
    if (yes) waiting.run().then((done) => { if (done) voice.report(done); }).catch(() => toast.error(t('monitor.voice.notDone')));
    else voice.report(t('monitor.voice.notSent'));
  };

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

  useEffect(() => {
    if (!voice.available) return;
    // The talk key: V, held while speaking. Where V would type a letter (a message box, a search field) it is Alt+V
    // (Option+V on a Mac). While a spoken reply or new thread waits for its yes, Enter sends it and Escape drops it.
    const typing = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'KeyV' && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.altKey || !typing(e))) {
        e.preventDefault();
        if (!e.repeat) void voice.press();
        return;
      }
      if (voiceConfirmRef.current && !typing(e) && (e.key === 'Enter' || e.key === 'Escape')) {
        e.preventDefault(); e.stopPropagation();
        answerVoiceConfirm(e.key === 'Enter');
      }
    };
    const onKeyUp = (e: KeyboardEvent) => { if (e.code === 'KeyV' || e.key === 'Alt') voice.release(); };
    const onBlur = () => voice.release();
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => { window.removeEventListener('keydown', onKeyDown, true); window.removeEventListener('keyup', onKeyUp, true); window.removeEventListener('blur', onBlur); };
  }, [voice.available, voice.press, voice.release]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const workingCount = activeSessions.filter((s) => activeSessionIds.has(s.sessionId)).length;
  const finishedCount = activeSessions.filter((s) => completedSessionIds.has(s.sessionId) && !activeSessionIds.has(s.sessionId)).length;
  const openSearch = () => { setSearchOpen(true); setSearchQuery(''); };

  // Press and hold with the mouse or a finger; the pointer is captured so letting go anywhere ends it.
  const holdToTalk = {
    onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); void voice.press(); } },
    onPointerUp: voice.release, onPointerCancel: voice.release, onLostPointerCapture: voice.release,
    onContextMenu: (e: ReactMouseEvent) => e.preventDefault(),
  };
  // The open thread covers the wall and its Voice button, so the thread's message box carries its own.
  const talkButton = voice.available ? (
    <WithTooltip label={t('monitor.voice.holdToTalk')}>
      <Button
        type="button" variant={voice.phase === 'hearing' ? 'default' : 'ghost'} size="icon-sm" data-voice-talk
        aria-label={t('monitor.voice.holdToTalk')} aria-pressed={voice.phase === 'hearing'}
        className="touch-none select-none rounded-full" {...holdToTalk}
      >
        <Mic className={cn(voice.phase === 'hearing' && 'animate-pulse')} />
      </Button>
    </WithTooltip>
  ) : null;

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
        {voice.available && (
          <WithTooltip label={t('monitor.voice.holdToTalk')}>
            <Button
              variant={voice.phase === 'hearing' ? 'default' : 'outline'} size="sm" aria-pressed={voice.phase === 'hearing'}
              className="touch-none select-none" {...holdToTalk}
            >
              <Mic data-icon="inline-start" className={cn(voice.phase === 'hearing' && 'animate-pulse')} />
              {t('monitor.voice.button')}
            </Button>
          </WithTooltip>
        )}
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
          onOpenChange={(open) => { if (!open) setOverlaySessionId(null); }}
          draft={draft}
          onDraftChange={setDraft}
          sendRef={sendRef}
          talkButton={talkButton}
        />
      )}
      {voice.available && <MonitorVoiceStatus phase={voice.phase} heard={voice.heard} confirm={voiceConfirm} onAnswer={answerVoiceConfirm} />}
    </>
  );
}
