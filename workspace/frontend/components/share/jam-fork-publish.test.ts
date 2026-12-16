// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  setAllowFork: vi.fn(), setResponseMode: vi.fn(), publishJam: vi.fn(), fetchForks: vi.fn(async () => [] as unknown[]), revokeFork: vi.fn(),
  forkJam: vi.fn(), keepAskFor: vi.fn(), setJamCover: vi.fn(), removeJamCover: vi.fn(), pictureForUpload: vi.fn(async () => 'data:image/jpeg;base64,AAAA'),
}));
const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ formatDate: () => 'D' }) }));
vi.mock('@/lib/jam-fork', () => ({ ...api, reportJam: vi.fn(), ownerPathOf: vi.fn(() => '#forked') }));
vi.mock('@/components/ui/responsive-dialog', () => {
  const pass = (tag: string) => ({ children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) =>
    React.createElement(tag, Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith('data-'))), children);
  return {
    Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? React.createElement('div', { 'data-open': '' }, children) : null),
    DialogContent: pass('div'), DialogHeader: pass('div'), DialogBody: pass('div'), DialogFooter: pass('div'), DialogTitle: pass('h2'), DialogDescription: pass('p'),
  };
});

import { GuestThreadError } from '@/lib/guest-thread-api';
import { AnswerModeRow, ForkSettingRow, PublishButton, VisitorAskBox } from './jam-fork-publish';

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
  api.pictureForUpload.mockResolvedValue('data:image/jpeg;base64,AAAA');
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

