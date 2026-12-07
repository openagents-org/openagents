// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HostedAgentsSection } from './hosted-agents-section';

const api = vi.hoisted(() => ({
  getHostedProviders: vi.fn(), listHostedAgents: vi.fn(), launchHostedAgent: vi.fn(), removeHostedAgent: vi.fn(),
  listMyAcentaAgents: vi.fn(), connectAcentaAgent: vi.fn(), getMyAcentaUsage: vi.fn(),
}));
const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ workspaceApi: api }));
vi.mock('@/components/ui/dialogs-provider', () => ({ useConfirm: () => confirm }));
vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string) => key,
  useI18n: () => ({ locale: 'en-US' }),
  useFormatters: () => ({ formatDate: () => 'Dec 3' }),
}));
const layout = vi.hoisted(() => ({ openView: vi.fn(), setSelectedAgentName: vi.fn(), setThreadFilter: vi.fn(), openMobileDetail: vi.fn() }));
const setCurrentSessionId = vi.hoisted(() => vi.fn());
vi.mock('@/components/layout/layout-context', () => ({ useLayout: () => layout }));
vi.mock('@/lib/workspace-context', () => ({
  useWorkspace: () => ({ currentUser: { id: 'owner@example.com', isAuthenticated: true }, setCurrentSessionId }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const onChanged = vi.fn();
let root: Root;
let container: HTMLDivElement;

async function render() {
  await act(async () => { root.render(React.createElement(HostedAgentsSection, { onChanged })); });
}

function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label)!;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.getHostedProviders.mockResolvedValue([{ name: 'acenta', label: 'Acenta', available: true, harness: 'opencode', url: 'https://acenta.ai' }]);
  api.listHostedAgents.mockResolvedValue([]);
  api.listMyAcentaAgents.mockReset().mockResolvedValue({ hasAccount: false, agents: [], agentLimit: 3 });
  api.connectAcentaAgent.mockReset().mockResolvedValue({});
  api.getMyAcentaUsage.mockReset().mockRejectedValue(new Error('unavailable'));
  api.launchHostedAgent.mockReset().mockResolvedValue({ setupUrl: null });
  api.removeHostedAgent.mockReset().mockResolvedValue(undefined);
  confirm.mockReset();
  onChanged.mockReset();
  setCurrentSessionId.mockReset();
  Object.values(layout).forEach((fn) => fn.mockReset());
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('accepts a Chinese name without spaces and refreshes the workspace roster', async () => {
  await render();
  expect(container.querySelector('input')).toBeNull();
  await act(async () => button('connect.acentaGetStarted').click());
  const input = document.querySelector<HTMLInputElement>('input')!;
  expect(button('connect.acentaContinue').disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '研究 助手');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('connect.acentaContinue').click());
  expect(api.launchHostedAgent).not.toHaveBeenCalled();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '研究助手_01');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('connect.acentaContinue').click());
  expect(api.launchHostedAgent).toHaveBeenCalledWith('研究助手_01');
  expect(onChanged).toHaveBeenCalled();
});

it('explains when the provider is not configured', async () => {
  api.getHostedProviders.mockResolvedValue([{ name: 'acenta', label: 'Acenta', available: false, harness: 'opencode', url: '' }]);
  await render();
  expect(container.textContent).toContain('connect.acentaUnavailable');
  expect(container.querySelector('input')).toBeNull();
});

it('shows presence and removes only after confirmation', async () => {
  api.listHostedAgents.mockResolvedValue([
    { agentName: 'acenta-1a2b3c4d', displayName: 'Research helper', provider: 'acenta', status: 'active', presence: 'online', ownerEmail: 'a@b.c', createdAt: null },
  ]);
  await render();
  expect(container.textContent).toContain('connect.acentaOnline');
  confirm.mockResolvedValueOnce(false);
  await act(async () => button('connect.remove').click());
  expect(api.removeHostedAgent).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(true);
  await act(async () => button('connect.remove').click());
  expect(api.removeHostedAgent).toHaveBeenCalledWith('acenta-1a2b3c4d');
});

