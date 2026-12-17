// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceMessage } from '@/lib/types';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t }));

import { JamNotifyOffer, JamNotifyToggle, notifiable, notificationBody, useJamNotifications, type JamNotifications } from './jam-notifications';

const message = (id: string, over: Partial<WorkspaceMessage> = {}) => ({
  messageId: id, sessionId: 's', senderType: 'agent', senderName: 'helper', content: 'The answer is **42**.', messageType: 'chat', timestamp: 1, ...over,
}) as unknown as WorkspaceMessage;
const mine = (m: WorkspaceMessage) => m.senderName === 'me';

class FakeNotification {
  static permission = 'default';
  static asked = 0;
  static shown: { title: string; body?: string }[] = [];
  static requestPermission = vi.fn(async () => { FakeNotification.asked += 1; FakeNotification.permission = 'granted'; return 'granted'; });
  onclick: (() => void) | null = null;
  constructor(title: string, options?: { body?: string }) { FakeNotification.shown.push({ title, body: options?.body }); }
  close() {}
}

let host: HTMLDivElement;
let root: Root;
let state: JamNotifications;
let hidden = true;
function Probe({ messages }: { messages: WorkspaceMessage[] }) {
  state = useJamNotifications({ messages, isOwn: mine, title: 'Budget check' });
  return React.createElement('div', null, React.createElement(JamNotifyOffer, { state, agent: 'helper' }), React.createElement(JamNotifyToggle, { state }));
}
const render = async (messages: WorkspaceMessage[]) => { await act(async () => { root.render(React.createElement(Probe, { messages })); }); await act(async () => { await Promise.resolve(); }); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  FakeNotification.permission = 'default'; FakeNotification.asked = 0; FakeNotification.shown = [];
  (window as unknown as { Notification: unknown }).Notification = FakeNotification;
  window.localStorage.clear();
  hidden = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  vi.spyOn(document, 'hasFocus').mockImplementation(() => !hidden);
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe('desktop notifications of a jam', () => {
  it('says what is worth a notification, and shows its text without Markdown', () => {
    expect(notifiable(message('a'), mine)).toBe(true);
    expect(notifiable(message('b', { senderType: 'human', senderName: 'me' }), mine)).toBe(false);          // the viewer's own
    expect(notifiable(message('c', { messageType: 'status' }), mine)).toBe(false);                            // a status line
    expect(notifiable(message('d', { senderType: 'system' }), mine)).toBe(false);
    expect(notifiable(message('e', { metadata: { jam_run: { kind: 'readiness' } } }), mine)).toBe(false);     // the agent's self-introduction
    expect(notificationBody('## Result\n\nThe answer is **42**, see [the page](https://x.test).')).toBe('Result The answer is 42, see the page.');
    expect(notificationBody('x'.repeat(300)).length).toBe(158);
  });

  it('offers it, asks the browser only on the click, then notifies of an answer that arrives in the background', async () => {
    await render([message('m1')]);
    expect(host.querySelector('[data-jam-notify-offer]')!.textContent).toContain('jamPage.notifyOffer');
    expect(FakeNotification.asked).toBe(0);
    await act(async () => { (host.querySelector('[data-jam-notify-on]') as HTMLElement).click(); });
    await act(async () => { await Promise.resolve(); });
    expect(FakeNotification.asked).toBe(1);
    expect(state.on).toBe(true);
    expect(host.querySelector('[data-jam-notify-offer]')).toBeNull();
    expect(host.querySelector('[data-jam-notify-toggle]')!.getAttribute('data-jam-notify-toggle')).toBe('on');
    // What was there already is not news; the viewer's own message neither.
    await render([message('m1'), message('m2', { senderType: 'human', senderName: 'me', content: 'my question' })]);
    expect(FakeNotification.shown).toEqual([]);
    await render([message('m1'), message('m2', { senderType: 'human', senderName: 'me' }), message('m3', { content: 'Contractors ran **$19,500** over.' })]);
    expect(FakeNotification.shown).toEqual([{ title: '@helper · Budget check', body: 'Contractors ran $19,500 over.' }]);
  });

  it('stays quiet while the page is in front, when switched off, and when the browser blocks it', async () => {
    FakeNotification.permission = 'granted';
    window.localStorage.setItem('oa-jam-notify', '1');
    hidden = false;
    await render([message('m1')]);
    await render([message('m1'), message('m2')]);
    expect(FakeNotification.shown).toEqual([]);
    hidden = true;
    await act(async () => { await state.set(false); });
    await render([message('m1'), message('m2'), message('m3')]);
    expect(FakeNotification.shown).toEqual([]);
    expect(window.localStorage.getItem('oa-jam-notify')).toBe('0');
    expect(host.querySelector('[data-jam-notify-offer]')).toBeNull();     // chose already: not offered again
    act(() => root.unmount()); root = createRoot(host);
    FakeNotification.permission = 'denied';
    await render([message('m1')]);
    expect(host.querySelector('[data-jam-notify-toggle]')!.getAttribute('data-jam-notify-toggle')).toBe('blocked');
    expect(host.textContent).toContain('jamPage.notifyBlocked');
  });
});