describe('a published jam for a visitor', () => {
  beforeEach(() => { window.sessionStorage.clear(); });
  const type = async (text: string) => {
    const box = host.querySelector('[data-jam-visitor-input]') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('signed in: sending makes their copy at once and keeps the message for it', async () => {
    api.forkJam.mockResolvedValue({ ownerUrl: 'https://app.test/own/fork-1', guestUrl: 'g', slug: 'fork-1' });
    await render(React.createElement(VisitorAskBox, { token: 'tok', idToken: 'id', onSignUp: vi.fn(), agent: 'helper' }));
    await type('Make the moons blue');
    await click('[data-jam-visitor-send]');
    expect(api.forkJam).toHaveBeenCalledWith('tok', 'id');
    expect(api.keepAskFor).toHaveBeenCalledWith('fork-1', 'Make the moons blue');
    expect(host.querySelector('[data-open]')).toBeNull();      // no dialog in the way
  });

  it('signed out: the dialog shows the message, and sign-up keeps it for the way back', async () => {
    const onSignUp = vi.fn();
    await render(React.createElement(VisitorAskBox, { token: 'tok', idToken: null, onSignUp, agent: 'helper' }));
    expect(host.querySelector('[data-jam-visitor-note]')!.textContent).toContain('jamFork.readOnly:');
    await type('Make the moons blue');
    await click('[data-jam-visitor-send]');
    expect(api.forkJam).not.toHaveBeenCalled();
    expect(host.querySelector('[data-jam-fork-ask]')!.textContent).toContain('Make the moons blue');
    await click('[data-jam-fork-confirm]');
    expect(onSignUp).toHaveBeenCalled();
    expect(window.sessionStorage.getItem('oa-jam-fork-intent:tok')).toBe('ask:Make the moons blue');
    window.sessionStorage.removeItem('oa-jam-fork-intent:tok');
  });

  it('signed out, where copies are made without an account: the message goes to one, with no dialog and no sign-up', async () => {
    api.forkJam.mockResolvedValue({ ownerUrl: 'https://app.test/own/fork-3', guestUrl: 'g', slug: 'fork-3' });
    const onSignUp = vi.fn();
    await render(React.createElement(VisitorAskBox, { token: 'tok', idToken: null, onSignUp, agent: 'helper', free: true }));
    expect(host.querySelector('[data-jam-visitor-note]')!.textContent).toContain('jamFork.readOnlyFree');
    await type('Make the moons blue');
    await click('[data-jam-visitor-send]');
    expect(api.forkJam).toHaveBeenCalledWith('tok', null);
    expect(api.keepAskFor).toHaveBeenCalledWith('fork-3', 'Make the moons blue');
    expect(host.querySelector('[data-open]')).toBeNull();
    expect(onSignUp).not.toHaveBeenCalled();
  });

  it('signed out and no more copies without an account: the dialog shows the message, and sign-up keeps it for the way back', async () => {
    api.forkJam.mockRejectedValue(new GuestThreadError('server', 'Too many copies', 429));
    const onSignUp = vi.fn();
    await render(React.createElement(VisitorAskBox, { token: 'tok', idToken: null, onSignUp, agent: 'helper', free: true }));
    await type('Make the moons blue');
    await click('[data-jam-visitor-send]');
    expect(api.forkJam).toHaveBeenCalledWith('tok', null);
    expect(host.querySelector('[data-jam-fork-ask]')!.textContent).toContain('Make the moons blue');
    await click('[data-jam-fork-confirm]');
    expect(onSignUp).toHaveBeenCalled();
    expect(window.sessionStorage.getItem('oa-jam-fork-intent:tok')).toBe('ask:Make the moons blue');
  });

  it('back from sign-up: the kept message is sent to a new copy without another click', async () => {
    window.sessionStorage.setItem('oa-jam-fork-intent:tok', 'ask:Make the moons blue');
    api.forkJam.mockResolvedValue({ ownerUrl: 'https://app.test/own/fork-2', guestUrl: 'g', slug: 'fork-2' });
    await render(React.createElement(VisitorAskBox, { token: 'tok', idToken: 'id', onSignUp: vi.fn(), agent: 'helper' }));
    await act(async () => { await Promise.resolve(); });
    expect(api.forkJam).toHaveBeenCalledWith('tok', 'id');
    expect(api.keepAskFor).toHaveBeenCalledWith('fork-2', 'Make the moons blue');
    expect(window.sessionStorage.getItem('oa-jam-fork-intent:tok')).toBeNull();
  });

  it('on a host without accounts the web app continues, with what was typed', async () => {
    const elsewhere = vi.fn();
    await render(React.createElement(VisitorAskBox, { token: 'tok', idToken: null, onSignUp: vi.fn(), agent: 'helper', elsewhere }));
    await type('Hello');
    await click('[data-jam-visitor-send]');
    expect(elsewhere).toHaveBeenCalledWith('Hello');
  });
});

describe('publishing and forks', () => {
  it('a forked jam can not be published, and says why', async () => {
    await render(React.createElement(PublishButton, { creds, state: { cloudReady: true, published: false, forkedFrom: { title: 'Moonhop', owner: 'Tom' } }, onChange: vi.fn() }));
    await click('[data-jam-publish]');
    expect(host.querySelector('[data-jam-publish-fork]')!.textContent).toContain('jamFork.cantPublishFork');
    expect(host.querySelector('[data-jam-publish-confirm]')).toBeNull();
  });

  it('the owner of a published jam can stop it being forked', async () => {
    api.setAllowFork.mockResolvedValue({ cloudReady: true, published: true, allowFork: false });
    const onChange = vi.fn();
    await render(React.createElement(ForkSettingRow, { creds, state: { cloudReady: true, published: true, allowFork: true }, onChange }));
    const toggle = host.querySelector('[data-jam-fork-allow]') as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await click('[data-jam-fork-allow]');
    expect(api.setAllowFork).toHaveBeenCalledWith(creds, false);
    expect(onChange).toHaveBeenCalledWith({ cloudReady: true, published: true, allowFork: false });
  });
});

describe('the cover image of a jam', () => {
  const pick = async () => {
    const input = host.querySelector('[data-jam-cover-input]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], 'cover.png', { type: 'image/png' })] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
  };

  it('can be added before publishing', async () => {
    api.setJamCover.mockResolvedValue({ cloudReady: true, published: false, cover: 'https://api.test/cover?v=1' });
    const onChange = vi.fn();
    await render(React.createElement(PublishButton, { creds, state: { cloudReady: true, published: false }, onChange }));
    await click('[data-jam-publish]');
    expect(host.querySelector('[data-jam-cover="none"] [data-jam-cover-add]')).not.toBeNull();
    await pick();
    expect(api.setJamCover).toHaveBeenCalledWith(creds, 'data:image/jpeg;base64,AAAA');
    expect(onChange).toHaveBeenCalledWith({ cloudReady: true, published: false, cover: 'https://api.test/cover?v=1' });
  });

  it('is shown on a published jam, where the owner changes or removes it', async () => {
    api.removeJamCover.mockResolvedValue({ cloudReady: true, published: true, cover: null });
    const onChange = vi.fn();
    await render(React.createElement(PublishButton, { creds, state: { cloudReady: true, published: true, publicUrl: 'https://jam.test/pat/one', publicName: 'one', cover: 'https://api.test/cover?v=1' }, onChange }));
    await click('[data-jam-publish]');
    expect((host.querySelector('[data-jam-cover="set"] [data-jam-cover-image]') as HTMLImageElement).src).toBe('https://api.test/cover?v=1');
    expect(host.querySelector('[data-jam-cover-change]')).not.toBeNull();
    await click('[data-jam-cover-remove]');
    expect(api.removeJamCover).toHaveBeenCalledWith(creds);
    expect(onChange).toHaveBeenCalledWith({ cloudReady: true, published: true, cover: null });
  });

  it('says so when the picture could not be saved, and is not offered for a fork', async () => {
    api.setJamCover.mockRejectedValue(new Error('nope'));
    await render(React.createElement(PublishButton, { creds, state: { cloudReady: true, published: false }, onChange: vi.fn() }));
    await click('[data-jam-publish]');
    await pick();
    expect(host.querySelector('[data-jam-cover-error]')).not.toBeNull();
    await render(React.createElement(PublishButton, { creds, state: { cloudReady: true, published: false, forkedFrom: { title: 'Moonhop', owner: 'Tom' } }, onChange: vi.fn() }));
    expect(host.querySelector('[data-jam-cover]')).toBeNull();
  });
});
