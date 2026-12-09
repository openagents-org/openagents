// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ setLive: vi.fn() }));
const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ formatDateTime: () => 'WHEN', timeAgo: () => 'AGO' }) }));
vi.mock('@/lib/jam-live', async (original) => ({ ...(await original<typeof import('@/lib/jam-live')>()), setLive: api.setLive }));
vi.mock('@/components/ui/select', () => {
  const none = () => null;
  return { Select: none, SelectContent: none, SelectGroup: none, SelectItem: none, SelectTrigger: none, SelectValue: none };
});

import { LiveBadge, LiveSettingRow } from './jam-live';

const creds = { slug: 'jam-1', token: 'tok' };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.setLive.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = async (node: React.ReactElement) => { await act(async () => { root.render(node); }); await act(async () => { await Promise.resolve(); }); };
const click = async (selector: string) => { await act(async () => { (host.querySelector(selector) as HTMLElement).click(); }); await act(async () => { await Promise.resolve(); }); };
const type = async (selector: string, value: string) => {
  const box = host.querySelector(selector) as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('scheduled posts of a published jam', () => {
  it('asks what to post before anything is turned on, then saves it with the schedule', async () => {
    const onChange = vi.fn();
    api.setLive.mockResolvedValue({ published: true, cloudReady: true, live: { on: true } });
    await render(React.createElement(LiveSettingRow, { creds, state: { published: true, cloudReady: true, live: null }, onChange }));
    expect(host.querySelector('[data-jam-live-form]')).toBeNull();
    await click('[data-jam-live-switch]');
    expect(api.setLive).not.toHaveBeenCalled();
    expect((host.querySelector('[data-jam-live-save]') as HTMLButtonElement).disabled).toBe(true);
    await type('[data-jam-live-instruction]', ' Post the news. ');
    await click('[data-jam-live-save]');
    expect(api.setLive).toHaveBeenCalledTimes(1);
    const [, body] = api.setLive.mock.calls[0];
    expect(body.on).toBe(true);
    expect(body.instruction).toBe('Post the news.');
    expect(body.schedule.type).toBe('daily');
    expect(onChange).toHaveBeenCalledWith({ published: true, cloudReady: true, live: { on: true } });
    expect(host.querySelector('[data-jam-live-form]')).toBeNull();
  });

  it('shows what is set, turns off with the switch, and says why it stopped', async () => {
    const live = { on: true, instruction: 'Post the news.', schedule: { type: 'interval' as const, intervalMinutes: 240 }, nextAt: '2026-12-10T09:00:00Z', lastAt: '2026-12-09T09:00:00Z', lastStatus: 'done', stopped: false, lastError: null };
    api.setLive.mockResolvedValue({ published: true, cloudReady: true, live: { ...live, on: false } });
    await render(React.createElement(LiveSettingRow, { creds, state: { published: true, cloudReady: true, live }, onChange: vi.fn() }));
    const summary = host.querySelector('[data-jam-live-summary]')!.textContent!;
    expect(summary).toContain('Post the news.');
    expect(summary).toContain('jamFork.liveEvery:{"count":4}');
    expect(summary).toContain('jamFork.liveLast:{"ago":"AGO"}');
    await click('[data-jam-live-switch]');
    expect(api.setLive).toHaveBeenCalledWith(creds, { on: false });
    await render(React.createElement(LiveSettingRow, { creds, state: { published: true, cloudReady: true, live: { ...live, on: false, stopped: true, lastStatus: 'refused', lastError: 'Out of credits.' } }, onChange: vi.fn() }));
    expect(host.querySelector('[data-jam-live-problem]')!.textContent).toContain('jamFork.liveStopped');
  });

  it('tells a visitor the jam posts by itself', async () => {
    await render(React.createElement(LiveBadge, { live: { schedule: { type: 'interval', intervalMinutes: 60 }, nextAt: null, lastAt: '2026-12-09T09:00:00Z' } }));
    const badge = host.querySelector('[data-jam-live-badge]')!;
    expect(badge.textContent).toContain('jamFork.liveBadge');
    expect(badge.getAttribute('title')).toContain('"ago":"AGO"');
  });
});