it('sends the user to Acenta when setup (sign-in and payment) is needed', async () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign });
  api.launchHostedAgent.mockResolvedValue({ setupUrl: 'https://acenta.ai/launch/box-1' });
  await render();
  expect(container.querySelector('input')).toBeNull();
  await act(async () => button('connect.acentaGetStarted').click());
  const input = document.querySelector<HTMLInputElement>('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Helper');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('connect.acentaContinue').click());
  expect(assign).toHaveBeenCalledWith('https://acenta.ai/launch/box-1');
  expect(onChanged).not.toHaveBeenCalled();
});

it('offers to finish setup for a launch waiting on Acenta', async () => {
  api.listHostedAgents.mockResolvedValue([
    { agentName: 'acenta-1a2b3c4d', displayName: 'Helper', provider: 'acenta', status: 'setup', setupUrl: 'https://acenta.ai/launch/box-1', presence: 'offline', ownerEmail: 'a@b.c', createdAt: null },
  ]);
  await render();
  const link = container.querySelector<HTMLAnchorElement>('a')!;
  expect(link.href).toBe('https://acenta.ai/launch/box-1');
  expect(link.textContent).toContain('connect.acentaFinishSetup');
});


const myAgent = { id: 'box-9', name: 'my-helper', agentName: 'acenta-9f9f9f9f', state: 'ready', tier: 'standard',
  url: 'https://acenta.ai/agents/box-9', launchUrl: null, inThisWorkspace: false, workspaces: 1, workspaceLimit: 3 };

it('tells someone without an Acenta account that setup creates one', async () => {
  await render();
  expect(container.textContent).toContain('connect.acentaNoAccount');
  expect(button('connect.acentaGetStarted')).toBeTruthy();
});

it('lists the user’s Acenta agents and adds one to this workspace', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [myAgent], agentLimit: 3 });
  await render();
  expect(container.textContent).toContain('connect.acentaYourAgents');
  expect(container.textContent).toContain('my-helper');
  expect(button('connect.acentaNewAgent')).toBeTruthy();
  await act(async () => button('connect.acentaAddHere').click());
  expect(api.connectAcentaAgent).toHaveBeenCalledWith('box-9');
  expect(onChanged).toHaveBeenCalled();
});

it('shows an agent already here with its presence and disconnects instead of deleting it', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [{ ...myAgent, inThisWorkspace: true, workspaces: 2 }], agentLimit: 3 });
  api.listHostedAgents.mockResolvedValue([{ agentName: 'acenta-9f9f9f9f', displayName: 'my-helper', provider: 'acenta', status: 'linked', linked: true,
    setupUrl: null, presence: 'online', ownerEmail: 'a@b.c', createdAt: null }]);
  confirm.mockResolvedValueOnce(true);
  await render();
  expect(container.textContent).toContain('connect.acentaInThisWorkspace');
  expect(container.textContent).toContain('connect.acentaOnline');
  expect(button('connect.acentaAddHere')).toBeUndefined();
  await act(async () => button('connect.remove').click());
  expect(confirm.mock.calls[0][0].description).toBe('connect.acentaDisconnectConfirm');
  expect(api.removeHostedAgent).toHaveBeenCalledWith('acenta-9f9f9f9f');
});

it('disables adding an agent that is already in as many workspaces as it can join', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [{ ...myAgent, workspaces: 3 }], agentLimit: 3 });
  await render();
  expect(button('connect.acentaAddHere').disabled).toBe(true);
});


