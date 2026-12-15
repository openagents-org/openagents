// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ timeAgo: () => '2 minutes ago' }) }));

import { JamPageActions, JamPageFoot, JamVersionLine } from './jam-page-bar';

let host: HTMLDivElement;
let root: Root;
const show = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); };
const click = async (selector: string) => { await act(async () => { host.querySelector<HTMLElement>(selector)!.click(); }); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('says when the file last changed and which version it is, and nothing without a time', async () => {
  await show(React.createElement(JamVersionLine, { updatedAt: '2026-12-15T08:00:00Z', version: 3 }));
  expect(host.textContent).toBe('jamPage.updated:{"ago":"2 minutes ago"} · jamPage.version:{"n":3}');
  // An older backend sends no version: the time alone.
  await show(React.createElement(JamVersionLine, { updatedAt: '2026-12-15T08:00:00Z', version: null }));
  expect(host.textContent).toBe('jamPage.updated:{"ago":"2 minutes ago"}');
  await show(React.createElement(JamVersionLine, { updatedAt: null, version: null }));
  expect(host.textContent).toBe('');
});

it('a reader’s Share copies the jam’s address; the owner’s opens the guest link instead', async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await show(React.createElement(JamPageActions, { comments: 0, url: 'https://jam.test/abc', panelOpen: true }));
  expect(host.querySelector('[data-jam-page-comment]')).toBeNull();
  expect(host.querySelector('[data-jam-page-continue]')).toBeNull();
  expect(host.querySelector('[data-jam-page-more]')).toBeNull();
  await click('[data-jam-page-share]');
  expect(writeText).toHaveBeenCalledWith('https://jam.test/abc');
  expect(host.querySelector('[data-jam-page-share]')!.textContent).toBe('jamPage.linkCopied');

  const onShare = vi.fn();
  const onContinue = vi.fn();
  const onComment = vi.fn();
  await show(React.createElement(JamPageActions, {
    comments: 2, onComment, onShare, onContinue, url: 'https://jam.test/abc', panelOpen: false, onTogglePanel: () => {},
    primary: React.createElement('button', { 'data-claim': '' }, 'Claim'), more: React.createElement('button', { 'data-publish': '' }, 'Publish'),
  }));
  writeText.mockClear();
  await click('[data-jam-page-share]');
  expect(onShare).toHaveBeenCalledTimes(1);
  expect(writeText).not.toHaveBeenCalled();
  expect(host.querySelector('[data-jam-page-comment]')!.textContent).toBe('jamPage.comment2');
  await click('[data-jam-page-comment]');
  await click('[data-jam-page-continue]');
  expect(onComment).toHaveBeenCalledTimes(1);
  expect(onContinue).toHaveBeenCalledTimes(1);
  // The claim button stays in view; the rest waits under More, mounted so a dialog it owns survives closing the menu.
  expect(host.querySelector('[data-claim]')).not.toBeNull();
  const menu = host.querySelector('[data-jam-page-more-menu]')!;
  expect(menu.querySelector('[data-publish]')).not.toBeNull();
  expect(menu.className).toContain('hidden');
  await click('[data-jam-page-more]');
  expect(menu.className.split(' ')).not.toContain('hidden');
});

it('under the work, a reader sees where the page came from and can ask about it', async () => {
  const onAsk = vi.fn();
  await show(React.createElement(JamPageFoot, { agent: 'co2-analyst', showAsk: true, onAsk, visitor: true }));
  expect(host.querySelector('[data-jam-page-made-with]')!.getAttribute('href')).toBe('https://openagents.org/jam');
  expect(host.textContent).toContain('jamPage.askPage:{"agent":"co2-analyst"}');
  await click('[data-jam-page-ask]');
  expect(onAsk).toHaveBeenCalledTimes(1);
  // The owner with the conversation open has no use for it.
  await show(React.createElement(JamPageFoot, { agent: 'co2-analyst', showAsk: false, onAsk, visitor: false }));
  expect(host.querySelector('[data-jam-page-foot]')).toBeNull();
});
