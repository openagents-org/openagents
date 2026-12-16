// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider, useWorkspace } from './workspace-context';
import { ApiError, FetchFailedError } from './api';
import { clearWorkspaceSnapshots } from './workspace-snapshot';

const api = vi.hoisted(() => Object.fromEntries([
  'configure', 'getWorkspace', 'discover', 'listFiles', 'listTrash',
  'listBrowserTabs', 'listBrowserContexts', 'listTodos', 'listTasks',
  'listWorkflows', 'listRoutines', 'listKnowledge', 'listNotifications',
  'listConversations', 'latestPerChannel', 'listApprovals',
].map((name) => [name, vi.fn()])));

vi.mock('./api', async (importOriginal) => ({
  ...await importOriginal<typeof import('./api')>(), workspaceApi: api,
}));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('./openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ user: null }) }));
vi.mock('@/hooks/use-me', () => ({ useMe: () => null }));
vi.mock('./identity', () => ({
  getStoredIdentity: () => ({ id: '', name: '' }),
  generateUserId: () => '', storeIdentity: vi.fn(),
}));
vi.mock('@/hooks/use-upload-queue', () => ({
  useUploadQueue: () => ({ uploads: [], enqueueUploads: vi.fn(), retryUpload: vi.fn(), cancelUpload: vi.fn() }),
}));

const FIREBASE = 'https://securetoken.google.com/project';

/** An unsigned JWT with these claims, shaped like a Firebase ID token. */
function fakeJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.signature`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

let root: Root;
let container: HTMLDivElement;
let state: ReturnType<typeof useWorkspace> | undefined;

function View() {
  state = useWorkspace();
  return React.createElement('div', null, state.loading ? 'Loading' : state.error || state.workspace?.name);
}

async function render(workspaceId = 'one', bearerToken?: string) {
  await act(async () => {
    root.render(React.createElement(WorkspaceProvider, {
      workspaceId, token: 'test-token', bearerToken, children: React.createElement(View),
    }));
  });
}

function essentials(name = 'Workspace one') {
  api.getWorkspace.mockResolvedValue({ name });
  api.discover.mockResolvedValue({
    agents: [{ address: 'openagents:helper', role: 'member', status: 'online' }],
    channels: [{ address: 'channel/general', title: 'General', participants: ['helper'], last_event_at: 1 }],
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Node's native localStorage can shadow jsdom's storage in newer runtimes.
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  state = undefined;
  clearWorkspaceSnapshots();
  for (const method of Object.values(api)) {
    method.mockReset().mockImplementation(() => new Promise(() => {}));
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('workspace initial loading', () => {
  it('shows the workspace, agents and threads while optional requests and previews are still pending', async () => {
    essentials();
    const tabs = deferred<{ tabs: unknown[] }>();
    api.listBrowserTabs.mockReturnValue(tabs.promise);
    await render();

    expect(container.textContent).toBe('Workspace one');
    expect(state?.loading).toBe(false);
    expect(state?.agents[0].agentName).toBe('helper');
    expect(state?.sessions[0].sessionId).toBe('general');
    expect(api.latestPerChannel).toHaveBeenCalledOnce();
    expect(state?.browserTabs).toEqual([]);

    await act(async () => tabs.resolve({ tabs: [{ id: 'tab-one', title: 'Browser' }] }));
    expect(state?.browserTabs[0].id).toBe('tab-one');
    expect(state?.loading).toBe(false);
  });

  it('keeps optional failures out of the workspace error state', async () => {
    essentials();
    api.listBrowserTabs.mockRejectedValue(new Error('Browser unavailable'));
    api.latestPerChannel.mockRejectedValue(new Error('Previews unavailable'));
    await render();
    expect(container.textContent).toBe('Workspace one');
    expect(state?.error).toBeNull();
  });

  it('waits for essential discovery and shows an essential failure, then recovers on a new workspace', async () => {
    essentials();
    const discovery = deferred<unknown>();
    api.discover.mockReturnValue(discovery.promise);
    await render();
    expect(container.textContent).toBe('Loading');
    expect(api.listBrowserTabs).not.toHaveBeenCalled();
    await act(async () => discovery.reject(new Error('Access denied')));
    expect(container.textContent).toBe('Access denied');
    essentials('Workspace two');
    await render('two');
    expect(container.textContent).toBe('Workspace two');
    expect(state?.error).toBeNull();
  });

  it('reports a failed initial load and retries the full workspace and roster', async () => {
    essentials();
    api.discover.mockRejectedValueOnce(new FetchFailedError(new TypeError('Failed to fetch')));
    await render();
    expect(state?.workspaceLoadError).toEqual({ message: 'Failed to fetch', status: null, reason: 'network' });
    expect(state?.agents).toEqual([]);
    await act(async () => state?.retryWorkspace());
    expect(state?.workspaceLoadError).toBeNull();
    expect(state?.workspace?.name).toBe('Workspace one');
    expect(state?.agents[0].agentName).toBe('helper');
    expect(state?.sessions[0].sessionId).toBe('general');
    expect(api.getWorkspace).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 404, 503])('preserves HTTP %s and recovers after changing identity on the same link', async (status) => {
    essentials();
    api.discover.mockRejectedValueOnce(new ApiError(status, '{"message":"Denied"}'));
    await render('one', 'old-identity');
    expect(state?.workspaceLoadError?.status).toBe(status);
    expect(api.latestPerChannel).not.toHaveBeenCalled();

    await render('one', 'new-identity');
    expect(api.configure).toHaveBeenLastCalledWith('one', 'test-token', 'new-identity');
    expect(state?.workspaceLoadError).toBeNull();
    expect(state?.workspace?.name).toBe('Workspace one');
    expect(api.discover).toHaveBeenCalledTimes(2);
  });

  it('keeps the open workspace when the same person gets a new sign-in token', async () => {
    essentials();
    const first = fakeJwt({ iss: FIREBASE, sub: 'uid-1', iat: 1 });
    await render('one', first);
    expect(container.textContent).toBe('Workspace one');

    // Had the token change reloaded the workspace, this failure would take
    // the page over, as it did during a production deploy.
    api.getWorkspace.mockRejectedValue(new FetchFailedError(new TypeError('Failed to fetch')));
    api.discover.mockRejectedValue(new FetchFailedError(new TypeError('Failed to fetch')));
    const next = fakeJwt({ iss: FIREBASE, sub: 'uid-1', iat: 3600 });
    await render('one', next);

    expect(api.configure).toHaveBeenLastCalledWith('one', 'test-token', next);
    expect(api.getWorkspace).toHaveBeenCalledOnce();
    expect(state?.loading).toBe(false);
    expect(state?.workspaceLoadError).toBeNull();
    expect(container.textContent).toBe('Workspace one');
  });

  it('loads the workspace again for another person', async () => {
    essentials();
    await render('one', fakeJwt({ iss: FIREBASE, sub: 'uid-1' }));
    essentials('Workspace seen by two');
    await render('one', fakeJwt({ iss: FIREBASE, sub: 'uid-2' }));
    expect(api.getWorkspace).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('Workspace seen by two');
  });

  it('paints a workspace it already opened at once and refreshes it underneath', async () => {
    essentials();
    await render();
    await act(async () => root.unmount());
    root = createRoot(container);

    const workspace = deferred<{ name: string }>();
    api.getWorkspace.mockReturnValue(workspace.promise);
    await render();
    expect(state?.loading).toBe(false);
    expect(container.textContent).toBe('Workspace one');
    expect(state?.agents[0].agentName).toBe('helper');

    await act(async () => workspace.resolve({ name: 'Workspace renamed' }));
    expect(container.textContent).toBe('Workspace renamed');
  });

  it('keeps the painted workspace when its background refresh fails in passing', async () => {
    essentials();
    await render();
    await act(async () => root.unmount());
    root = createRoot(container);

    api.discover.mockRejectedValueOnce(new ApiError(503, '{"message":"Busy"}'));
    await render();
    expect(container.textContent).toBe('Workspace one');
    expect(state?.workspaceLoadError).toBeNull();
  });

  it('clears old optional data and ignores late responses after switching workspaces', async () => {
    essentials();
    const oldTabs = deferred<{ tabs: unknown[] }>();
    const oldPreviews = deferred<unknown>();
    api.listBrowserTabs.mockReturnValueOnce(oldTabs.promise);
    api.latestPerChannel.mockReturnValueOnce(oldPreviews.promise);
    api.listTodos.mockResolvedValueOnce({ todos: [{ id: 'old-todo' }] });
    await render();
    expect(state?.todos).toHaveLength(1);

    essentials('Workspace two');
    await render('two');
    expect(state?.todos).toEqual([]);
    await act(async () => {
      oldTabs.resolve({ tabs: [{ id: 'old-tab' }] });
      oldPreviews.resolve({ channels: { general: { source: 'openagents:old', payload: { content: 'Old preview' } } } });
    });
    expect(container.textContent).toBe('Workspace two');
    expect(state?.browserTabs).toEqual([]);
    expect(state?.lastMessageBySession).toEqual({});
    expect(localStorage.getItem('previews:one')).toBeNull();
  });
});
