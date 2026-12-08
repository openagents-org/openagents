// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ formatDate: () => 'D' }) }));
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

describe('the saved knowledge summary', () => {
  const setText = (el: HTMLTextAreaElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };

  it('is opened, edited and saved by the owner', async () => {
    const saveKnowledge = vi.fn(async (knowledge: string) => ({ knowledge, mode: 'local' as const, status: 'off' as const }));
    await show({
      load: async () => local({ saved: true }), move: vi.fn(),
      loadKnowledge: async () => ({ knowledge: 'Likes short titles.', mode: 'local', status: 'off' }), saveKnowledge,
    });
    await click('[data-owner-agent-knowledge-open]');
    const text = document.querySelector('[data-owner-knowledge-text]') as HTMLTextAreaElement;
    expect(text.value).toBe('Likes short titles.');
    // Nothing to save until it changes.
    expect((document.querySelector('[data-owner-knowledge-save]') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { setText(text, 'Likes long titles.'); });
    await act(async () => { (document.querySelector('[data-owner-knowledge-save]') as HTMLElement).click(); });
    await act(async () => {});
    expect(saveKnowledge).toHaveBeenCalledWith('Likes long titles.');
    expect(document.querySelector('[data-owner-knowledge-text]')).toBeNull();
  });

  it('is not offered when nothing was ever saved for the agent', async () => {
    await show({ load: async () => local({ saved: false }), move: vi.fn(), loadKnowledge: vi.fn(), saveKnowledge: vi.fn() });
    expect(host.querySelector('[data-owner-agent-knowledge-open]')).toBeNull();
  });
});

describe('handing a cloud copy back with a pairing code', () => {
  it('opens Connect agent first and moves nothing, so the copy keeps answering', async () => {
    const move = vi.fn(async () => local());
    const onConnect = vi.fn();
    await act(async () => { root.render(React.createElement(OwnerAgentPlace, { client: { load: async () => cloud, move }, agentName: 'site-helper', onConnect })); });
    await act(async () => {});
    await click('[data-owner-agent-move="local"]');
    expect(host.querySelector('[data-owner-agent-no-gap]')).not.toBeNull();
    await click('[data-owner-agent-connect-first]');
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(move).not.toHaveBeenCalled();
    expect(host.querySelector('[data-owner-agent-place]')?.getAttribute('data-owner-agent-place')).toBe('cloud');
  });

  it('can still switch the copy off at once', async () => {
    const move = vi.fn(async () => local());
    const onConnect = vi.fn();
    await act(async () => { root.render(React.createElement(OwnerAgentPlace, { client: { load: async () => cloud, move }, agentName: 'site-helper', onConnect })); });
    await act(async () => {});
    await click('[data-owner-agent-move="local"]');
    await click('[data-owner-agent-confirm-move]');
    expect(move).toHaveBeenCalledWith('local');
    expect(onConnect).toHaveBeenCalledTimes(1);   // moved back: it has to be connected from the computer
  });
});
