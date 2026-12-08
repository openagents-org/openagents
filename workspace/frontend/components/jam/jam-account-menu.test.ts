// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/i18n', () => ({ useT: () => (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) }));
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: 'system', setTheme: vi.fn() }) }));
vi.mock('@/components/layout/language-menu', () => ({ LanguageMenuSub: () => React.createElement('div', { 'data-language-sub': '' }) }));

import { JamAccountMenu } from './jam-account-menu';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

async function open(props: Partial<React.ComponentProps<typeof JamAccountMenu>> = {}) {
  await act(async () => {
    root.render(React.createElement(JamAccountMenu, {
      account: { name: 'Maya', email: 'maya@example.com' }, ...props,
      children: React.createElement('button', { type: 'button', 'data-trigger': '' }, 'Maya'),
    } as React.ComponentProps<typeof JamAccountMenu>));
  });
  const trigger = host.querySelector('[data-trigger]') as HTMLElement;
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  return document.querySelector('[data-jam-account-menu]') as HTMLElement;
}

describe('the account menu in a jam', () => {
  it('shows who is signed in, their other jams and workspaces, and signs out', async () => {
    const onSignOut = vi.fn();
    const menu = await open({ onSignOut });
    expect(menu.querySelector('[data-jam-account-email]')?.textContent).toBe('maya@example.com');
    expect(menu.querySelector('[data-jam-account-jams]')?.getAttribute('href')).toBe('/jams');
    expect(menu.querySelector('[data-jam-account-workspaces]')?.getAttribute('href')).toBe('/');
    expect(menu.querySelector('[data-jam-account-credits]')).toBeNull();
    expect(menu.textContent).not.toContain('jamAccount.ownerSignOutNote');
    await act(async () => { (menu.querySelector('[data-jam-account-sign-out]') as HTMLElement).click(); });
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it('shows what is left for cloud copies with a way to add more, and tells the owner what signing out changes', async () => {
    const menu = await open({ credits: { amount: '$19.98', trial: '$15.00', paid: '$4.98', topUpUrl: 'https://pay.test/topup' }, ownerNote: true, onSignOut: vi.fn() });
    const credits = menu.querySelector('[data-jam-account-credits]')!;
    expect(credits.textContent).toContain('jamAccount.credits:{"amount":"$19.98"}');
    // The total in one line, its two parts under it, and a separate "Add credits".
    expect(menu.querySelector('[data-jam-account-credits-split]')!.textContent).toBe('jamAccount.creditsSplit:{"trial":"$15.00","paid":"$4.98"}');
    expect(menu.querySelector('[data-jam-account-add-credits]')!.getAttribute('href')).toBe('https://pay.test/topup');
    expect(menu.textContent).toContain('jamAccount.ownerSignOutNote');
  });
});
