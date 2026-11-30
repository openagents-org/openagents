// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OnboardingPairingPanel } from './onboarding-pairing-panel';
import { I18nProvider } from '@/lib/i18n';

let root: Root;
let container: HTMLDivElement;
const copy = vi.fn().mockResolvedValue(undefined);
const pairing = { code: 'TEST-CODE', expiresAt: '2026-11-02T15:30:00Z', expiresInSeconds: 1800 };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-02T15:00:00Z'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: copy }, configurable: true });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  copy.mockClear(); vi.useRealTimers(); vi.unstubAllGlobals();
});
async function render(value = pairing, extra: Partial<React.ComponentProps<typeof OnboardingPairingPanel>> = {}) {
  await act(async () => root.render(React.createElement(I18nProvider, { initialLocale: 'en-US', hasStoredLocale: true, children: React.createElement(OnboardingPairingPanel, { pairing: value, ...extra }) })));
}
/** The folded "pair from the command line" fallback under the code. */
function fallback() {
  return container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
}
function button(text: string) {
  // A setup method is a radio card: its button sits in a label that carries the text.
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => (b.closest('label') ?? b).textContent?.includes(text))!;
}
/** Picked, for a toggle (aria-pressed) and for a radio card or single toggle group (aria-checked). */
function isOn(element: HTMLElement) {
  return element.getAttribute('aria-pressed') === 'true' || element.getAttribute('aria-checked') === 'true';
}
it('keeps desktop setup focused, and copies the pairing code', async () => {
  await render();
  await act(async () => button('Desktop app').click());
  expect(container.querySelectorAll('a')).toHaveLength(3);
  expect(container.querySelector('code')).toBeNull();
  await act(async () => button('TEST-CODE').click());
  expect(copy).toHaveBeenCalledWith('TEST-CODE');
  expect(button('TEST-CODE').textContent).toContain('Copied');
});
it('starts with command-line setup and switches the install command for Windows', async () => {
  await render();
  expect(isOn(button('Command line'))).toBe(true);
  expect(container.textContent).not.toContain('Recommended');
  expect(fallback().getAttribute('aria-expanded')).toBe('false');
  expect([...container.querySelectorAll('code')].map(c => c.textContent)).not.toContain('agn device connect TEST-CODE');
  await act(async () => fallback().click());
  expect(button('TEST-CODE').disabled).toBe(false);
  await act(async () => button('TEST-CODE').click());
  expect(copy).toHaveBeenCalledWith('TEST-CODE');
  expect(container.querySelectorAll('a')).toHaveLength(0);
  expect([...container.querySelectorAll('code')].map(c => c.textContent)).toEqual([
    'curl -fsSL https://openagents.org/install.sh | bash', 'agn device connect TEST-CODE',
  ]);
  await act(async () => button('Windows').click());
  expect(container.querySelector('code')?.textContent).toBe('irm https://openagents.org/install.ps1 | iex');
  await act(async () => button('Desktop app').click());
  expect(container.querySelectorAll('a')).toHaveLength(3);
});
it('stops offering an expired pairing code on both setup paths', async () => {
  await render();
  await act(async () => button('Desktop app').click());
  await act(async () => vi.advanceTimersByTimeAsync(1800000));
  expect(button('TEST-CODE').disabled).toBe(true);
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Code expired');
  await act(async () => button('Command line').click());
  expect(button('TEST-CODE').disabled).toBe(true);
  await act(async () => fallback().click());
  const copies = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy command"]');
  expect(copies[0].disabled).toBe(false);
  expect(copies[1].disabled).toBe(true);
});


it.each(['Command line', 'Desktop app'])('renews an expired code without resetting %s choices', async (method) => {
  const renew = vi.fn();
  const expired = { ...pairing, expiresAt: new Date(Date.now() - 1000).toISOString() };
  await render(expired, { onRegenerate: renew });
  await act(async () => button(method).click());
  if (method === 'Command line') await act(async () => button('Windows').click());
  expect(button('TEST-CODE').disabled).toBe(true);
  await act(async () => button('Get a new code').click());
  expect(renew).toHaveBeenCalledTimes(1);
  await render(expired, { onRegenerate: renew, regenerating: true });
  const pending = button('Generating code');
  expect(pending.disabled).toBe(true);
  await act(async () => pending.click());
  expect(renew).toHaveBeenCalledTimes(1);
  await render({ ...pairing, code: 'NEWX-CODE' }, { onRegenerate: renew });
  expect(isOn(button(method))).toBe(true);
  if (method === 'Command line') {
    expect(isOn(button('Windows'))).toBe(true);
    expect(container.querySelector('code')?.textContent).toContain('install.ps1');
  } else expect(container.querySelectorAll('a')).toHaveLength(3);
  expect(button('NEWX-CODE').disabled).toBe(false);
  await act(async () => button('NEWX-CODE').click());
  expect(copy).toHaveBeenCalledWith('NEWX-CODE');
});


