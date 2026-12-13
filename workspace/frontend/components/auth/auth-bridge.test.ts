// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ value: { user: null as null | { email: string; displayName: string; photoURL: string | null }, idToken: null as string | null, loading: false, signOut: vi.fn(async () => undefined) } }));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => auth.value }));
const session = vi.hoisted(() => ({ value: null as null | { token: string; email: string; displayName: string | null; expiresAt: number } }));
vi.mock('@/lib/workspace-session', () => ({ loadWorkspaceSession: () => session.value }));
vi.mock('@/lib/auth-bridge', async (original) => {
  const real = await original<typeof import('@/lib/auth-bridge')>();
  // jsdom's page is at localhost: treat it as the web app that answers the Jam host.
  return { ...real, bridgeClientOrigins: () => ['https://jam.openagents.org'] };
});
vi.mock('@/lib/firebase', () => ({ getFreshIdToken: vi.fn(async () => 'renewed') }));

import { AuthBridge } from './auth-bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const JAM = 'https://jam.openagents.org';
const alex = { email: 'a@b.co', displayName: 'Alex', photoURL: null };

let host: HTMLDivElement;
let root: Root;
let parent: { postMessage: ReturnType<typeof vi.fn> };
const realParent = Object.getOwnPropertyDescriptor(window, 'parent');
beforeEach(() => {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, 'parent', { value: parent, configurable: true });
  auth.value = { user: null, idToken: null, loading: false, signOut: vi.fn(async () => undefined) };
  session.value = null;
});
afterEach(() => {
  act(() => root.unmount()); host.remove();
  if (realParent) Object.defineProperty(window, 'parent', realParent);
});
const mount = () => act(async () => { root.render(React.createElement(AuthBridge)); });
const ask = (data: unknown, origin = JAM, source: unknown = parent) => act(async () => {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source: source as MessageEventSource }));
  await Promise.resolve(); await Promise.resolve();
});

describe('the web app side of the sign-in bridge', () => {
  it('tells the Jam host who is signed in, addressed to that origin only', async () => {
    auth.value = { ...auth.value, user: alex, idToken: 'tok' };
    await mount();
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'oa-auth:state', user: alex, token: 'tok' }, JAM);
    expect(parent.postMessage.mock.calls.every(([, origin]) => origin === JAM)).toBe(true);
  });

  it('says nobody when signed out, and nothing while the sign-in is still unknown', async () => {
    auth.value = { ...auth.value, loading: true };
    await mount();
    await ask({ type: 'oa-auth:ask' });
    expect(parent.postMessage).not.toHaveBeenCalled();
    auth.value = { ...auth.value, loading: false };
    await mount();
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'oa-auth:state', user: null, token: null }, JAM);
  });

  it('answers a question from the Jam host, and ignores any other origin or window', async () => {
    auth.value = { ...auth.value, user: alex, idToken: 'tok' };
    await mount();
    parent.postMessage.mockClear();
    await ask({ type: 'oa-auth:ask' }, 'https://evil.example');
    await ask({ type: 'oa-auth:ask' }, JAM, window);
    await ask({ type: 'something-else' });
    expect(parent.postMessage).not.toHaveBeenCalled();
    await ask({ type: 'oa-auth:ask' });
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'oa-auth:state', user: alex, token: 'tok' }, JAM);
    parent.postMessage.mockClear();
    await ask({ type: 'oa-auth:ask', fresh: true });
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'oa-auth:state', user: alex, token: 'renewed' }, JAM);
  });

  it('a workspace session stored since the frame loaded counts', async () => {
    await mount();
    session.value = { token: 'sess', email: 'c@d.co', displayName: null, expiresAt: 9e9 };
    parent.postMessage.mockClear();
    await ask({ type: 'oa-auth:ask' });
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'oa-auth:state', token: 'sess', user: { email: 'c@d.co', displayName: 'c@d.co', photoURL: null } }, JAM);
  });

  it('signs out here when the Jam host asks, then says nobody', async () => {
    auth.value = { ...auth.value, user: alex, idToken: 'tok' };
    await mount();
    parent.postMessage.mockClear();
    await ask({ type: 'oa-auth:sign-out' });
    expect(auth.value.signOut).toHaveBeenCalled();
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'oa-auth:state', user: null, token: null }, JAM);
  });

  it('does nothing when opened on its own', async () => {
    Object.defineProperty(window, 'parent', { value: window, configurable: true });
    const post = vi.spyOn(window, 'postMessage');
    auth.value = { ...auth.value, user: alex, idToken: 'tok' };
    await mount();
    expect(post).not.toHaveBeenCalled();
  });
});
