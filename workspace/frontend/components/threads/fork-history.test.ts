import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TranslateFn } from '@/lib/i18n/i18n-context';
import { FORK_HISTORY_ALL, forkHistoryOptions, readForkHistoryChoice, saveForkHistoryChoice } from './fork-history';

function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    },
  });
  return store;
}

afterEach(() => vi.unstubAllGlobals());

describe('fork history choice', () => {
  it('offers everything first, then the newest-N limits, then no messages', () => {
    const t = (key: string, params?: Record<string, string | number>) => (params ? `${key}:${params.count}` : key);
    expect(forkHistoryOptions(t as TranslateFn)).toEqual([
      { value: 'all', label: 'threads.forkHistoryAll' },
      { value: '200', label: 'threads.forkHistoryLast:200' },
      { value: '100', label: 'threads.forkHistoryLast:100' },
      { value: '50', label: 'threads.forkHistoryLast:50' },
      { value: '20', label: 'threads.forkHistoryLast:20' },
      { value: '0', label: 'threads.forkHistoryNone' },
    ]);
  });

  it('starts from all messages and remembers the last choice', () => {
    stubStorage();
    expect(readForkHistoryChoice()).toBe(FORK_HISTORY_ALL);
    saveForkHistoryChoice('50');
    expect(readForkHistoryChoice()).toBe('50');
  });

  it('ignores a saved value that is no longer offered', () => {
    const store = stubStorage({ 'oa.forkHistory': '7' });
    expect(readForkHistoryChoice()).toBe(FORK_HISTORY_ALL);
    saveForkHistoryChoice('banana');
    expect(store.get('oa.forkHistory')).toBe('7');
  });

  it('falls back to all messages when storage is unavailable', () => {
    vi.stubGlobal('window', { get localStorage(): Storage { throw new Error('blocked'); } });
    expect(readForkHistoryChoice()).toBe(FORK_HISTORY_ALL);
    expect(() => saveForkHistoryChoice('20')).not.toThrow();
  });
});
