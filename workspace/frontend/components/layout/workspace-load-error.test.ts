// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkspaceLoadError } from './workspace-load-error';
import { translate } from '@/lib/i18n/translate';
import en from '@/lib/i18n/messages/en-US';

const signIn = vi.hoisted(() => vi.fn());
const checkServiceConnection = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workspace-load-failure', () => ({ checkServiceConnection }));
const host = vi.hoisted(() => ({ isOpenAgentsDomain: true }));
vi.mock('@/lib/openagents-auth-context', () => ({
  useOpenAgentsAuth: () => ({ user: { email: 'viewer@example.com' }, signIn, isOpenAgentsDomain: host.isOpenAgentsDomain }),
}));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string, params?: Record<string, string>) =>
  translate(en, en, 'en-US', key as never, params) }));

let root: Root;
let container: HTMLDivElement;
const retry = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  signIn.mockReset(); retry.mockReset(); host.isOpenAgentsDomain = true;
  checkServiceConnection.mockReset().mockReturnValue(new Promise(() => {}));
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});
async function render(status: number | null, props: Partial<React.ComponentProps<typeof WorkspaceLoadError>> = {}) {
  await act(async () => root.render(React.createElement(WorkspaceLoadError, { status, onRetry: retry, ...props })));
}

it.each([401, 403])('explains HTTP %s and offers account selection without dropping the identity', async (status) => {
  await render(status);
  expect(container.textContent).toContain('Sign-in or workspace access required');
  expect(container.textContent).toContain('viewer@example.com');
  expect(container.textContent).not.toContain('network error');
  await act(async () => container.querySelector('button')!.click());
  expect(signIn).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  expect(container.querySelector('a')?.getAttribute('href')).toBe('/');
});
it('keeps a failed account switch recoverable', async () => {
  signIn.mockRejectedValue(new Error('Popup cancelled'));
  await render(401);
  await act(async () => container.querySelector('button')!.click());
  expect(container.textContent).toContain('Could not start Google sign-in');
  expect(container.querySelector('button')!.disabled).toBe(false);
});
it.each([[null, 'Checking why'], [503, 'service could not complete'], [404, 'No workspace exists']])(
  'distinguishes %s from access errors', async (status, text) => {
    await render(status as number | null);
    expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain('Choose another account');
    if (status !== 404) {
      await act(async () => container.querySelector('button')!.click());
      expect(retry).toHaveBeenCalledOnce();
    }
  },
);
it('offers a different token only on self-hosted instances', async () => {
  await render(404);
  expect(container.querySelector('a[href="/?switch=1"]')).toBeNull();
  host.isOpenAgentsDomain = false;
  await render(404);
  expect(container.querySelector('a[href="/?switch=1"]')?.textContent).toBe('Use a different token');
});
it('looks at the connection only when no response came back', async () => {
  await render(503);
  await render(null, { reason: 'timeout' });
  await render(null, { reason: 'unexpected', message: 'boom' });
  expect(checkServiceConnection).not.toHaveBeenCalled();
});
it.each([
  [{ kind: 'offline' }, 'Your device is offline'],
  [{ kind: 'reachable' }, 'reachable now, but loading this workspace failed'],
  [{ kind: 'unavailable', status: 502 }, 'temporarily unavailable (HTTP 502)'],
  [{ kind: 'blocked' }, 'If you use a VPN or proxy'],
  [{ kind: 'unreachable' }, "Couldn't connect to workspace-endpoint.openagents.org"],
])('explains what the connection check found (%o)', async (check, text) => {
  checkServiceConnection.mockResolvedValue(check);
  await render(null, { reason: 'network' });
  expect(container.textContent).toContain(text);
  expect(container.textContent).not.toContain('Checking why');
});
it('points a self-hosted instance at its CORS settings when the answer is unreadable', async () => {
  vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://ws-api.example.test');
  checkServiceConnection.mockResolvedValue({ kind: 'blocked' });
  await render(null, { reason: 'network' });
  expect(container.textContent).toContain(`CORS_ORIGINS includes ${window.location.origin}`);
});
it('says the service was slow on a timeout', async () => {
  await render(null, { reason: 'timeout' });
  expect(container.textContent).toContain('took too long to respond');
  expect(container.textContent).not.toContain('network');
});
it('shows the error when the page itself failed', async () => {
  await render(null, { reason: 'unexpected', message: "Cannot read properties of undefined (reading 'map')" });
  expect(container.textContent).toContain('send us the error below');
  expect(container.textContent).toContain("reading 'map'");
});
