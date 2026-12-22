'use client';
/**
 * Threads one person has hidden from their own list, on this device only.
 *
 * Archive and delete change the thread for everyone and need the owner's
 * rights; hiding asks nothing of the server. It is for getting a thread out of
 * the way — one that is slow to open, say — when you may not change it.
 * Stored per workspace and per signed-in account, so switching either never
 * hides somebody else's threads.
 */
import { useCallback, useSyncExternalStore } from 'react';

const STORAGE_PREFIX = 'openagents:hidden-threads:';
const EMPTY: ReadonlySet<string> = new Set();

const cache = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

export function hiddenThreadsKey(workspaceId: string, userId: string): string {
  return STORAGE_PREFIX + JSON.stringify([workspaceId, userId]);
}

function read(key: string): ReadonlySet<string> {
  const cached = cache.get(key);
  if (cached) return cached;
  let ids: ReadonlySet<string> = EMPTY;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(parsed)) ids = new Set(parsed.filter((id): id is string => typeof id === 'string'));
  } catch {
    // Private mode or a damaged value: nothing is hidden.
  }
  cache.set(key, ids);
  return ids;
}

function write(key: string, ids: ReadonlySet<string>) {
  cache.set(key, ids);
  try {
    if (ids.size) localStorage.setItem(key, JSON.stringify([...ids]));
    else localStorage.removeItem(key);
  } catch {
    // Still hidden for this session; it just won't survive a restart.
  }
  listeners.forEach((listener) => listener());
}

export function setThreadHidden(workspaceId: string, userId: string, threadId: string, hidden: boolean) {
  const key = hiddenThreadsKey(workspaceId, userId);
  const current = read(key);
  if (current.has(threadId) === hidden) return;
  const next = new Set(current);
  if (hidden) next.add(threadId);
  else next.delete(threadId);
  write(key, next);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window of the app hid or restored a thread.
  const onStorage = (event: StorageEvent) => {
    if (!event.key?.startsWith(STORAGE_PREFIX)) return;
    cache.delete(event.key);
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The ids hidden on this device for this workspace and account, and a setter. */
export function useHiddenThreads(workspaceId: string, userId: string) {
  const key = hiddenThreadsKey(workspaceId, userId);
  const hidden = useSyncExternalStore(subscribe, () => read(key), () => EMPTY);
  const setHidden = useCallback(
    (threadId: string, value: boolean) => setThreadHidden(workspaceId, userId, threadId, value),
    [workspaceId, userId],
  );
  return { hidden, setHidden };
}

export function resetHiddenThreadsForTests() {
  cache.clear();
}
