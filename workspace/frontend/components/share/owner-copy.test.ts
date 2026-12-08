// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
const formatters = { formatFileSize: (n: number) => `${n} B`, formatDateTime: () => 'DT' };
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => formatters }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));

import { GuestThreadError } from '@/lib/guest-thread-api';
import type { GuestLink, GuestLinksClient } from '@/lib/guest-links';
import type { JamCopy } from '@/lib/jam-api';
import { OwnerCopyCard, type OwnerCopyClient } from './owner-copy';
import { OwnerPanel } from './owner-panel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const copy = (over: Partial<JamCopy> = {}): JamCopy => ({
  id: 'c1', status: 'ready', error: null, provider: 'acenta', agentName: 'pr-reviewer', packVersion: 2,
  pack: { instructions_chars: 900, knowledge_chars: 70, excerpts: 2, skills: ['house-style'], files: [{ name: 'index.html', bytes: 178 }], bytes: 1548 },
  progress: null, selected: { files: ['index.html'], skills: ['house-style'], knowledge: true }, hasSavedFiles: false, ...over,
});
const client = (over: Partial<OwnerCopyClient> = {}): OwnerCopyClient => ({
  load: vi.fn(async () => copy()), retry: vi.fn(async () => copy({ status: 'checking' })), power: vi.fn(async (on: boolean) => copy({ status: on ? 'ready' : 'off' })), ...over,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await Promise.resolve(); }); };
async function show(c: OwnerCopyClient | null, pollMs?: number) {
  await act(async () => { root.render(React.createElement(OwnerCopyCard, { client: c, pollMs })); });
  await settle();
}
const block = () => host.querySelector('[data-owner-copy]');

