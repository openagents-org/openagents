// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));

import { GuestThreadError } from '@/lib/guest-thread-api';
import type { JamAgentPlace } from '@/lib/jam-api';
import { OwnerAgentPlace, type AgentPlaceClient } from './owner-agent-place';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const local = (over: Partial<JamAgentPlace> = {}): JamAgentPlace => ({ mode: 'local', available: true, hasKnowledge: true, ...over });
const cloud: JamAgentPlace = { mode: 'cloud', available: true, hasKnowledge: true };

async function show(client: AgentPlaceClient, onMoved = vi.fn()) {
  await act(async () => { root.render(React.createElement(OwnerAgentPlace, { client, agentName: 'site-helper', onMoved })); });
  await act(async () => {});
  return onMoved;
}
const click = async (selector: string) => { await act(async () => { (host.querySelector(selector) as HTMLElement).click(); }); await act(async () => {}); };

describe('where the jam\'s agent runs', () => {
  it('moves a local agent to the cloud after saying what changes', async () => {
    const move = vi.fn(async () => cloud);
    const onMoved = await show({ load: async () => local(), move });
    expect(host.querySelector('[data-owner-agent-place]')?.getAttribute('data-owner-agent-place')).toBe('local');
    expect(host.textContent).toContain('jamPlace.runsOnComputer:{"agent":"site-helper"}');
    await click('[data-owner-agent-move="cloud"]');
    // Nothing has moved yet: the owner reads who pays and what the copy starts from first.
    expect(move).not.toHaveBeenCalled();
    const confirm = host.querySelector('[data-owner-agent-confirm="cloud"]')!;
    expect(confirm.textContent).toContain('jamPlace.toCloud2');
    expect(confirm.querySelector('[data-owner-agent-knowledge]')?.getAttribute('data-owner-agent-knowledge')).toBe('saved');
    await click('[data-owner-agent-confirm-move]');
    expect(move).toHaveBeenCalledWith('cloud');
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-owner-agent-place]')?.getAttribute('data-owner-agent-place')).toBe('cloud');
  });

  it('says so when no knowledge summary was saved', async () => {
    await show({ load: async () => local({ hasKnowledge: false }), move: vi.fn() });
    await click('[data-owner-agent-move="cloud"]');
    expect(host.querySelector('[data-owner-agent-knowledge]')?.getAttribute('data-owner-agent-knowledge')).toBe('none');
    expect(host.textContent).toContain('jamPlace.toCloudNoKnowledge');
  });

  it('takes a cloud copy back to the owner\'s computer, and can be cancelled', async () => {
    const move = vi.fn(async () => local());
    await show({ load: async () => cloud, move });
    await click('[data-owner-agent-move="local"]');
    expect(host.querySelector('[data-owner-agent-confirm="local"]')?.textContent).toContain('jamPlace.toComputer2');
    const cancel = [...host.querySelectorAll('button')].find((b) => b.textContent === 'common.cancel')!;
    await act(async () => { cancel.click(); });
    expect(host.querySelector('[data-owner-agent-confirm]')).toBeNull();
    await click('[data-owner-agent-move="local"]');
    await click('[data-owner-agent-confirm-move]');
    expect(move).toHaveBeenCalledWith('local');
    expect(host.querySelector('[data-owner-agent-place]')?.getAttribute('data-owner-agent-place')).toBe('local');
  });

  it('offers nothing where cloud copies are unavailable, and shows the server\'s reason when a move is refused', async () => {
    await show({ load: async () => local({ available: false }), move: vi.fn() });
    expect(host.querySelector('[data-owner-agent-place]')).toBeNull();
    act(() => root.unmount()); root = createRoot(host);
    const refused = Object.assign(Object.create(GuestThreadError.prototype), { message: 'Cloud copies aren’t available on this server.', status: 503 });
    await show({ load: async () => local(), move: vi.fn(async () => { throw refused; }) });
    await click('[data-owner-agent-move="cloud"]');
    await click('[data-owner-agent-confirm-move]');
    expect(host.querySelector('[data-owner-agent-place-error]')?.textContent).toBe('Cloud copies aren’t available on this server.');
    expect(host.querySelector('[data-owner-agent-place]')?.getAttribute('data-owner-agent-place')).toBe('local');
  });
});
