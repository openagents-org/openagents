'use client';
/**
 * What one person did with the health check banner, on this device only: which
 * failures they closed, and whether they keep the list open.
 *
 * A closed failure stays closed for a day in every thread of the workspace,
 * through reloads and through the device's own re-tests. The sidebar and the
 * agent's profile go on showing the agent as unavailable meanwhile.
 */
import { useCallback, useSyncExternalStore } from 'react';

const DISMISSED_PREFIX = 'openagents:probe-dismissed:';
const OPEN_KEY = 'openagents:probe-banner-open';
export const DISMISS_MS = 24 * 60 * 60 * 1000;

/** When each failure was closed, by probeDismissKey. */
type Dismissals = Readonly<Record<string, number>>;
const NONE: Dismissals = {};

const cache = new Map<string, Dismissals>();
let openCache: boolean | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export function dismissalsKey(workspaceId: string, userId: string): string {
  return DISMISSED_PREFIX + JSON.stringify([workspaceId, userId]);
}

/**
 * One kind of failure of one agent. A different kind is news and warns again.
 *
 * A device that names no kind (an older connector) gives nothing to tell two
 * failures apart by, so there the key is the failure itself, by when it began:
 * closing one must not silence whatever goes wrong after the agent recovered.
 */
export function probeDismissKey(nodeId: string, agentName: string, code: string | null | undefined, since?: string | null): string {
  if (!code && since) return JSON.stringify([nodeId, agentName, '', since]);
  return JSON.stringify([nodeId, agentName, code || '']);
}

/** Closed less than a day ago. A time in the future (the clock was set back) does not count. */
export function isDismissed(dismissals: Dismissals, key: string, now = Date.now()): boolean {
  const at = Object.hasOwn(dismissals, key) ? dismissals[key] : undefined;
  return at !== undefined && now >= at && now - at < DISMISS_MS;
}

function read(storageKey: string): Dismissals {
  const cached = cache.get(storageKey);
  if (cached) return cached;
  let dismissals = NONE;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      dismissals = Object.fromEntries(Object.entries(parsed).filter(([, at]) => typeof at === 'number'));
    }
  } catch {
    // Private mode or a damaged value: nothing is closed.
  }
  cache.set(storageKey, dismissals);
  return dismissals;
}

export function dismissProbes(workspaceId: string, userId: string, keys: string[], now = Date.now()) {
  const storageKey = dismissalsKey(workspaceId, userId);
  const current = read(storageKey);
  // Expired entries go out with each write, so the list cannot grow for ever.
  const next = Object.fromEntries(Object.entries(current).filter(([key]) => isDismissed(current, key, now)));
  for (const key of keys) next[key] = now;
  cache.set(storageKey, next);
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Still closed for this session; it just won't survive a reload.
  }
  notify();
}

function readOpen(): boolean {
  if (openCache === null) {
    try { openCache = localStorage.getItem(OPEN_KEY) === '1'; } catch { openCache = false; }
  }
  return openCache;
}

function setBannerOpen(open: boolean) {
  openCache = open;
  try {
    if (open) localStorage.setItem(OPEN_KEY, '1');
    else localStorage.removeItem(OPEN_KEY);
  } catch {
    // Kept for this session only.
  }
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window of the app closed a failure or folded the list.
  const onStorage = (event: StorageEvent) => {
    if (event.key === OPEN_KEY) openCache = null;
    else if (event.key?.startsWith(DISMISSED_PREFIX)) cache.delete(event.key);
    else return;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The failures this person closed in this workspace, and a way to close more. */
export function useProbeDismissals(workspaceId: string, userId: string) {
  const storageKey = dismissalsKey(workspaceId, userId);
  const dismissals = useSyncExternalStore(subscribe, () => read(storageKey), () => NONE);
  const dismiss = useCallback((keys: string[]) => dismissProbes(workspaceId, userId, keys), [workspaceId, userId]);
  return { dismissals, dismiss };
}

/** Whether the list of failing agents is unfolded. Folded until the person opens it. */
export function useProbeBannerOpen(): [boolean, (open: boolean) => void] {
  return [useSyncExternalStore(subscribe, readOpen, () => false), setBannerOpen];
}

/** Test seam: forget what was read, as a reload does. */
export function resetProbeBannerStoreForTests() {
  cache.clear();
  openCache = null;
}
