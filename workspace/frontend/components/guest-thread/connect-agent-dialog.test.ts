// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));

import { GuestThreadError } from '@/lib/guest-thread-api';
import { POLL_MS, SLOW_AFTER_MS, pairingSentence, pairingStage, type AgentCode, type AgentCodeStatus } from '@/lib/jam-pairing';
import { ConnectAgentDialog } from './connect-agent-dialog';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { vi.useFakeTimers(); host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const CODE: AgentCode = { code: 'K7M2Q-9XWPA', url: 'https://api.test/v1/jam/connect/K7M2Q-9XWPA', expiresInSeconds: 900 };
const idle: AgentCodeStatus = { redeemed: false, expired: false, agent: null, online: false };
const q = (selector: string) => document.body.querySelector(selector);
const stage = () => q('[data-connect-agent-stage]')?.getAttribute('data-connect-agent-stage');

async function show(props: Partial<Parameters<typeof ConnectAgentDialog>[0]>) {
  await act(async () => {
    root.render(React.createElement(ConnectAgentDialog, { open: true, onOpenChange: () => {}, viewer: 'guest', mint: async () => CODE, loadStatus: async () => idle, ...props }));
  });
  await act(async () => {});
}
const tick = async (ms = POLL_MS) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe('the sentence an agent is given', () => {
  it('carries the address to read and the code, for a guest and for the owner', () => {
    expect(pairingSentence(CODE, 'guest')).toContain('read https://api.test/v1/jam/connect/K7M2Q-9XWPA and follow the steps. Pairing code: K7M2Q-9XWPA');
    expect(pairingSentence(CODE, 'owner', 'site-helper')).toMatch(/^Connect my agent site-helper to my OpenAgents Jam/);
  });
  it('reads as waiting, slow, starting, connected or expired', () => {
    expect(pairingStage(null, 0)).toBe('waiting');
    expect(pairingStage(idle, SLOW_AFTER_MS)).toBe('slow');
    expect(pairingStage({ ...idle, expired: true }, 0)).toBe('expired');
    expect(pairingStage({ redeemed: true, expired: false, agent: 'a', online: false }, SLOW_AFTER_MS)).toBe('starting');
    expect(pairingStage({ redeemed: true, expired: false, agent: 'a', online: true }, 0)).toBe('connected');
  });
});

describe('Bring my agent', () => {
  it('explains, shows one sentence with the code and no form, then says who connected', async () => {
    let status = idle;
    const onConnected = vi.fn();
    await show({ loadStatus: async () => status, onConnected });
    expect(q('[data-connect-agent-dialog]')?.getAttribute('data-connect-agent-dialog')).toBe('guest');
    expect(document.body.textContent).toContain('jamConnect.guest1');
    expect(document.body.querySelectorAll('input, select, [role="combobox"]').length).toBe(0);
    expect(q('[data-connect-agent-sentence]')?.textContent).toBe(pairingSentence(CODE, 'guest'));
    expect(q('[data-connect-agent-code]')?.textContent).toBe('K7M2Q-9XWPA');
    expect(stage()).toBe('waiting');

    status = { redeemed: true, expired: false, agent: 'maya-bot', online: false };
    await tick();
    expect(stage()).toBe('starting');
    expect(onConnected).toHaveBeenCalledWith('maya-bot');
    status = { ...status, online: true };
    await tick();
    expect(stage()).toBe('connected');
    expect(q('[data-connect-agent-status]')?.textContent).toContain('jamConnect.connected:{"agent":"maya-bot"}');
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(q('[data-connect-agent-no-agent]')).toBeNull();
  });

  it('says what usually went wrong after two minutes, and gets a new code', async () => {
    const mint = vi.fn(async () => CODE);
    await show({ mint });
    await tick(SLOW_AFTER_MS + POLL_MS);
    expect(stage()).toBe('slow');
    expect(q('[data-connect-agent-help]')).not.toBeNull();
    await act(async () => { (q('[data-connect-agent-new-code]') as HTMLElement).click(); });
    await act(async () => {});
    expect(mint).toHaveBeenCalledTimes(2);
    expect(stage()).toBe('waiting');
  });

  it('asks a guest without a name for one, and offers setting up by hand', async () => {
    const onNeedName = vi.fn();
    await show({ mint: async () => { throw new GuestThreadError('unauthorized' as never, 'Pick a name first', 401); }, onNeedName });
    expect(onNeedName).toHaveBeenCalledTimes(1);
    const onManual = vi.fn();
    await show({ onManual });
    await act(async () => { (q('[data-connect-agent-manual]') as HTMLElement).click(); });
    expect(onManual).toHaveBeenCalledTimes(1);
  });

  it('shows the server\'s reason when no code can be made', async () => {
    await show({ viewer: 'owner', agentName: 'site-helper', mint: async () => { throw new GuestThreadError('http' as never, 'site-helper runs as a cloud copy.', 409); } });
    expect(stage()).toBe('error');
    expect(q('[data-connect-agent-error]')?.textContent).toContain('site-helper runs as a cloud copy.');
    expect(document.body.textContent).toContain('jamConnect.owner2');
  });
});
