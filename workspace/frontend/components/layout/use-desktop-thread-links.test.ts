// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDesktopThreadLinks } from './use-desktop-thread-links';

const setCurrentSessionId = vi.fn();
const openView = vi.fn();
const requestMessageTarget = vi.fn();

vi.mock('@/lib/desktop-host', () => ({ desktopHost: () => ({}) }));
vi.mock('@/lib/share-origin', () => ({ shareOrigin: () => 'https://workspace.openagents.org' }));
vi.mock('@/lib/message-target', () => ({ requestMessageTarget: (...args: unknown[]) => requestMessageTarget(...args) }));
vi.mock('@/lib/api', () => ({ workspaceApi: { resolveThreadLink: vi.fn() } }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({
  workspace: { workspaceId: 'ws-1', slug: 'acme' }, sessions: [{ sessionId: 'thread-1' }], setCurrentSessionId,
}) }));
vi.mock('./layout-context', () => ({ useLayout: () => ({ openView }) }));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

let root: Root;
function Harness() { useDesktopThreadLinks(); return null; }

beforeEach(async () => {
  vi.clearAllMocks();
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(React.createElement(Harness)));
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; });

async function click(href: string) {
  const a = document.createElement('a'); a.setAttribute('href', href); document.body.append(a);
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
  await act(async () => { a.dispatchEvent(event); });
  return event;
}

it('opens a thread written as an app path, as message bodies render workspace links', async () => {
  const event = await click('/acme/threads/thread-1/messages/m1');
  expect(event.defaultPrevented).toBe(true);
  expect(setCurrentSessionId).toHaveBeenCalledWith('thread-1');
  expect(requestMessageTarget).toHaveBeenCalledWith('thread-1', 'm1');
});

it('still opens a full web link to the thread', async () => {
  await click('https://workspace.openagents.org/acme/threads/thread-1');
  expect(setCurrentSessionId).toHaveBeenCalledWith('thread-1');
});

it('leaves other links alone', async () => {
  const event = await click('/acme/issues/3');
  expect(event.defaultPrevented).toBe(false);
  expect(setCurrentSessionId).not.toHaveBeenCalled();
});