describe('the owner’s cloud copy block', () => {
  it('shows nothing for a jam whose agent runs on the owner’s computer', async () => {
    await show(null);
    expect(block()).toBeNull();
    await show(client({ load: vi.fn(async () => null) }));
    expect(block()).toBeNull();
  });

  it('shows a ready copy with what is in its pack', async () => {
    await show(client({ load: vi.fn(async () => copy({ hasSavedFiles: true })) }));
    expect(block()?.getAttribute('data-owner-copy')).toBe('ready');
    expect(host.querySelector('[data-owner-copy-status]')?.textContent).toBe('jamCopy.ownerStatusReady');
    const pack = host.querySelector('[data-owner-copy-pack]')!.textContent || '';
    expect(pack).toContain('jamCopy.ownerPackVersion:{"version":2}');
    expect(pack).toContain('jamCopy.ownerPackSize:{"size":"1548 B"}');
    // One line says what the copy knows; version, size and each file sit behind it.
    const knows = host.querySelector('[data-owner-copy-knows]')!.textContent || '';
    expect(knows).toContain('jamCopy.ownerKnows:');
    for (const part of ['ownerPackMessages', 'ownerKnowsKnowledge', 'ownerPackFiles', 'ownerPackSkills']) expect(knows).toContain(part);
    expect((host.querySelector('[data-owner-copy-pack]') as HTMLDetailsElement).open).toBe(false);
    expect(host.querySelector('[data-owner-copy-files]')?.textContent).toBe('index.html178 B');
    expect(host.querySelector('[data-owner-copy-skills]')?.textContent).toBe('house-style');
    expect(pack).toContain('jamCopy.ownerPackVisible');
    expect(host.querySelector('[data-owner-copy-saved]')).not.toBeNull();
    expect((host.querySelector('[data-owner-copy-power]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('[data-owner-copy-retry]')).toBeNull();
  });

  it('says a pack went without a knowledge summary, and names what was never handed over', async () => {
    await show(client({ load: vi.fn(async () => copy({ pack: { instructions_chars: 1, knowledge_chars: 0, excerpts: 1, skills: [], files: [], bytes: 10, missing: { missingFiles: ['notes.md'], missingSkills: ['lint'] } } })) }));
    const pack = host.querySelector('[data-owner-copy-pack]')!.textContent || '';
    expect(pack).toContain('jamCopy.ownerPackNoKnowledge');
    expect(pack).toContain('ownerPackMessages');
    expect(host.querySelector('[data-owner-copy-knows]')!.textContent).not.toContain('ownerKnowsKnowledge');
    expect(host.querySelector('[data-owner-copy-files]')).toBeNull();
    expect(host.querySelector('[data-owner-copy-left-out]')?.textContent).toBe('jamCopy.ownerPackNotIncluded:{"names":"notes.md, lint"}');
  });

  it('while waiting for the pack, lists what is missing and keeps checking until the copy is ready', async () => {
    vi.useFakeTimers();
    const waiting = copy({ status: 'waiting_for_pack', pack: null, packVersion: null,
      progress: { missingFiles: ['index.html'], missingSkills: ['house-style'], knowledge: false, wantsKnowledge: true } });
    const load = vi.fn().mockResolvedValueOnce(waiting).mockResolvedValueOnce(copy({ status: 'checking' })).mockResolvedValue(copy());
    await show(client({ load }), 1000);
    expect(block()?.getAttribute('data-owner-copy')).toBe('waiting_for_pack');
    expect(host.querySelector('[data-owner-copy-waiting]')?.textContent).toContain('jamCopy.ownerWaitingBody');
    expect([...host.querySelectorAll('[data-owner-copy-missing] li')].map((li) => li.textContent)).toEqual([
      'jamCopy.ownerMissingFile:{"name":"index.html"}', 'jamCopy.ownerMissingSkill:{"name":"house-style"}', 'jamCopy.ownerMissingKnowledge']);
    // No switch yet: there is nothing to turn off.
    expect(host.querySelector('[data-owner-copy-power]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(block()?.getAttribute('data-owner-copy')).toBe('checking');
    expect(host.textContent).toContain('jamCopy.ownerCheckingBody');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(block()?.getAttribute('data-owner-copy')).toBe('ready');
    // Ready: the polling stops.
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('does not ask for a knowledge summary the owner left out', async () => {
    await show(client({ load: vi.fn(async () => copy({ status: 'waiting_for_pack', pack: null, progress: { missingFiles: [], missingSkills: [], knowledge: false, wantsKnowledge: false } })) }));
    expect(host.querySelector('[data-owner-copy-missing]')).toBeNull();
    expect(host.querySelector('[data-owner-copy-start]')?.textContent).toContain('jamCopy.ownerStartNow');
  });

  it('lets the owner start the copy with what has arrived when the agent never finished handing over', async () => {
    const waiting = copy({ status: 'waiting_for_pack', pack: null, packVersion: null,
      progress: { missingFiles: ['index.html'], missingSkills: [], knowledge: true, wantsKnowledge: true } });
    const c = client({ load: vi.fn(async () => waiting), retry: vi.fn(async () => copy({ status: 'checking' })) });
    await show(c);
    const start = host.querySelector('[data-owner-copy-start]') as HTMLButtonElement;
    expect(start.textContent).toContain('jamCopy.ownerStartWithout');
    await act(async () => { start.click(); });
    await settle();
    expect(c.retry).toHaveBeenCalledTimes(1);
    expect(block()?.getAttribute('data-owner-copy')).toBe('checking');
  });

  it('shows why setting up failed and retries', async () => {
    const c = client({ load: vi.fn(async () => copy({ status: 'failed', error: 'The copy didn’t answer its readiness check.' })) });
    await show(c);
    expect(host.querySelector('[data-owner-copy-failed] [role="alert"]')?.textContent).toBe('The copy didn’t answer its readiness check.');
    await act(async () => { (host.querySelector('[data-owner-copy-retry]') as HTMLButtonElement).click(); });
    await settle();
    expect(c.retry).toHaveBeenCalledTimes(1);
    expect(block()?.getAttribute('data-owner-copy')).toBe('checking');
  });

  it('shows the server’s reason when a retry is refused, and a plain line when it just fails', async () => {
    const refused = client({ load: vi.fn(async () => copy({ status: 'failed', error: null })),
      retry: vi.fn(async () => { throw new GuestThreadError('invalid', 'The pack is over 50 MB. Choose fewer or smaller files.', 400); }) });
    await show(refused);
    expect(host.textContent).toContain('jamCopy.ownerFailedFallback');
    await act(async () => { (host.querySelector('[data-owner-copy-retry]') as HTMLButtonElement).click(); });
    await settle();
    expect(host.querySelector('[data-owner-copy-error]')?.textContent).toBe('The pack is over 50 MB. Choose fewer or smaller files.');
    expect(block()?.getAttribute('data-owner-copy')).toBe('failed');
    await act(async () => root.unmount());
    root = createRoot(host);
    const broken = client({ load: vi.fn(async () => copy({ status: 'failed' })), retry: vi.fn(async () => { throw new GuestThreadError('network', 'Network error'); }) });
    await show(broken);
    await act(async () => { (host.querySelector('[data-owner-copy-retry]') as HTMLButtonElement).click(); });
    await settle();
    expect(host.querySelector('[data-owner-copy-error]')?.textContent).toBe('jamCopy.ownerActionFailed');
  });

  it('switches the copy off and back on', async () => {
    const c = client();
    await show(c);
    await act(async () => { (host.querySelector('[data-owner-copy-power]') as HTMLButtonElement).click(); });
    await settle();
    expect(c.power).toHaveBeenLastCalledWith(false);
    expect(block()?.getAttribute('data-owner-copy')).toBe('off');
    expect(host.textContent).toContain('jamCopy.ownerPowerOffHint');
    await act(async () => { (host.querySelector('[data-owner-copy-power]') as HTMLButtonElement).click(); });
    await settle();
    expect(c.power).toHaveBeenLastCalledWith(true);
    expect(block()?.getAttribute('data-owner-copy')).toBe('ready');
  });

  it('offers to try again when the copy can’t be loaded', async () => {
    const load = vi.fn().mockRejectedValueOnce(new GuestThreadError('server', 'boom', 500)).mockResolvedValue(copy());
    await show(client({ load }));
    expect(block()?.getAttribute('data-owner-copy')).toBe('load-failed');
    await act(async () => { (host.querySelector('[data-owner-copy] button') as HTMLButtonElement).click(); });
    await settle();
    expect(block()?.getAttribute('data-owner-copy')).toBe('ready');
  });
});

describe('the owner’s sharing settings', () => {
  const link = { id: 'l1', channel: 'share-abc', url: 'https://app.test/jam/tok', canPost: true, expiresAt: null, revokedAt: null, createdAt: '2026-11-20T00:00:00Z', approvalMode: 'owner', access: 'invited', invitedEmails: ['a@b.co'] } as unknown as GuestLink;

  it('shows the server’s reason when a change is refused (a live agent without approval needs an invite-only jam)', async () => {
    const reason = 'Requests that run without your approval need an invite-only jam, because this agent runs on your computer.';
    let panel: { setAccess?: (value: string) => void } = {};
    // The select is a Radix control; drive the change the way the row does.
    vi.doMock('@/components/ui/select', () => ({
      Select: ({ children, onValueChange }: { children: React.ReactNode; onValueChange: (v: string) => void }) => { panel = { ...panel, setAccess: panel.setAccess ?? onValueChange }; return React.createElement('div', null, children); },
      SelectTrigger: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
      SelectValue: ({ children }: { children: React.ReactNode }) => React.createElement('span', null, children),
      SelectContent: () => null, SelectItem: () => null,
    }));
    vi.resetModules();
    // After the reset the panel sees a fresh copy of the error class: throw that one.
    const { GuestThreadError: Refusal } = await import('@/lib/guest-thread-api');
    const linksClient = { updateAccess: vi.fn(async () => { throw new Refusal('invalid', reason, 400); }), updateExpiry: vi.fn() } as unknown as GuestLinksClient;
    const { OwnerPanel: Panel } = await import('./owner-panel');
    await act(async () => { root.render(React.createElement(Panel, { link, guestCount: 1, onOpenSettings: () => {}, onPreview: () => {}, client: linksClient, setLinks: () => {} })); });
    await act(async () => { panel.setAccess?.('link'); });
    await settle();
    expect(linksClient.updateAccess).toHaveBeenCalledWith('l1', 'link');
    expect(host.querySelector('[data-owner-policy-error]')?.textContent).toBe(reason);
    vi.doUnmock('@/components/ui/select');
  });

  it('renders the cloud copy block above the sharing settings', async () => {
    await act(async () => { root.render(React.createElement(OwnerPanel, { link, guestCount: 1, onOpenSettings: () => {}, onPreview: () => {},
      copyCard: React.createElement('div', { 'data-test-copy': '' }, 'copy') })); });
    const panelEl = host.querySelector('[data-owner-panel]')!;
    expect(panelEl.firstElementChild?.hasAttribute('data-test-copy')).toBe(true);
  });
});
