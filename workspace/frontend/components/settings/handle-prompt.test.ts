// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { messages } from '@/lib/i18n/messages/en-US';
import { translate } from '@/lib/i18n/translate';

const api = vi.hoisted(() => ({
  getAccountPublicProfile: vi.fn(),
  saveAccountPublicProfile: vi.fn(),
  dismissHandlePrompt: vi.fn(),
}));
vi.mock('@/lib/account-api', () => api);
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ idToken: 'token' }) }));
vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string, params?: Record<string, string>) => translate(messages, messages, 'en-US', key, params),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn() }) }));

import { HandlePrompt } from './handle-prompt';
import { markWorkspaceTourSeen } from '@/lib/workspace-tour';

let root: Root;
let host: HTMLDivElement;
const profile = (over: object = {}) => ({ handle: null, bio: '', isPublic: false, suggestedHandle: 'maya-chen', promptHandle: true, ...over });
const button = (text: string) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === text) as HTMLButtonElement | undefined;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  localStorage.clear();
  Object.values(api).forEach((fn) => fn.mockReset());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('accepts the suggested handle in one click, keeping the profile private', async () => {
  api.getAccountPublicProfile.mockResolvedValue(profile());
  api.saveAccountPublicProfile.mockResolvedValue(profile({ handle: 'maya-chen', promptHandle: false }));
  await act(async () => root.render(createElement(HandlePrompt)));
  await flush();
  expect(document.body.textContent).toContain('Choose your OpenAgents handle');
  await act(async () => button('Use @maya-chen')!.click());
  await flush();
  expect(api.saveAccountPublicProfile).toHaveBeenCalledWith('token', { handle: 'maya-chen', bio: '', isPublic: false });
  expect(document.body.textContent).not.toContain('Choose your OpenAgents handle');
});

it('records Not now for the account and closes', async () => {
  api.getAccountPublicProfile.mockResolvedValue(profile());
  api.dismissHandlePrompt.mockResolvedValue({ promptHandle: false });
  await act(async () => root.render(createElement(HandlePrompt)));
  await flush();
  await act(async () => button('Not now')!.click());
  await flush();
  expect(api.dismissHandlePrompt).toHaveBeenCalledWith('token');
  expect(api.saveAccountPublicProfile).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain('Choose your OpenAgents handle');
});

it('stays closed for accounts that have a handle or already said Not now', async () => {
  api.getAccountPublicProfile.mockResolvedValue(profile({ handle: 'maya-chen', promptHandle: false }));
  await act(async () => root.render(createElement(HandlePrompt)));
  await flush();
  expect(document.body.textContent).not.toContain('Choose your OpenAgents handle');
});

it('waits for setup and for the workspace tour before asking', async () => {
  api.getAccountPublicProfile.mockResolvedValue(profile());
  await act(async () => root.render(createElement(HandlePrompt, { suppressed: true })));
  await flush();
  await act(async () => root.render(createElement(HandlePrompt, { waitForTour: true })));
  await flush();
  expect(api.getAccountPublicProfile).not.toHaveBeenCalled();
  await act(async () => markWorkspaceTourSeen());
  await flush();
  expect(api.getAccountPublicProfile).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain('Choose your OpenAgents handle');
});
