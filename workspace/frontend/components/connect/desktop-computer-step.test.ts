// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DesktopComputerStep } from './desktop-computer-step';

vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('@/lib/api', () => ({ workspaceApi: { getMe: vi.fn(() => Promise.resolve({ effectiveRole: 'owner' })), listNodes: vi.fn(() => Promise.resolve([])) } }));

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const desktop = {
  getComputerStatus: vi.fn(() => Promise.resolve({ hostname: 'my-pc', deviceType: 'laptop', nodeId: null, warning: false })),
  connectComputer: vi.fn(), openComputer: vi.fn(), signIn: vi.fn(), signOut: vi.fn(),
} as never;
const button = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

it('offers this computer, another device and a cloud agent', async () => {
  const onOtherDevice = vi.fn(), onCloudAgent = vi.fn();
  await act(async () => root.render(React.createElement(DesktopComputerStep, {
    host: desktop, workspaceId: 'w1', workspaceName: 'Team', onConnected: vi.fn(), onOtherDevice, onCloudAgent,
  })));
  expect(button('onboarding.connectComputerToWorkspace')).toBeDefined();
  await act(async () => button('onboarding.connectOtherDevice')!.click());
  await act(async () => button('onboarding.useCloudAgent')!.click());
  expect(onOtherDevice).toHaveBeenCalledOnce();
  expect(onCloudAgent).toHaveBeenCalledOnce();
});

it('leaves the cloud option out when no handler is given', async () => {
  await act(async () => root.render(React.createElement(DesktopComputerStep, {
    host: desktop, workspaceId: 'w1', workspaceName: 'Team', onConnected: vi.fn(), onOtherDevice: vi.fn(),
  })));
  expect(button('onboarding.useCloudAgent')).toBeUndefined();
});
