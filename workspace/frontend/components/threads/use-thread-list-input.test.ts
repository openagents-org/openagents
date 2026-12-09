// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MessageSearchHit, MessageSearchPage } from '@/lib/types';

const api = vi.hoisted(() => ({ searchMessages: vi.fn() }));
vi.mock('@/lib/api', () => ({ workspaceApi: { searchMessages: api.searchMessages } }));

import { useThreadSearch } from './use-thread-list-input';

let host: HTMLDivElement, root: Root;
let search: ReturnType<typeof useThreadSearch>;
function Harness() { search = useThreadSearch(); return null; }

const hit = (thread: string, snippet = thread): MessageSearchHit => ({ id: `${thread}-${snippet}`, thread, target: `channel/${thread}`, timestamp: 1, snippet });
const page = (over: Partial<MessageSearchPage> = {}): MessageSearchPage =>
  ({ hits: [], next_cursor: null, has_more: false, scanned_until: null, timed_out: false, ...over });
const settle = async (ms = 300) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.searchMessages.mockReset();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(React.createElement(Harness)));
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.useRealTimers(); vi.unstubAllGlobals();
});

it('does not search while an input method is still composing', async () => {
  api.searchMessages.mockResolvedValue(page({ hits: [hit('a')] }));
  act(() => { search.onCompositionStart(); search.onInputChange('wai', true); });
  act(() => search.onInputChange("wai'mao", false)); // Safari reports the flag late
  await settle();
  expect(api.searchMessages).not.toHaveBeenCalled();
  expect(search.inputValue).toBe("wai'mao");
  expect(search.isSearching).toBe(false);

  act(() => search.onCompositionEnd('外贸'));
  await settle();
  expect(api.searchMessages).toHaveBeenCalledTimes(1);
  expect(api.searchMessages.mock.calls[0][0]).toBe('外贸');
  expect(search.hitsByChannel.get('a')?.snippet).toBe('a');
});

it('aborts the request still in flight when the query changes', async () => {
  const signals: AbortSignal[] = [];
  api.searchMessages.mockImplementation((_q: string, opts: { signal: AbortSignal }) => {
    signals.push(opts.signal);
    return new Promise(() => {});
  });
  act(() => search.onInputChange('launch'));
  await settle();
  act(() => search.onInputChange('launch plan'));
  expect(signals[0].aborted).toBe(true);
  await settle();
  expect(api.searchMessages).toHaveBeenCalledTimes(2);
  expect(signals[1].aborted).toBe(false);
  expect(search.searching).toBe(true);
});

it('pages further back and keeps the newest hit per thread', async () => {
  api.searchMessages
    .mockResolvedValueOnce(page({ hits: [hit('a', 'newest in a')], has_more: true, next_cursor: 'c1', scanned_until: 1_765_000_000_000 }))
    .mockResolvedValueOnce(page({ hits: [hit('a', 'older in a'), hit('b')] }));
  act(() => search.setSearchQuery('needle'));
  await settle();
  expect(search.hasMore).toBe(true);
  expect(search.scannedUntil).toBe(1_765_000_000_000);

  await act(async () => search.searchMore());
  expect(api.searchMessages.mock.calls[1][1].cursor).toBe('c1');
  expect(search.hasMore).toBe(false);
  expect(search.hitsByChannel.get('a')?.snippet).toBe('newest in a');
  expect([...search.hitsByChannel.keys()]).toEqual(['a', 'b']);
});

it('reports a failed or timed-out search instead of an empty result, and retries', async () => {
  api.searchMessages.mockRejectedValueOnce(new Error('503'));
  act(() => search.setSearchQuery('needle'));
  await settle();
  expect(search.error).toBe('failed');
  expect(search.searching).toBe(false);

  api.searchMessages.mockResolvedValueOnce(page({ timed_out: true, has_more: true }));
  await act(async () => search.searchMore());
  expect(api.searchMessages.mock.calls[1][1].cursor).toBe(null);
  expect(search.error).toBe('timeout');

  api.searchMessages.mockResolvedValueOnce(page({ hits: [hit('a')] }));
  await act(async () => search.searchMore());
  expect(search.error).toBe(null);
  expect(search.hitsByChannel.has('a')).toBe(true);
});

it('clearing the box stops searching', async () => {
  api.searchMessages.mockResolvedValue(page({ hits: [hit('a')] }));
  act(() => search.setSearchQuery('needle'));
  await settle();
  act(() => search.setSearchQuery(''));
  expect(search.isSearching).toBe(false);
  expect(search.hitsByChannel.size).toBe(0);
  expect(search.searching).toBe(false);
});
