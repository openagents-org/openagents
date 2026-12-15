// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';

const api = vi.hoisted(() => ({
  getPairingCodeStatus: vi.fn(),
  createPairingCode: vi.fn(),
  listNodes: vi.fn(),
  getAgentCatalog: vi.fn(),
  getCloudProviders: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ workspaceApi: api }));
const workspace = vi.hoisted(() => ({ agents: [] as Array<{ agentName: string; status: string; joinedAt: string | null }> }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({ agents: workspace.agents, requestFirstThread: vi.fn(), refreshWorkspace: vi.fn() }) }));
vi.mock('@/components/layout/layout-context', () => ({ useLayout: () => ({ openView: vi.fn(), openMobileDetail: vi.fn(), openConnectSetup: vi.fn() }) }));
vi.mock('@/components/connect/workspace-agent-setup', () => ({
  WorkspaceAgentSetup: ({ initialType }: { initialType?: string }) => React.createElement('div', null, `form:${initialType ?? 'gallery'}`),
}));
vi.mock('@/components/connect/hosted-agents-section', () => ({ HostedAgentsSection: () => null }));
vi.mock('@/components/agents/agent-setup', () => ({ MarketLogo: () => null }));
vi.stubGlobal('React', React);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const { YumiSetupCards } = await import('./yumi-setup-cards');

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => { await cleanup?.(); cleanup = null; vi.useRealTimers(); workspace.agents = []; });

async function render(cards: Parameters<typeof YumiSetupCards>[0]['cards']) {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(I18nProvider, { initialLocale: 'en-US', hasStoredLocale: true,
    children: React.createElement(YumiSetupCards, { cards }) })));
  cleanup = async () => { await act(async () => root.unmount()); host.remove(); };
  return host;
}

const future = () => new Date(Date.now() + 20 * 60_000).toISOString();

it('shows the code while waiting, then the connected device and its agent picker', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api.getPairingCodeStatus.mockResolvedValue({ redeemed: false, nodeId: null, expired: false });
  api.listNodes.mockResolvedValue([{ nodeId: 'node-1', name: 'laptop', hostname: 'laptop', status: 'online', agents: [], runtimes: [] }]);
  api.getAgentCatalog.mockResolvedValue([{ name: 'claude', label: 'Claude Code', featured: true, builtin: false, order: 1 }]);
  api.getCloudProviders.mockResolvedValue([]);
  const host = await render([{ type: 'pair_device', method: 'terminal', code: 'ABCD-1234', expires_at: future() }]);
  expect(host.textContent).toContain('ABCD-1234');
  expect(host.textContent).toContain('openagents.org/install');

  api.getPairingCodeStatus.mockResolvedValue({ redeemed: true, nodeId: 'node-1', expired: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
  expect(host.textContent).toContain('laptop is connected.');
  expect(host.textContent).toContain('Choose an agent to add on laptop');
  const pick = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Claude')!;
  await act(async () => pick.click());
  expect(host.textContent).toContain('form:claude');
});

it('keeps an expired code to one line with a way to get a new one', async () => {
  api.getPairingCodeStatus.mockResolvedValue({ redeemed: false, nodeId: null, expired: true });
  const host = await render([{ type: 'pair_device', method: 'desktop', code: 'ABCD-1234', expires_at: new Date(Date.now() - 1000).toISOString() }]);
  expect(host.textContent).toContain('This pairing code expired.');
  expect(host.textContent).not.toContain('ABCD-1234');
  api.createPairingCode.mockResolvedValue({ code: 'WXYZ-9876', expiresAt: future(), expiresInSeconds: 1800 });
  const renew = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Get a new code'))!;
  await act(async () => renew.click());
  expect(host.textContent).toContain('WXYZ-9876');
});

it('from your agent: waits for the agent this join added, not one the device already ran', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const redeemedAt = '2026-12-03T08:34:00.000Z';
  api.getPairingCodeStatus.mockResolvedValue({ redeemed: true, redeemedAt, nodeId: 'node-1', expired: false });
  api.listNodes.mockResolvedValue([{ nodeId: 'node-1', name: 'lixiang2', hostname: 'lixiang2', status: 'online',
    agents: [{ name: 'codex-1', type: 'codex', status: 'online' }], runtimes: [] }]);
  workspace.agents = [{ agentName: 'codex-1', status: 'online', joinedAt: '2026-12-02T10:00:00.000Z' }];
  const host = await render([{ type: 'pair_device', method: 'agent', code: 'ABCD-1234', expires_at: future() }]);
  expect(host.textContent).toContain('lixiang2 is connected.');
  expect(host.textContent).not.toContain('codex-1');

  api.listNodes.mockResolvedValue([{ nodeId: 'node-1', name: 'lixiang2', hostname: 'lixiang2', status: 'online',
    agents: [{ name: 'codex-1', type: 'codex', status: 'online' }, { name: 'opencode-lixiang2', type: 'opencode', status: 'online' }], runtimes: [] }]);
  workspace.agents = [...workspace.agents, { agentName: 'opencode-lixiang2', status: 'online', joinedAt: '2026-12-03T08:34:20.000Z' }];
  await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
  expect(host.textContent).toContain('opencode-lixiang2');
  expect(host.textContent).not.toContain('codex-1');
});

it('only reports a device that already has agents', async () => {
  api.getPairingCodeStatus.mockResolvedValue({ redeemed: true, nodeId: 'node-1', expired: false });
  api.listNodes.mockResolvedValue([{ nodeId: 'node-1', name: 'server', hostname: 'server', status: 'online', agents: [{ name: 'codex-1', type: 'codex', status: 'online' }], runtimes: [] }]);
  const host = await render([{ type: 'pair_device', method: 'terminal', code: 'ABCD-1234', expires_at: future() }]);
  expect(host.textContent).toContain('server is connected.');
  expect(host.textContent).toContain('Add an agent on this device');
  expect(host.textContent).not.toContain('Choose an agent');
});
