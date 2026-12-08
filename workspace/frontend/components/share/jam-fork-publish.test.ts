// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  setAllowFork: vi.fn(), setResponseMode: vi.fn(), publishJam: vi.fn(), fetchForks: vi.fn(async () => [] as unknown[]), revokeFork: vi.fn(),
}));
const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ formatDate: () => 'D' }) }));
vi.mock('@/lib/jam-fork', () => ({ ...api, forkJam: vi.fn(), reportJam: vi.fn(), ownerPathOf: vi.fn() }));
vi.mock('@/components/ui/responsive-dialog', () => {
  const pass = (tag: string) => ({ children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) =>
    React.createElement(tag, Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith('data-'))), children);
  return {
    Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? React.createElement('div', { 'data-open': '' }, children) : null),
    DialogContent: pass('div'), DialogHeader: pass('div'), DialogBody: pass('div'), DialogFooter: pass('div'), DialogTitle: pass('h2'), DialogDescription: pass('p'),
  };
});

import { GuestThreadError } from '@/lib/guest-thread-api';
import { AnswerModeRow, ForkSettingRow, PublishButton } from './jam-fork-publish';

const creds = { slug: 'jam-1', token: 'tok' };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  Object.values(api).forEach((fn) => fn.mockReset());
  api.fetchForks.mockResolvedValue([]);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = async (node: React.ReactElement) => { await act(async () => { root.render(node); }); await act(async () => { await Promise.resolve(); }); };
const click = async (selector: string) => { await act(async () => { (host.querySelector(selector) as HTMLElement).click(); }); await act(async () => { await Promise.resolve(); }); };

describe('sharing settings rows of a jam', () => {
  it('lets the owner allow forking, and lists the forks under the switch', async () => {
    api.fetchForks.mockResolvedValue([{ id: 'c1', owner: 'Maya', at: '2026-12-07T10:00:00Z', revoked: false }]);
    api.setAllowFork.mockResolvedValue({ cloudReady: true, allowFork: true, forks: 1 });
    const onChange = vi.fn();
    await render(React.createElement(ForkSettingRow, { creds, state: { cloudReady: true, allowFork: false, forks: 1 }, onChange }));
    expect(host.querySelector('[data-guest-link-section="fork"]')).not.toBeNull();
    expect(host.querySelector('[data-jam-fork-entry="c1"]')!.textContent).toContain('Maya');
    await click('[data-jam-fork-allow]');
    expect(api.setAllowFork).toHaveBeenCalledWith(creds, true);
    expect(onChange).toHaveBeenCalledWith({ cloudReady: true, allowFork: true, forks: 1 });
  });

  it('says why forking is not possible while the agent runs on a computer', async () => {
    await render(React.createElement(ForkSettingRow, { creds, state: { cloudReady: false }, onChange: vi.fn() }));
    expect(host.textContent).toContain('jamFork.allowNeedsCloud');
    expect((host.querySelector('[data-jam-fork-allow]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('switches between answering every question and only an @mention', async () => {
    api.setResponseMode.mockResolvedValue('passive');
    const onChange = vi.fn();
    await render(React.createElement(AnswerModeRow, { creds, mode: 'proactive', agentName: 'threeone', onChange }));
    expect(host.querySelector('[data-jam-answer-mode]')!.getAttribute('data-jam-answer-mode')).toBe('proactive');
    expect(host.textContent).toContain('jamFork.answersEveryOn');
    await click('[data-jam-answer-switch]');
    expect(api.setResponseMode).toHaveBeenCalledWith(creds, 'passive');
    expect(onChange).toHaveBeenCalledWith('passive');
  });
});

describe('publishing a jam that holds a secret', () => {
  const finding = (over: Record<string, unknown> = {}) => ({ id: 'f1', where: 'message:m1', label: 'Maya: the login is…', kind: 'secret', type: 'Password',
    masked: 'hun…ord', blocking: true, overridable: true, ignored: false, ...over });
  const refusal = (findings: unknown[], google: unknown[] = []) => new GuestThreadError('server', 'The safety check found a secret', 409, { safety: {
    checkers: [{ id: 'guardrail', status: 'found', findings }, { id: 'google', status: google.length ? 'found' : 'not_configured', findings: google }], blocked: true, unread: [] } });

  it('shows what was found; "not a secret" lets the owner publish anyway', async () => {
    api.publishJam.mockRejectedValueOnce(refusal([finding()])).mockResolvedValueOnce({ published: true, cloudReady: true });
    const onChange = vi.fn();
    await render(React.createElement(PublishButton, { creds, state: { cloudReady: true, published: false }, onChange }));
    await click('[data-jam-publish]');
    await click('[data-jam-publish-confirm]');
    expect(host.textContent).toContain('jamSafety.publishTitle');
    expect(host.querySelector('[data-jam-safety-finding="f1"]')!.textContent).toContain('hun…ord');
    expect((host.querySelector('[data-jam-publish-confirm]') as HTMLButtonElement).disabled).toBe(true);
    await click('[data-jam-safety-ignore]');
    await click('[data-jam-publish-confirm]');
    expect(api.publishJam).toHaveBeenLastCalledWith(creds, true, { ignore: ['f1'] });
    expect(onChange).toHaveBeenCalledWith({ published: true, cloudReady: true });
  });

  it('a credential Google found has to be removed first', async () => {
    api.publishJam.mockRejectedValueOnce(refusal([], [finding({ id: 'g1', overridable: false })]));
    await render(React.createElement(PublishButton, { creds, state: { cloudReady: true, published: false }, onChange: vi.fn() }));
    await click('[data-jam-publish]');
    await click('[data-jam-publish-confirm]');
    expect(host.querySelector('[data-jam-publish-blocked]')).not.toBeNull();
    expect(host.querySelector('[data-jam-safety-ignore]')).toBeNull();
    expect((host.querySelector('[data-jam-publish-confirm]') as HTMLButtonElement).disabled).toBe(true);
  });
});
