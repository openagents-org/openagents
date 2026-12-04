// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import { InviteLinkCard } from './invite-link-card';

let root: Root;
let host: HTMLDivElement;

const render = (locale: 'en-US' | 'zh-CN') => act(async () => root.render(
  React.createElement(I18nProvider, {
    initialLocale: locale,
    hasStoredLocale: true,
    children: React.createElement(InviteLinkCard, { summary: { code: 'lin', link: 'https://openagents.org/i/lin' } }),
  }),
));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('shows the link and a QR code on demand, but no sign-up count', async () => {
  await render('en-US');
  expect(host.querySelector('input')!.value).toBe('https://openagents.org/i/lin');
  expect(host.textContent).not.toMatch(/signed up/i);
  expect(host.querySelector('svg[role="img"]')).toBeNull();

  const qr = host.querySelector<HTMLButtonElement>('button[aria-label="Show QR code"]')!;
  await act(async () => qr.click());
  expect(host.querySelector('svg[role="img"]')!.getAttribute('aria-label')).toBe('QR code of your invite link');
  expect(host.querySelector('button[aria-label="Hide QR code"]')!.getAttribute('aria-pressed')).toBe('true');
});

it('reads in Chinese', async () => {
  await render('zh-CN');
  expect(host.textContent).toContain('我的邀请链接');
  expect(host.textContent).not.toContain('通过你的链接注册');
});
