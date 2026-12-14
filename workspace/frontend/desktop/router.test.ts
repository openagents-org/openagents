// @vitest-environment jsdom
import React, { act, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePortalContainer } from '@/components/ui/portal-container';
import { DesktopRouter, usePathname, type RouteTable } from './router';

vi.mock('@/lib/workspace-session', () => ({ loadWorkspaceSession: () => null }));

let root: Root;
let container: HTMLDivElement;
const mounts: string[] = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mounts.length = 0;
  window.location.hash = '#/acme';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const e = React.createElement;

/** Counts its own mounts and shows the pathname it sees. */
function View({ name }: { name: string }) {
  const [instance] = useState(() => mounts.push(name));
  const pathname = usePathname();
  useEffect(() => {}, []);
  return e('p', { 'data-view': name }, `${name}#${instance}:${pathname}`);
}

const workspaceKey = (p: Record<string, string>) => `workspace/${p.workspaceId}`;
const ROUTES: RouteTable = [
  {
    pattern: '/:workspaceId/settings/:section',
    mountKey: (p) => `settings/${p.workspaceId}`,
    parentKey: workspaceKey,
    render: () => e(View, { name: 'settings' }),
  },
  { pattern: '/:workspaceId', mountKey: workspaceKey, render: () => e(View, { name: 'workspace' }) },
];

async function go(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

const view = (name: string) => container.querySelector(`[data-view="${name}"]`) as HTMLElement | null;

it('keeps the workspace mounted behind its settings and shares one settings mount', async () => {
  await act(async () => root.render(e(DesktopRouter, { routes: ROUTES, notFound: null })));
  expect(view('workspace')!.textContent).toBe('workspace#1:/acme');

  await go('#/acme/settings/general');
  await go('#/acme/settings/members');
  // Hidden, not unmounted, and still reading its own route.
  expect(view('workspace')!.style.display).toBe('none');
  expect(view('workspace')!.textContent).toBe('workspace#1:/acme');
  expect(view('settings')!.textContent).toBe('settings#2:/acme/settings/members');

  await go('#/acme');
  expect(view('settings')).toBeNull();
  expect(view('workspace')!.style.display).toBe('');
  expect(mounts).toEqual(['workspace', 'settings']);
});

it('drops the kept workspace when another workspace opens', async () => {
  await act(async () => root.render(e(DesktopRouter, { routes: ROUTES, notFound: null })));
  await go('#/beta/settings/general');
  expect(view('workspace')).toBeNull();
  await go('#/beta');
  expect(mounts).toEqual(['workspace', 'settings', 'workspace']);
});

/** An overlay as the UI primitives render one: portaled to the route's container. */
function Overlay() {
  const target = usePortalContainer();
  return target ? createPortal(e('div', { 'data-overlay': '' }, 'menu'), target) : null;
}

it("hides a kept route's overlays along with it", async () => {
  const routes: RouteTable = ROUTES.map((route) =>
    route.pattern === '/:workspaceId'
      ? { ...route, render: () => e(React.Fragment, null, e(View, { name: 'workspace' }), e(Overlay)) }
      : route,
  );
  await act(async () => root.render(e(DesktopRouter, { routes, notFound: null })));
  const overlay = () => container.querySelector('[data-overlay]')!.parentElement as HTMLElement;
  expect(overlay().style.display).toBe('');

  // A menu still open (or mid-close) when its item navigates must not stay
  // painted over the settings page.
  await go('#/acme/settings/general');
  expect(overlay().style.display).toBe('none');

  await go('#/acme');
  expect(overlay().style.display).toBe('');
});

it('hands another workspace to its own launcher tab instead of navigating there', async () => {
  const openRoute = vi.fn();
  vi.stubGlobal('__oaHost__', { tab: () => ({ kind: 'workspace', aliases: ['acme'] }), openRoute });
  await act(async () => root.render(e(DesktopRouter, { routes: ROUTES, notFound: null })));
  await go('#/beta');
  expect(openRoute).toHaveBeenCalledWith('/beta');
  // The page stays on its own workspace, mounted once.
  expect(window.location.hash).toBe('#/acme');
  expect(mounts).toEqual(['workspace']);
  await go('#/acme/settings/general');
  expect(openRoute).toHaveBeenCalledTimes(1);
});

it('opens Jam pages in the browser instead of reading them as a workspace', async () => {
  const openRoute = vi.fn();
  const open = vi.fn();
  vi.stubGlobal('__oaHost__', { tab: () => ({ kind: 'workspace', aliases: ['acme'] }), openRoute });
  vi.stubGlobal('__OA_WEB_URL__', 'https://workspace.example/');
  vi.stubGlobal('open', open);
  await act(async () => root.render(e(DesktopRouter, { routes: ROUTES, notFound: null })));

  await go('#/jams');
  expect(open).toHaveBeenCalledWith('https://workspace.example/jams', '_blank', 'noopener');
  // No launcher tab for a workspace called "jams", and the page stays put.
  expect(openRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('#/acme');
  expect(mounts).toEqual(['workspace']);

  // A plain link to one does the same.
  const link = document.createElement('a');
  link.href = '/jam/own/demo?token=t';
  link.setAttribute('href', '/jam/own/demo?token=t');
  container.appendChild(link);
  await act(async () => link.click());
  expect(open).toHaveBeenLastCalledWith('https://workspace.example/jam/own/demo?token=t', '_blank', 'noopener');
  expect(window.location.hash).toBe('#/acme');

  // So does a Cmd-click on next/link's `#/…` anchor, or a link with a target.
  const shimLink = document.createElement('a');
  shimLink.setAttribute('href', '#/jams');
  container.appendChild(shimLink);
  await act(async () => { shimLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })); });
  expect(open).toHaveBeenLastCalledWith('https://workspace.example/jams', '_blank', 'noopener');
  link.target = '_blank';
  link.setAttribute('href', '/jams/reports');
  await act(async () => link.click());
  expect(open).toHaveBeenLastCalledWith('https://workspace.example/jams/reports', '_blank', 'noopener');
  expect(open).toHaveBeenCalledTimes(4);
  expect(window.location.hash).toBe('#/acme');
});

it('starts on the list rather than a Jam route restored by an older bundle', async () => {
  window.location.hash = '#/jams';
  await act(async () => root.render(e(DesktopRouter, { routes: [{ pattern: '/', render: () => e(View, { name: 'home' }) }, ...ROUTES], notFound: null })));
  expect(window.location.hash).toBe('#/');
  expect(view('home')!.textContent).toBe('home#1:/');
  expect(view('workspace')).toBeNull();
});
