'use client';
/**
 * Threads one person has muted for themselves.
 *
 * A muted thread stays in the list and can be read as before; it just stops
 * asking for attention: no unread count, no sound, no desktop notification,
 * and the server sends that person's phone nothing for its ordinary activity
 * (see the backend's services/thread_mute). A mention of the person by name
 * still comes through everywhere.
 *
 * The list is the personal setting `muted_threads`, so it is the same on all
 * of the person's devices; the browser's copy is a cache, and all there is for
 * someone using a workspace link without an account.
 */
import { useCallback, useSyncExternalStore } from 'react';
import { ApiError, workspaceApi } from '@/lib/api';

const SETTING_KEY = 'muted_threads';
const STORAGE_PREFIX = 'openagents:muted-threads:';
const EMPTY: ReadonlySet<string> = new Set();

const cache = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();
/** Saves under way, per key: a fetch that started before one of them ended must not undo it. */
const saving = new Map<string, number>();

export function mutedThreadsKey(workspaceId: string, userId: string): string {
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
    // Private mode or a damaged value: nothing is muted until the server answers.
  }
  cache.set(key, ids);
  return ids;
}

function write(key: string, ids: ReadonlySet<string>) {
  const current = cache.get(key);
  if (current && current.size === ids.size && [...ids].every((id) => current.has(id))) return;
  cache.set(key, ids);
  try {
    if (ids.size) localStorage.setItem(key, JSON.stringify([...ids]));
    else localStorage.removeItem(key);
  } catch {
    // Still muted for this session.
  }
  listeners.forEach((listener) => listener());
}

/** Takes the list from the server, where another device may have changed it. */
export async function pullMutedThreads(workspaceId: string, userId: string): Promise<void> {
  if (!workspaceId || !userId) return;
  const key = mutedThreadsKey(workspaceId, userId);
  const before = saving.get(key) || 0;
  let remote: { value: { threads?: unknown } | null; persisted: boolean };
  try { remote = await workspaceApi.getPersonalSetting<{ threads?: unknown }>(SETTING_KEY); } catch { return; }
  if (!remote.persisted || (saving.get(key) || 0) !== before) return;
  const threads = Array.isArray(remote.value?.threads) ? remote.value!.threads.filter((id): id is string => typeof id === 'string') : [];
  write(key, new Set(threads));
}

/** Mutes or unmutes one thread. Rejects, with the change undone, when the server refuses to save it. */
export async function setThreadMuted(workspaceId: string, userId: string, threadId: string, muted: boolean): Promise<void> {
  const key = mutedThreadsKey(workspaceId, userId);
  const current = read(key);
  if (current.has(threadId) === muted) return;
  const next = new Set(current);
  if (muted) next.add(threadId);
  else next.delete(threadId);
  write(key, next);
  saving.set(key, (saving.get(key) || 0) + 1);
  try {
    await workspaceApi.putPersonalSetting(SETTING_KEY, { threads: [...read(key)] });
  } catch (error) {
    // No account behind this visit (a workspace link): the mute lives in this browser only.
    if (error instanceof ApiError && error.status === 403) return;
    const undone = new Set(read(key));
    if (muted) undone.delete(threadId);
    else undone.add(threadId);
    write(key, undone);
    throw error;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window of the app muted or unmuted a thread.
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

/** The threads this person muted in this workspace, and a setter. */
export function useMutedThreads(workspaceId: string, userId: string) {
  const key = mutedThreadsKey(workspaceId, userId);
  const muted = useSyncExternalStore(subscribe, () => read(key), () => EMPTY);
  const setMuted = useCallback(
    (threadId: string, value: boolean) => setThreadMuted(workspaceId, userId, threadId, value),
    [workspaceId, userId],
  );
  return { muted, setMuted };
}

export function resetMutedThreadsForTests() {
  cache.clear(); saving.clear();
}
