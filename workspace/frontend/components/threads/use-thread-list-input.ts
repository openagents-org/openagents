'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { workspaceApi } from '@/lib/api';
import type { MessageSearchPage } from '@/lib/types';
import type { SearchHit } from './thread-list-utils';

export type ThreadSearchError = 'timeout' | 'failed';

type PageState = Pick<MessageSearchPage, 'next_cursor' | 'has_more' | 'scanned_until'>;

/**
 * Thread-list search. Titles are filtered locally; message text is searched
 * on the server one bounded slice of history at a time, newest first, and
 * `searchMore` continues further back.
 *
 * While an input method is composing (pinyin and the like) the query is not
 * committed, so half-typed syllables never search. A new query aborts the
 * request still in flight.
 */
export function useThreadSearch() {
  const [inputValue, setInputValue] = useState('');
  const [searchQuery, setCommittedQuery] = useState('');
  const composingRef = useRef(false);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [page, setPage] = useState<PageState | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<ThreadSearchError | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const query = searchQuery.trim();

  const run = useCallback((q: string, cursor: string | null, append: boolean) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setSearching(true);
    setError(null);
    workspaceApi.searchMessages(q, { cursor, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      setHits(prev => append ? [...prev, ...result.hits] : result.hits);
      setPage({ next_cursor: result.next_cursor, has_more: result.has_more, scanned_until: result.scanned_until });
      if (result.timed_out && !result.hits.length) setError('timeout');
    }).catch(() => {
      if (!controller.signal.aborted) setError('failed');
    }).finally(() => {
      if (abortRef.current !== controller) return;
      abortRef.current = null;
      setSearching(false);
    });
  }, []);

  useEffect(() => {
    clearTimeout(debounceRef.current);
    abortRef.current?.abort();
    abortRef.current = null;
    setHits([]);
    setPage(null);
    setError(null);
    if (!query) {
      setSearching(false);
      return;
    }
    setSearching(true);
    debounceRef.current = setTimeout(() => run(query, null, false), 300);
    return () => clearTimeout(debounceRef.current);
  }, [query, run]);

  useEffect(() => () => abortRef.current?.abort(), []);

  /** Continue further back, or retry the slice that failed or timed out. */
  const searchMore = useCallback(() => {
    if (!query || abortRef.current) return;
    if (page?.has_more) run(query, page.next_cursor, true);
    else if (!page) run(query, null, false);
  }, [query, page, run]);

  const setSearchQuery = useCallback((value: string) => {
    composingRef.current = false;
    setInputValue(value);
    setCommittedQuery(value);
  }, []);
  const onInputChange = useCallback((value: string, composing = false) => {
    setInputValue(value);
    if (!composing && !composingRef.current) setCommittedQuery(value);
  }, []);
  const onCompositionStart = useCallback(() => { composingRef.current = true; }, []);
  const onCompositionEnd = useCallback((value: string) => setSearchQuery(value), [setSearchQuery]);

  // Newest hit per thread; a later page can repeat a thread with an older hit.
  const hitsByChannel = useMemo(() => {
    const map = new Map<string, SearchHit>();
    for (const hit of hits) {
      if (!map.has(hit.thread)) map.set(hit.thread, hit);
    }
    return map;
  }, [hits]);

  return {
    inputValue, searchQuery, setSearchQuery, onInputChange, onCompositionStart, onCompositionEnd,
    searching, hitsByChannel, isSearching: query.length > 0,
    hasMore: !!page?.has_more, scannedUntil: page?.scanned_until ?? null, error, searchMore,
  };
}

interface ShortcutOptions {
  shortcutIds: string[];
  currentSessionId: string | null;
  isMobile: boolean;
  setCurrentSessionId: (id: string, opts?: { skipFocus?: boolean }) => void;
  openMobileDetail: () => void;
}

/**
 * Keyboard shortcuts:
 *   1-9  → open the Nth visible thread (mirrors monitor mode's 1-6)
 *   any printable char → focus the chat input of the current thread
 */
export function useThreadShortcuts({ shortcutIds, currentSessionId, isMobile, setCurrentSessionId, openMobileDetail }: ShortcutOptions) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Don't hijack typing in any input/textarea, and skip when modifier
      // keys are held (so Cmd+1 / Ctrl+R / etc. still reach the browser).
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-browser-controls]')) return;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (target?.isContentEditable) return;

      // 1-9 → open thread by index. Pass skipFocus so the chat input doesn't
      // steal focus — the user is navigating and presses a letter to type.
      const num = parseInt(e.key, 10);
      if (num >= 1 && num <= 9) {
        const sessionId = shortcutIds[num - 1];
        if (sessionId) {
          e.preventDefault();
          setCurrentSessionId(sessionId, { skipFocus: true });
          if (isMobile) openMobileDetail();
        }
        return;
      }

      // Any single printable character → focus the chat input and let the
      // keystroke through so the character lands in the textarea.
      if (e.key.length === 1 && currentSessionId) {
        const el = document.querySelector<HTMLTextAreaElement>('textarea[data-chat-input]');
        if (el) el.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shortcutIds, currentSessionId, isMobile, setCurrentSessionId, openMobileDetail]);
}
