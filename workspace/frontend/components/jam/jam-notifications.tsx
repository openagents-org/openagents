'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { isControlMessage } from '@/lib/control-messages';
import { useT } from '@/lib/i18n';
import type { WorkspaceMessage } from '@/lib/types';

const PREF_KEY = 'oa-jam-notify';            // '1' on, '0' off; unset until the person chooses
const DISMISSED_KEY = 'oa-jam-notify-dismissed';
const ICON = '/android-chrome-192x192.png';

type Permission = 'default' | 'granted' | 'denied';

function permissionNow(): Permission | null {
  if (typeof window === 'undefined' || !('Notification' in window)) return null;
  return Notification.permission as Permission;
}

function read(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function write(key: string, value: string) {
  try { window.localStorage.setItem(key, value); } catch { /* private mode: the choice lasts for this visit */ }
}

/** What a notification shows of a message: its text without Markdown marks, cut short. */
export function notificationBody(content: string): string {
  const plain = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[#>\-*|\s]+/gm, '')
    .replace(/[*_`~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > 160 ? `${plain.slice(0, 157)}…` : plain;
}

/** A message worth a notification: something an agent or another person said, not a status line or the viewer's own. */
export function notifiable(message: WorkspaceMessage, isOwn: (m: WorkspaceMessage) => boolean): boolean {
  if (isControlMessage(message) || message.messageType !== 'chat') return false;
  if (message.senderType === 'system' || message.senderAddress?.startsWith('system:')) return false;
  if (message.messageId.startsWith('optimistic-') || isOwn(message)) return false;
  // A cloud agent's self-introduction when it becomes ready: nobody asked for it.
  if ((message.metadata?.jam_run as { kind?: string } | undefined)?.kind === 'readiness') return false;
  return !!message.content?.trim();
}

export interface JamNotifications {
  /** The browser can show desktop notifications at all. */
  supported: boolean;
  permission: Permission | null;
  /** Switched on by the person, and allowed by the browser. */
  on: boolean;
  /** Not chosen yet and not waved away: the page may offer it. */
  canOffer: boolean;
  /** Switch on (asks the browser the first time) or off. */
  set: (on: boolean) => Promise<void>;
  dismissOffer: () => void;
}

/**
 * Desktop notifications for a jam page: when an agent answers or someone posts while the page
 * is in the background, the browser shows it; a click brings the page back. The browser is
 * asked for permission only when the person switches it on. The choice is kept in this browser.
 */
export function useJamNotifications({ messages, isOwn, title, disabled = false }: {
  messages: WorkspaceMessage[]; isOwn: (m: WorkspaceMessage) => boolean; title: string; disabled?: boolean;
}): JamNotifications {
  const t = useT();
  const [permission, setPermission] = useState<Permission | null>(null);
  const [pref, setPref] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(true);
  useEffect(() => {
    setPermission(permissionNow());
    setPref(read(PREF_KEY));
    setDismissed(read(DISMISSED_KEY) === '1');
  }, []);
  const on = !disabled && permission === 'granted' && pref === '1';

  const set = useCallback(async (next: boolean) => {
    if (!next) { write(PREF_KEY, '0'); setPref('0'); return; }
    let now = permissionNow();
    if (now === 'default') {
      try { now = (await Notification.requestPermission()) as Permission; } catch { now = permissionNow(); }
    }
    setPermission(now);
    if (now === 'granted') { write(PREF_KEY, '1'); setPref('1'); }
  }, []);
  const dismissOffer = useCallback(() => { write(DISMISSED_KEY, '1'); setDismissed(true); }, []);

  // What was there when the page opened is not news.
  const seen = useRef<Set<string> | null>(null);
  const isOwnRef = useRef(isOwn);
  isOwnRef.current = isOwn;
  const ctx = useRef({ on, title });
  ctx.current = { on, title };
  useEffect(() => {
    const before = seen.current;
    seen.current = new Set(messages.map((m) => m.messageId));
    if (!before || !ctx.current.on || typeof document === 'undefined') return;
    // Looking at the page: the message is on the screen already.
    if (document.visibilityState !== 'hidden' && document.hasFocus()) return;
    const fresh = messages.filter((m) => !before.has(m.messageId) && notifiable(m, isOwnRef.current));
    const last = fresh[fresh.length - 1];
    if (!last) return;
    try {
      const sender = last.senderType === 'agent' ? `@${last.senderName}` : last.senderName;
      const note = new Notification(`${sender} · ${ctx.current.title}`, {
        body: fresh.length > 1 ? t('jamPage.notifyMore', { count: fresh.length, text: notificationBody(last.content) }) : notificationBody(last.content),
        icon: ICON, tag: `jam:${ctx.current.title}`,
      });
      note.onclick = () => { window.focus(); note.close(); };
    } catch { /* a browser that only allows notifications from a service worker: nothing shown */ }
  }, [messages, t]);

  return {
    supported: permission !== null, permission, on,
    canOffer: !disabled && permission === 'default' && pref === null && !dismissed,
    set, dismissOffer,
  };
}

/** Over the message box, once the person has asked something: the offer to be told when the answer comes. */
export function JamNotifyOffer({ state, agent }: { state: JamNotifications; agent?: string }) {
  const t = useT();
  if (!state.canOffer) return null;
  return (
    <div className="mb-2 flex items-center gap-2 rounded-lg border bg-muted/40 px-2.5 py-1 text-[12.5px] text-muted-foreground" role="status" data-jam-notify-offer="">
      <Bell className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{agent ? t('jamPage.notifyOffer', { agent }) : t('jamPage.notifyOfferPlain')}</span>
      <Button type="button" variant="link" size="xs" className="h-auto shrink-0 p-0 text-[12.5px] font-medium" onClick={() => { void state.set(true); }} data-jam-notify-on="">{t('jamPage.notifyTurnOn')}</Button>
      <Button type="button" variant="ghost" size="icon-xs" className="-mr-1 shrink-0" aria-label={t('shareJam.dismiss')} onClick={state.dismissOffer} data-jam-notify-dismiss=""><X /></Button>
    </div>
  );
}

/** In the page's More menu: desktop notifications on or off, and why not when the browser blocks them. */
export function JamNotifyToggle({ state }: { state: JamNotifications }) {
  const t = useT();
  if (!state.supported) return null;
  const blocked = state.permission === 'denied';
  return (
    <label className="flex items-center gap-3 px-[11px] text-sm" data-jam-notify-toggle={blocked ? 'blocked' : state.on ? 'on' : 'off'}>
      <span className="min-w-0 flex-1">
        <span className="block">{t('jamPage.notifyLabel')}</span>
        {blocked && <span className="block max-w-52 text-xs text-muted-foreground">{t('jamPage.notifyBlocked')}</span>}
      </span>
      <Switch checked={state.on} disabled={blocked} onCheckedChange={(next) => { void state.set(next); }} aria-label={t('jamPage.notifyLabel')} />
    </label>
  );
}
