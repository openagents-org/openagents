// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ShareDialog } from './share-dialog';
import { workspaceApi } from '@/lib/api';
import type { ShareSummary } from '@/lib/types';

const state = vi.hoisted(() => ({ copy: vi.fn(), close: vi.fn() }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({ workspace: { slug: 'team', workspaceId: 'workspace-id' } }) }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key, useFormatters: () => ({ formatDateTime: () => 'DT' }) }));
vi.mock('@/lib/api', () => ({ ApiError: class extends Error { status = 0; }, workspaceApi: { createShare: vi.fn(), listShares: vi.fn(), deleteShare: vi.fn(), getThreadLink: vi.fn(), listGuestLinks: vi.fn(async () => []) } }));
vi.mock('@/lib/share-origin', () => ({ shareOrigin: () => 'https://workspace-preview.openagents.org' }));
vi.mock('@/hooks/use-copy-to-clipboard', () => ({ useCopyToClipboard: () => ({ isCopied: false, copyToClipboard: state.copy }) }));
vi.stubGlobal('React', React);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(workspaceApi.getThreadLink).mockImplementation(async sessionId => ({ id: sessionId === 'second' ? '7ad7e88c-7ebc-4ee8-bd5e-ce1ec245e6b3' : '6ad7e88c-7ebc-4ee8-bd5e-ce1ec245e6b3', session_id: sessionId }));
  vi.mocked(workspaceApi.listGuestLinks).mockResolvedValue([]);
  vi.mocked(workspaceApi.createShare).mockResolvedValue(snapshot('new', 'snapshot-token'));
  vi.mocked(workspaceApi.listShares).mockResolvedValue([]);
  vi.mocked(workspaceApi.deleteShare).mockResolvedValue(undefined);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; });
async function render(sessionId = 'thread/one', open = true) {
  await act(async () => root.render(React.createElement(ShareDialog, { open, sessionId, onOpenChange: state.close })));
}
function snapshot(id: string, shareToken: string): ShareSummary {
  return { id, shareToken, workspaceId: 'workspace-id', channelName: 'thread/one', title: null, messageCount: 2, status: 'active', createdAt: '2026-12-01T00:00:00Z' };
}
function rows() { return [...document.querySelectorAll<HTMLElement>('[data-snapshot-row]')].map(r => r.dataset.snapshotRow); }
async function click(el: Element | null | undefined) { await act(async () => { (el as HTMLElement).click(); }); }
function button(text: string) { return [...document.querySelectorAll('button')].find(b => b.textContent === text)!; }
async function snapshotTab() { await act(async () => { button('share.snapshot').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); }); }

it('defaults to a live link that can be copied without publishing a snapshot', async () => {
  await render();
  expect(document.querySelector('button[role="tab"][data-state="active"]')?.textContent).toBe('share.threadLink');
  // A thread without guest links has no guest tab.
  expect(button('share.guestLink')).toBeUndefined();
  await act(async () => button('share.copyThreadLink').click());
  expect(state.copy).toHaveBeenCalledWith('https://workspace-preview.openagents.org/team/threads/6ad7e88c-7ebc-4ee8-bd5e-ce1ec245e6b3');
  expect(workspaceApi.createShare).not.toHaveBeenCalled();
});
it('keeps snapshots as a separate explicit action', async () => {
  await render(); await snapshotTab();
  expect(workspaceApi.createShare).not.toHaveBeenCalled();
  await act(async () => button('share.createLink').click());
  expect(workspaceApi.createShare).toHaveBeenCalledWith('thread/one');
  await act(async () => button('share.copyLink').click());
  expect(state.copy).toHaveBeenCalledWith('https://workspace-preview.openagents.org/share/snapshot-token');
});
it('discards a stale snapshot response after switching threads', async () => {
  let finish!: (value: Awaited<ReturnType<typeof workspaceApi.createShare>>) => void;
  vi.mocked(workspaceApi.createShare).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await render(); await snapshotTab();
  await act(async () => button('share.createLink').click());
  await render('second');
  await act(async () => finish(snapshot('old', 'old')));
  expect(document.querySelector<HTMLInputElement>('input')?.value).toBe('https://workspace-preview.openagents.org/team/threads/7ad7e88c-7ebc-4ee8-bd5e-ce1ec245e6b3');
  await snapshotTab();
  expect(document.querySelector('input')).toBeNull();
  expect(button('share.createLink').disabled).toBe(false);
});
it('lists the thread\u2019s public snapshots and stops one only after confirming', async () => {
  vi.mocked(workspaceApi.listShares).mockResolvedValue([snapshot('a', 'tok-a'), snapshot('b', 'tok-b')]);
  await render(); await snapshotTab();
  expect(workspaceApi.listShares).toHaveBeenCalledWith('thread/one');
  expect(rows()).toEqual(['a', 'b']);
  const rowA = document.querySelector('[data-snapshot-row="a"]')!;
  await click(rowA.querySelector('[data-snapshot-copy]'));
  expect(state.copy).toHaveBeenCalledWith('https://workspace-preview.openagents.org/share/tok-a');
  await click(rowA.querySelector('[data-snapshot-stop]'));
  expect(workspaceApi.deleteShare).not.toHaveBeenCalled();
  await click(rowA.querySelector('[data-snapshot-stop-confirm]'));
  expect(workspaceApi.deleteShare).toHaveBeenCalledWith('a');
  expect(rows()).toEqual(['b']);
});
it('keeps the snapshot listed when stopping it fails', async () => {
  vi.mocked(workspaceApi.listShares).mockResolvedValue([snapshot('a', 'tok-a')]);
  vi.mocked(workspaceApi.deleteShare).mockRejectedValue(new Error('offline'));
  await render(); await snapshotTab();
  await click(document.querySelector('[data-snapshot-stop]'));
  await click(document.querySelector('[data-snapshot-stop-confirm]'));
  expect(rows()).toEqual(['a']);
  expect(document.body.textContent).toContain('share.snapshotStopFailed');
});
it('lists a new snapshot, and stopping it clears its link', async () => {
  await render(); await snapshotTab();
  expect(document.querySelector('[data-snapshot-list]')).toBeNull();
  await act(async () => button('share.createLink').click());
  expect(rows()).toEqual(['new']);
  expect(document.querySelector<HTMLInputElement>('input')?.value).toBe('https://workspace-preview.openagents.org/share/snapshot-token');
  await click(document.querySelector('[data-snapshot-stop]'));
  await click(document.querySelector('[data-snapshot-stop-confirm]'));
  expect(rows()).toEqual([]);
  expect(document.querySelector('input')).toBeNull();
  expect(button('share.createLink').disabled).toBe(false);
});
it('says so when the snapshots cannot be loaded', async () => {
  vi.mocked(workspaceApi.listShares).mockRejectedValue(new Error('offline'));
  await render(); await snapshotTab();
  expect(document.body.textContent).toContain('share.snapshotListFailed');
});
