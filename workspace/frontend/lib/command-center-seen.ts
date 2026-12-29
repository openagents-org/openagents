'use client';

import { useCallback, useEffect, useState } from 'react';

/**
 * Whether this person has opened command center before, kept in this browser.
 * Until they have, the button that opens it carries a passing shine so it is
 * found. Someone who already made a monitor view choice in any workspace
 * (`oa.monitorMode:<workspace>`) has seen it: the shine is for newcomers, not
 * for the people who use it every day.
 */
export const COMMAND_CENTER_SEEN_KEY = 'oa.commandCenterSeen';
const MONITOR_MODE_PREFIX = 'oa.monitorMode:';

type SeenStore = Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>;

export function commandCenterSeen(store: SeenStore): boolean {
  if (store.getItem(COMMAND_CENTER_SEEN_KEY) === '1') return true;
  for (let i = 0; i < store.length; i++) {
    if (store.key(i)?.startsWith(MONITOR_MODE_PREFIX)) return true;
  }
  return false;
}

export function markCommandCenterSeen(): void {
  try { localStorage.setItem(COMMAND_CENTER_SEEN_KEY, '1'); } catch { /* storage unavailable */ }
}

/** `[isNew, markSeen]`. `isNew` stays false until storage has been read, so nothing flashes on load. */
export function useCommandCenterNew(): [boolean, () => void] {
  const [isNew, setIsNew] = useState(false);
  useEffect(() => {
    try { setIsNew(!commandCenterSeen(localStorage)); } catch { /* storage unavailable: no shine */ }
  }, []);
  const markSeen = useCallback(() => { markCommandCenterSeen(); setIsNew(false); }, []);
  return [isNew, markSeen];
}
