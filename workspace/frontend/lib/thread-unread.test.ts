import { describe, it, expect } from 'vitest';
import { threadOnScreen, threadUnreadState } from './thread-unread';
import type { WorkspaceSession } from './types';
const session = (id: string, unreadCount: number, completionAt: number | null = null) => ({ sessionId: id, unreadCount, readAt: 100, completionAt }) as WorkspaceSession;
describe('thread unread state', () => {
  it('counts all unread messages but only highlights attributed completions', () => {
    const result = threadUnreadState([session('mine', 3, 150), session('others', 5)], { mine: 100, others: 100 }, null);
    expect(result.counts).toEqual({ mine: 3, others: 5 });
    expect([...result.completed]).toEqual(['mine']);
  });
  it('clears counts and highlights on opening or reading despite stale polls', () => {
    const rows = [session('mine', 3, 150)];
    expect(threadUnreadState(rows, { mine: 100 }, 'mine').counts).toEqual({});
    const result = threadUnreadState(rows, { mine: 200 }, null);
    expect(result.counts).toEqual({});
    expect(result.completed.size).toBe(0);
  });
  it('gives a muted thread no count and no finished mark', () => {
    const rows = [session('quiet', 4, 150), session('loud', 2, 150)];
    const result = threadUnreadState(rows, { quiet: 100, loud: 100 }, null, new Set(['quiet']));
    expect(result.counts).toEqual({ loud: 2 });
    expect([...result.completed]).toEqual(['loud']);
  });
  it('does not count unbaselined or empty threads', () => {
    expect(threadUnreadState([session('new', 10), session('read', 0)], { read: 100 }, null).counts).toEqual({});
  });
  it('lets the selected thread show as finished while it is hidden behind the monitor wall', () => {
    const rows = [session('selected', 1, 150)];
    // Thread view: the selected thread is on screen, so nothing to flag.
    expect(threadUnreadState(rows, { selected: 100 }, threadOnScreen(false, null, 'selected')).completed.size).toBe(0);
    // Monitor wall, nothing opened: the same thread is not being looked at.
    expect([...threadUnreadState(rows, { selected: 100 }, threadOnScreen(true, null, 'selected')).completed]).toEqual(['selected']);
    // Opened full screen on the wall: read again.
    expect(threadUnreadState(rows, { selected: 100 }, threadOnScreen(true, 'selected', 'other')).completed.size).toBe(0);
  });
});
