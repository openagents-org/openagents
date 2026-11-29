'use client';

import { useEffect, useState } from 'react';
import { getAccountPublicProfile } from '@/lib/account-api';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';

/** Remembered in this browser once the profile card has been seen. */
const SEEN_KEY = 'oa-handle-nudge-seen';

function seen(): boolean {
  try { return window.localStorage.getItem(SEEN_KEY) === '1'; } catch { return true; }
}

/** Called by the public profile card: opening it is enough to retire the prompt. */
export function markHandleNudgeSeen(): void {
  try { window.localStorage.setItem(SEEN_KEY, '1'); } catch { /* memory only */ }
  window.dispatchEvent(new Event(SEEN_KEY));
}

/**
 * True while the signed-in account has no handle and has never opened the
 * public profile card here. A gentle prompt only: nothing requires a handle.
 */
export function useHandleNudge(): boolean {
  const { idToken } = useOpenAgentsAuth();
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!idToken || seen()) return;
    const controller = new AbortController();
    getAccountPublicProfile(idToken, controller.signal)
      .then((profile) => { if (!controller.signal.aborted && !seen()) setShow(!profile.handle); })
      .catch(() => { /* no prompt when the profile service is unavailable */ });
    const hide = () => setShow(false);
    window.addEventListener(SEEN_KEY, hide);
    return () => { controller.abort(); window.removeEventListener(SEEN_KEY, hide); };
  }, [idToken]);
  return show;
}
