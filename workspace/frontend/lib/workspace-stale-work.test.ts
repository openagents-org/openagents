// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider, useWorkspace } from './workspace-context';
import { clearWorkspaceSnapshots } from './workspace-snapshot';

const api = vi.hoisted(() => Object.fromEntries([
  'configure', 'getWorkspace', 'discover', 'listFiles', 'listTrash',
  'listBrowserTabs', 'listBrowserContexts', 'listTodos', 'listTasks',
  'listWorkflows', 'listRoutines', 'listKnowledge', 'listNotifications',
  'listConversations', 'latestPerChannel', 'listApprovals', 'sendAgentControl', 'sendEvent', 'updateChannelAccess',
].map((name) => [name, vi.fn()])));

vi.mock('./api', async (importOriginal) => ({
  ...await importOriginal<typeof import('./api')>(), workspaceApi: api,
}));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));
const auth = vi.hoisted(() => ({ user: null as { email: string; displayName: string } | null }));
vi.mock('./openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ user: auth.user }) }));
vi.mock('@/hooks/use-me', () => ({ useMe: () => null }));
vi.mock('./identity', () => ({
  getStoredIdentity: () => ({ id: '', name: '' }),
  generateUserId: () => '', storeIdentity: vi.fn(),
}));
vi.mock('@/hooks/use-upload-queue', () => ({
  useUploadQueue: () => ({ uploads: [], enqueueUploads: vi.fn(), retryUpload: vi.fn(), cancelUpload: vi.fn() }),
}));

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

function discovery(presence: { presence_state?: string | null; busy_channels?: string[]; status?: string }) {
  api.getWorkspace.mockResolvedValue({ name: 'Workspace one' });
  api.discover.mockResolvedValue({
    agents: [{ address: 'openagents:helper', role: 'member', status: 'online', ...presence }],
    channels: [{ address: 'channel/general', title: 'General', participants: ['helper'], last_event_at: 1 }],
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  state = undefined;
  auth.user = null;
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

/** The thread's newest message is a progress update sent `ageMs` ago. */
async function lastUpdate(ageMs: number) {
  await act(async () => {
    state!.updateLastMessage('general', 'helper', 'Still processing...', true, true, Date.now() - ageMs);
    state!.setSessionActive('general', true);
  });
}

describe('a thread whose run died stops showing as working', () => {
  it('drops an old progress update when its agent reports no run in the thread', async () => {
    discovery({ presence_state: 'idle', busy_channels: [] });
    await render();
    await lastUpdate(10 * 60 * 1000);
    expect(state!.activeSessionIds.has('general')).toBe(false);
  });

  it('keeps it while the agent reports a run there', async () => {
    discovery({ presence_state: 'working', busy_channels: ['general'] });
    await render();
    await lastUpdate(10 * 60 * 1000);
    expect(state!.activeSessionIds.has('general')).toBe(true);
  });

  it('keeps a recent update, and one from an agent that reports no presence', async () => {
    discovery({ presence_state: 'idle', busy_channels: [] });
    await render();
    await lastUpdate(20 * 1000);
    expect(state!.activeSessionIds.has('general')).toBe(true);

    await act(async () => root.unmount());
    root = createRoot(container);
    discovery({});
    await render('two');
    await lastUpdate(10 * 60 * 1000);
    expect(state!.activeSessionIds.has('general')).toBe(true);
  });
});

describe('an icon just saved', () => {
  const icon = () => state!.sessions.find((s) => s.sessionId === 'general')!.icon;
  const save = (value: string | null) => act(async () => { await state!.setSessionIcon('general', value); });
  /** A refresh that stays out until it is answered with the icon it read. */
  async function refresh() {
    let answer: (value: unknown) => void = () => {};
    api.discover.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await act(async () => { void state!.refreshAgents(); });
    return (read: string) => act(async () => answer({
      agents: [], channels: [{ address: 'channel/general', title: 'General', participants: [], last_event_at: 1, icon: read }],
    }));
  }

  beforeEach(async () => {
    discovery({});
    api.updateChannelAccess.mockResolvedValue({});
    await render();
  });

  it('is not undone by a refresh from before it', async () => {
    await save('💡');
    expect(icon()).toBe('💡');
    const first = await refresh();
    await save('🎨');
    const second = await refresh();
    await first('💡');
    expect(icon()).toBe('🎨');
    // Someone else's later change still comes through.
    await second('🚀');
    expect(icon()).toBe('🚀');
  });

  it('can go back to the default, and stays as it was when saving fails', async () => {
    await save('💡');
    api.updateChannelAccess.mockRejectedValueOnce(new Error('Forbidden'));
    await act(async () => { await expect(state!.setSessionIcon('general', '🎨')).rejects.toThrow('Forbidden'); });
    expect(icon()).toBe('💡');
    await save(null);
    expect(api.updateChannelAccess).toHaveBeenLastCalledWith('general', { icon: null });
    expect(icon()).toBe('');
  });

  /** Leave and come back: painted from the copy in memory, with the first read of the server still out. */
  async function comeBack() {
    let answer: (value: unknown) => void = () => {};
    await act(async () => root.unmount());
    root = createRoot(container);
    api.discover.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    api.getWorkspace.mockResolvedValue({ name: 'Renamed in settings' });
    await render();
    expect(state!.loading).toBe(false);
    return (read: string) => act(async () => answer({
      agents: [], channels: [{ address: 'channel/general', title: 'General', participants: [], last_event_at: 1, icon: read }],
    }));
  }

  it('is not undone by the first read after coming back to the workspace', async () => {
    const opened = await comeBack();
    await save('🎨');
    const later = await refresh();
    await later('🎨');
    expect(icon()).toBe('🎨');
    await opened('💡');
    expect(icon()).toBe('🎨');
    // Only this read has the workspace itself, so its new name still shows.
    expect(state!.workspace?.name).toBe('Renamed in settings');
    const next = await refresh();
    await next('🚀');
    expect(icon()).toBe('🚀');
  });

  it('is shown from the first read after coming back when nothing was saved since', async () => {
    const opened = await comeBack();
    await opened('🚀');
    expect(icon()).toBe('🚀');
  });
});
