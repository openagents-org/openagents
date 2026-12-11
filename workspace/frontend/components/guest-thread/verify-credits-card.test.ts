// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  useFormatters: () => ({ formatNumber: (n: number) => String(n) }),
}));

import { VerifyCreditsCard } from './copy-credits';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('VerifyCreditsCard', () => {
  it('says the free credits wait for the email link, and where the link went', async () => {
    await act(async () => { root.render(React.createElement(VerifyCreditsCard, { email: 'maya@example.com' })); });
    const card = host.querySelector('[data-verify-credits]')!;
    expect(card.textContent).toContain('jamAccount.verifyCardTitle');
    expect(card.textContent).toContain('maya@example.com');
    // Nothing to send the link with: no button.
    expect(host.querySelector('[data-verify-credits-resend]')).toBeNull();
  });

  it('sends the link again and says so', async () => {
    const onResend = vi.fn().mockResolvedValue({ alreadyVerified: false });
    await act(async () => { root.render(React.createElement(VerifyCreditsCard, { email: 'maya@example.com', onResend })); });
    await act(async () => { (host.querySelector('[data-verify-credits-resend]') as HTMLButtonElement).click(); });
    expect(onResend).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-verify-credits]')!.getAttribute('data-verify-credits')).toBe('sent');
    expect(host.textContent).toContain('jamCopy.creditsVerifySent');
    expect(host.querySelector('[data-verify-credits-resend]')).toBeNull();
  });

  it('an address that was verified already: the credits are ready', async () => {
    const onResend = vi.fn().mockResolvedValue({ alreadyVerified: true });
    await act(async () => { root.render(React.createElement(VerifyCreditsCard, { email: 'maya@example.com', onResend })); });
    await act(async () => { (host.querySelector('[data-verify-credits-resend]') as HTMLButtonElement).click(); });
    expect(host.textContent).toContain('jamCopy.creditsVerifyDone');
  });
});
