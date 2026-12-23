// @vitest-environment jsdom
// The auth provider on a page shown inside the OpenAgents mobile app (see lib/app-host).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpenAgentsAuthProvider, useOpenAgentsAuth } from './openagents-auth-context';

const mocks = vi.hoisted(() => ({ setRefresher: vi.fn(), clearRefresher: vi.fn(), signOutUser: vi.fn() }));
vi.mock('./workspace-session', () => ({
  loadWorkspaceSession: () => null, clearWorkspaceSession: vi.fn(), renewWorkspaceSession: vi.fn(), sessionNeedsRenewal: () => false,
}));
vi.mock('./api', () => ({ workspaceApi: { setBearerRefresher: mocks.setRefresher, clearBearerRefresher: mocks.clearRefresher } }));
vi.mock('./firebase', () => ({ signOutUser: mocks.signOutUser, onIdTokenChange: () => () => {} }));

interface Message { id: number; method: string; nonce: string }
type Answer = (message: Message) => { result?: unknown; error?: string } | undefined;
type AppWindow = {
  OpenAgentsApp?: { postMessage(raw: string): void };
  __oaAppNonce?: string;
  __oaAppReady?: () => void;
  __oaAppReply?: (id: number, result: unknown, error: string | null) => void;
};
const w = window as unknown as AppWindow;
const SAM = { token: 'app-token', email: 'sam@example.com', displayName: 'Sam' };

let sent: Message[];
/** What the app does with a call; returning nothing means it never replies. */
let answer: Answer;
let root: Root;
let container: HTMLDivElement;
let auth: ReturnType<typeof useOpenAgentsAuth>;
function View() { auth = useOpenAgentsAuth(); return null; }

async function mount() {
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(React.createElement(OpenAgentsAuthProvider, null, React.createElement(View))));
}
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** The app, once the page has finished loading. */
const announce = () => act(async () => { w.__oaAppNonce = 'nonce'; w.__oaAppReady?.(); await vi.advanceTimersByTimeAsync(0); });
const refresher = () => mocks.setRefresher.mock.lastCall![0] as () => Promise<string | null>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  sent = [];
  answer = (message) => (message.method === 'auth.session' ? { result: SAM } : { result: null });
  w.OpenAgentsApp = {
    postMessage: (raw) => {
      const message = JSON.parse(raw) as Message;
      sent.push(message);
      const reply = answer(message);
      if (reply) w.__oaAppReply!(message.id, reply.result ?? null, reply.error ?? null);
    },
  };
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  delete w.OpenAgentsApp; delete w.__oaAppNonce;
  vi.useRealTimers(); vi.unstubAllGlobals();
});

it('signs in from the app and says it is inside it', async () => {
  w.__oaAppNonce = 'nonce';
  await mount();
  expect(auth).toMatchObject({ insideApp: true, loading: false, idToken: 'app-token', user: { email: 'sam@example.com', displayName: 'Sam' } });
  expect(sent).toHaveLength(1);
});

it('keeps loading when the page is slow, and signs in when the app announces itself after the 5 s window', async () => {
  await mount();
  await tick(5000);
  expect(auth.loading).toBe(true);
  expect(auth.user).toBeNull();
  await tick(20_000);
  expect(auth.loading).toBe(true);
  await announce();
  expect(auth).toMatchObject({ loading: false, idToken: 'app-token', user: { email: 'sam@example.com' } });
  expect(sent).toHaveLength(1);
});

it('shows signed out after a minute without the app, and still signs in when it announces itself later', async () => {
  await mount();
  await tick(59_000);
  expect(auth.loading).toBe(true);
  await tick(1000);
  expect(auth).toMatchObject({ loading: false, user: null, idToken: null });
  await tick(120_000);
  await announce();
  expect(auth).toMatchObject({ loading: false, idToken: 'app-token', user: { email: 'sam@example.com' } });
});

it('asks once when the app announces itself inside the 5 s window', async () => {
  await mount();
  await tick(2000);
  await announce();
  expect(auth.idToken).toBe('app-token');
  expect(sent).toHaveLength(1);
});

it('stops loading when the app never replies', async () => {
  w.__oaAppNonce = 'nonce';
  answer = () => undefined;
  await mount();
  await tick(14_000);
  expect(auth.loading).toBe(true);
  await tick(1000);
  expect(auth).toMatchObject({ loading: false, user: null, idToken: null });
});

it.each([
  ['the app answers with an error', (): Answer => () => ({ error: 'boom' })],
  ['the app never replies', (): Answer => () => undefined],
])('keeps the signed-in account when a 401 refresh fails because %s', async (_name, failing) => {
  w.__oaAppNonce = 'nonce';
  await mount();
  expect(auth.idToken).toBe('app-token');
  answer = failing();
  let fresh: string | null = 'unset';
  await act(async () => {
    const refreshing = refresher()();
    await vi.advanceTimersByTimeAsync(15_000);
    fresh = await refreshing;
  });
  expect(fresh).toBeNull();
  expect(auth).toMatchObject({ loading: false, idToken: 'app-token', user: { email: 'sam@example.com' } });
});

it('takes the new bearer from a refresh, and signs out only when the app says nobody is signed in', async () => {
  w.__oaAppNonce = 'nonce';
  await mount();
  answer = () => ({ result: { ...SAM, token: 'newer-token' } });
  let fresh: string | null = null;
  await act(async () => { fresh = await refresher()(); });
  expect(fresh).toBe('newer-token');
  expect(auth.idToken).toBe('newer-token');
  answer = () => ({ result: null });
  await act(async () => { fresh = await refresher()(); });
  expect(fresh).toBeNull();
  expect(auth).toMatchObject({ user: null, idToken: null });
});

it('sign-in inside the app asks the app again, and keeps the account when that fails', async () => {
  w.__oaAppNonce = 'nonce';
  answer = () => ({ result: null });
  await mount();
  expect(auth.user).toBeNull();
  answer = () => ({ result: SAM });
  await act(async () => auth.signIn());
  expect(auth.idToken).toBe('app-token');
  answer = () => ({ error: 'boom' });
  await act(async () => auth.signIn());
  expect(auth.idToken).toBe('app-token');
});

it('sign-out inside the app leaves the session alone and asks the app to close the page', async () => {
  w.__oaAppNonce = 'nonce';
  await mount();
  await act(async () => auth.signOut());
  expect(sent.map((message) => message.method)).toEqual(['auth.session', 'app.close']);
  // Nothing was cleared, so there is nothing for the next request to put back.
  expect(auth).toMatchObject({ idToken: 'app-token', user: { email: 'sam@example.com' } });
  expect(mocks.signOutUser).not.toHaveBeenCalled();
  expect(mocks.clearRefresher).not.toHaveBeenCalled();
  let fresh: string | null = null;
  await act(async () => { fresh = await refresher()(); });
  expect(fresh).toBe('app-token');
  expect(auth).toMatchObject({ idToken: 'app-token', user: { email: 'sam@example.com' } });
});

it('sign-out inside the app returns even when the app does not answer the close', async () => {
  w.__oaAppNonce = 'nonce';
  await mount();
  answer = () => undefined;
  let done = false;
  await act(async () => {
    const leaving = auth.signOut().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(15_000);
    await leaving;
  });
  expect(done).toBe(true);
  expect(auth.idToken).toBe('app-token');
});