it('treats removing a launched agent that works elsewhere as a disconnect', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [{ ...myAgent, inThisWorkspace: true, workspaces: 2 }], agentLimit: 3 });
  api.listHostedAgents.mockResolvedValue([{ agentName: 'acenta-9f9f9f9f', displayName: 'my-helper', provider: 'acenta', status: 'active', linked: false,
    setupUrl: null, presence: 'online', ownerEmail: 'a@b.c', createdAt: null }]);
  confirm.mockResolvedValueOnce(true);
  await render();
  await act(async () => button('connect.remove').click());
  expect(confirm.mock.calls[0][0].description).toBe('connect.acentaDisconnectConfirm');
  expect(confirm.mock.calls[0][0].destructive).toBe(false);
});

const agent = (id: string, name: string) => ({
  id, name, agentName: `acenta-${id}`, state: 'ready', tier: 'standard', url: `https://acenta.test/agents/${id}`,
  launchUrl: null, inThisWorkspace: false, workspaces: 1, workspaceLimit: 3,
});
const usage = (over: Record<string, unknown> = {}) => ({
  hasAccount: true, billingEnabled: true, balanceEnabled: true, balanceCents: 1234, spentThisMonthCents: 150,
  autoTopup: false, manageUrl: 'https://acenta.test/dashboard',
  agents: [
    { id: 'a1', mode: 'usage', tier: 'standard', status: 'active', spentThisMonthCents: 150, renewalAt: null },
    { id: 'a2', mode: 'pass', tier: 'standard', status: 'active', spentThisMonthCents: 0, renewalAt: '2026-12-03T00:00:00Z' },
  ],
  ...over,
});

it('shows the Acenta balance, this month\'s spend and each agent\'s plan, with a top-up link', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [agent('a1', 'helper'), agent('a2', 'writer')], agentLimit: 3 });
  api.getMyAcentaUsage.mockResolvedValue(usage());
  await render();
  const text = container.textContent!;
  expect(text).toContain('connect.acentaBalance $12.34');
  expect(text).toContain('connect.acentaSpentThisMonth $1.50');
  expect(text).toContain('helper');
  expect(text).toContain('connect.acentaPlanUsage');
  expect(text).toContain('connect.acentaPlanPassUntil');
  const link = [...container.querySelectorAll('a')].find((a) => a.textContent?.includes('connect.acentaTopUp'))!;
  expect(link.getAttribute('href')).toBe('https://acenta.test/dashboard');
  expect(text).not.toContain('connect.acentaLowBalance');
});

it('warns about a low balance when a pay-by-usage agent depends on it', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [agent('a1', 'helper')], agentLimit: 3 });
  api.getMyAcentaUsage.mockResolvedValue(usage({ balanceCents: 120 }));
  await render();
  expect(container.textContent).toContain('connect.acentaLowBalance');
  api.getMyAcentaUsage.mockResolvedValue(usage({ balanceCents: 120, autoTopup: true }));
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(container.textContent).not.toContain('connect.acentaLowBalance');
});

it('leaves the page as it was when Acenta has no usage to show', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [agent('a1', 'helper')], agentLimit: 3 });
  await render();  // usage request fails
  expect(container.textContent).not.toContain('connect.acentaBalance');
  expect(container.textContent).not.toContain('connect.acentaPlan');
  api.getMyAcentaUsage.mockResolvedValue(usage({ billingEnabled: false }));
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(container.textContent).not.toContain('connect.acentaBalance');
});

it('shows no plan for an agent that was never paid for', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agents: [agent('a1', 'helper')], agentLimit: 3 });
  api.getMyAcentaUsage.mockResolvedValue(usage({
    agents: [{ id: 'a1', mode: 'subscription', tier: 'standard', status: 'awaiting_payment', spentThisMonthCents: 0, renewalAt: null }],
  }));
  await render();
  expect(container.textContent).toContain('connect.acentaBalance');
  expect(container.textContent).not.toContain('connect.acentaPlan');
});