it('honors an explicit location choice while allowing manual changes until another request', async () => {
  const computer = { method: 'desktop' as const };
  await render(pairing, { methodRequest: computer });
  expect(isOn(button('Desktop app'))).toBe(true);
  expect(container.querySelectorAll('a')).toHaveLength(3);
  await act(async () => button('Command line').click());
  await render(pairing, { methodRequest: computer });
  expect(isOn(button('Command line'))).toBe(true);
  await render(pairing, { methodRequest: { method: 'desktop' } });
  expect(isOn(button('Desktop app'))).toBe(true);
  await render(pairing, { methodRequest: { method: 'terminal' } });
  expect(isOn(button('Command line'))).toBe(true);
});


it('preserves a manual setup choice when a cached panel becomes visible again', async () => {
  const request = { method: 'desktop' as const };
  const cached = (visible: boolean) => root.render(React.createElement(I18nProvider, { initialLocale: 'en-US', hasStoredLocale: true, children: React.createElement(React.Activity, { mode: visible ? 'visible' : 'hidden', children: React.createElement(OnboardingPairingPanel, { pairing, methodRequest: request }) }) }));
  await act(async () => cached(true));
  await act(async () => button('Command line').click());
  await act(async () => cached(false));
  await act(async () => cached(true));
  expect(isOn(button('Command line'))).toBe(true);
});

it('gives instructions to paste into Claude Code or Codex, with the code in the command', async () => {
  await render();
  await act(async () => button('From your agent').click());
  expect(isOn(button('From your agent'))).toBe(true);
  const text = container.querySelector('pre')?.textContent || '';
  expect(text).toContain('Connect yourself to my OpenAgents workspace.');
  expect(text).toContain('npx -y @openagents-org/agent-launcher@latest join TEST-CODE');
  await act(async () => button('Copy instructions').click());
  expect(copy).toHaveBeenCalledWith(text);
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Waiting for your agent to connect');
  await act(async () => vi.advanceTimersByTimeAsync(1800000));
  expect(button('Copy instructions').disabled).toBe(true);
});

it('tells users of each agent how to let it run the command before pasting the join instructions', async () => {
  await render(pairing, { methodRequest: { method: 'agent' } as never });
  if (!container.textContent?.includes('Paste this into Claude Code')) await act(async () => button('From your agent').click());
  const note = container.querySelector('[role="note"]');
  expect(note?.textContent).toContain('outside its sandbox');
  expect(note?.textContent).toContain('/approvals');
  expect(note?.textContent).toContain('Claude Code');
  expect(note?.textContent).toContain('OpenCode');
});

it('opens the steps right under the picked setup method', async () => {
  await render();
  const after = (testId: string) => container.querySelector(`[data-testid="${testId}"]`)?.closest('label')?.nextElementSibling;
  expect(after('setup-method-terminal')?.getAttribute('data-testid')).toBe('setup-details-terminal');
  expect(after('setup-method-desktop')?.tagName).toBe('LABEL');
  await act(async () => button('Desktop app').click());
  expect(container.querySelector('[data-testid="setup-details-terminal"]')).toBeNull();
  expect(after('setup-method-desktop')?.getAttribute('data-testid')).toBe('setup-details-desktop');
  expect(after('setup-method-desktop')?.querySelectorAll('a')).toHaveLength(3);
  await act(async () => button('From your agent').click());
  expect(after('setup-method-agent')?.querySelector('pre')?.textContent).toContain('TEST-CODE');
});

it('folds and unfolds the picked method when it is clicked again', async () => {
  await render();
  const details = (id: string) => container.querySelector(`[data-testid="setup-details-${id}"]`);
  const card = (text: string) => button(text).closest('label')!;
  await act(async () => card('Command line').click());
  expect(details('terminal')).toBeNull();
  expect(isOn(button('Command line'))).toBe(true);
  await act(async () => card('Command line').click());
  expect(details('terminal')).not.toBeNull();
  await act(async () => card('Command line').click());
  await act(async () => card('Desktop app').click());
  expect(isOn(button('Desktop app'))).toBe(true);
  expect(details('desktop')).not.toBeNull();
  await act(async () => card('Command line').click());
  expect(details('terminal')).not.toBeNull();
});

it('reopens a folded method when it is requested again, and folds from the keyboard', async () => {
  const details = (id: string) => container.querySelector(`[data-testid="setup-details-${id}"]`);
  await render(pairing, { methodRequest: { method: 'agent' } });
  await act(async () => button('From your agent').closest('label')!.click());
  expect(details('agent')).toBeNull();
  await render(pairing, { methodRequest: { method: 'agent' } });
  expect(details('agent')).not.toBeNull();
  const radio = container.querySelector<HTMLButtonElement>('[data-testid="setup-method-agent"]')!;
  await act(async () => { radio.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })); });
  expect(details('agent')).toBeNull();
  await act(async () => { radio.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(details('agent')).not.toBeNull();
});
