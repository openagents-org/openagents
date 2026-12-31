'use client';
/**
 * The experiment switch for talking with Yumi (Settings → Preferences → Experimental).
 *
 * Off until the person turns it on; only then does the workspace show "Talk to Yumi". Like the other switches on
 * that page it is kept in this browser, which is also where the microphone permission lives. The server has its own
 * say on top of this: nothing is offered where voice chat is not set up, or not for this person.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { workspaceApi } from '@/lib/api';

export const YUMI_VOICE_SWITCH_KEY = 'oa_yumi_voice';

const listeners = new Set<() => void>();

export function yumiVoiceSwitchOn(): boolean {
  try { return window.localStorage.getItem(YUMI_VOICE_SWITCH_KEY) === '1'; } catch { return false; }
}

export function setYumiVoiceSwitch(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(YUMI_VOICE_SWITCH_KEY, '1');
    else window.localStorage.removeItem(YUMI_VOICE_SWITCH_KEY);
  } catch { /* storage unavailable: the switch stays off */ }
  listeners.forEach((notify) => notify());
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  // Another tab of the same workspace changed it.
  const onStorage = (e: StorageEvent) => { if (e.key === YUMI_VOICE_SWITCH_KEY || e.key === null) notify(); };
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(notify); window.removeEventListener('storage', onStorage); };
}

/** Has the person turned the experiment on in this browser? */
export function useYumiVoiceSwitch(): boolean {
  return useSyncExternalStore(subscribe, yumiVoiceSwitchOn, () => false);
}

/** Is voice chat set up on this server, and for this person? Asked once per workspace; null while not known.
 * The workspace is passed in because the settings pages and the workspace view keep it in different places. */
export function useVoiceChatAvailable(workspaceId: string | undefined): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    if (!workspaceId || !workspaceApi.isConfigured()) return;
    workspaceApi.getVoiceChatConfig().then((c) => { if (active) setAvailable(!!c.enabled); }).catch(() => { if (active) setAvailable(false); });
    return () => { active = false; };
  }, [workspaceId]);
  return available;
}