it('shows the running Acenta offer only to people who still qualify', async () => {
  const usage = { hasAccount: false, billingEnabled: true, balanceEnabled: true, balanceCents: 0, spentThisMonthCents: 0,
    autoTopup: false, agents: [], manageUrl: null };
  const offer = { name: 'Black Friday', percentOff: 40, months: 6, tiers: ['standard', 'smart'],
    endsAt: new Date(Date.now() + 86400000).toISOString(), eligible: true, url: 'https://acenta.ai/pricing',
    monthlyPrices: { standard: { price_cents: 2500, offer_cents: 1500 }, smart: { price_cents: 4500, offer_cents: 2700 } } };
  api.getMyAcentaUsage.mockResolvedValue({ ...usage, offer });
  await render();
  expect(container.textContent).toContain('connect.acentaOfferBlackFriday');
  await act(async () => button('connect.acentaOfferPrices').click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('input')).not.toBeNull();
  expect(dialog.textContent).toContain('Standard');
  expect(dialog.textContent).toContain('Smart');
  expect(button('connect.acentaContinue').disabled).toBe(true);
  expect(dialog.querySelector('a[href="https://acenta.ai/pricing"]')).toBeNull();
  expect(api.launchHostedAgent).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  root = createRoot(container);
  api.getMyAcentaUsage.mockResolvedValue({ ...usage, offer: { ...offer, eligible: false } });
  await render();
  expect(container.textContent).not.toContain('connect.acentaOfferBlackFriday');
  await act(async () => root.unmount());
  root = createRoot(container);
  api.getMyAcentaUsage.mockResolvedValue({ ...usage, offer: { ...offer, endsAt: new Date(Date.now() - 1000).toISOString() } });
  await render();
  expect(container.textContent).not.toContain('connect.acentaOfferBlackFriday');
});


it('opens the DM with an agent right after adding it, where its welcome arrives', async () => {
  api.listMyAcentaAgents.mockResolvedValue({ hasAccount: true, agentLimit: 3, agents: [
    { id: 'a1', name: 'Helper', agentName: 'acenta-a1', state: 'ready', tier: 'standard', url: '', here: false, workspaces: 0 },
  ] });
  api.connectAcentaAgent.mockResolvedValue({ agentName: 'acenta-a1', presence: 'online' });
  await render();
  const add = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => /add/i.test(b.textContent || '') || /add/i.test(b.getAttribute('aria-label') || ''));
  await act(async () => { add!.click(); });
  expect(api.connectAcentaAgent).toHaveBeenCalledWith('a1');
  expect(setCurrentSessionId).toHaveBeenCalledWith('dm:human:owner@example.com,openagents:acenta-a1');
  expect(layout.openView).toHaveBeenCalledWith('threads');
});

it('names the Cyber Monday offer, and any other offer by its own name', async () => {
  const usage = { hasAccount: false, billingEnabled: true, balanceEnabled: true, balanceCents: 0, spentThisMonthCents: 0,
    autoTopup: false, agents: [], manageUrl: null };
  const offer = { name: 'Cyber Monday', percentOff: 40, months: 6, tiers: ['standard', 'smart'],
    endsAt: new Date(Date.now() + 86400000).toISOString(), eligible: true, url: 'https://acenta.ai/pricing' };
  api.getMyAcentaUsage.mockResolvedValue({ ...usage, offer });
  await render();
  expect(container.textContent).toContain('connect.acentaOfferCyberMonday');
  expect(container.textContent).not.toContain('connect.acentaOfferBlackFriday');
  await act(async () => root.unmount());
  root = createRoot(container);
  api.getMyAcentaUsage.mockResolvedValue({ ...usage, offer: { ...offer, name: 'Christmas Special' } });
  await render();
  expect(container.textContent).toContain('connect.acentaOfferChristmas');
  await act(async () => root.unmount());
  root = createRoot(container);
  api.getMyAcentaUsage.mockResolvedValue({ ...usage, offer: { ...offer, name: 'Holiday Sale' } });
  await render();
  expect(container.textContent).toContain('connect.acentaOfferNamed');
});
