// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getAccountPublicProfile: vi.fn(), saveAccountPublicProfile: vi.fn() }));
vi.mock('@/lib/account-api', () => api);

import { PublicProfileCard } from './public-profile-card';

let root: Root;
let host: HTMLDivElement;
const base = { publicId: 'zf64sysyjj', hidden: false, isPublic: true, bio: '', suggestedHandle: 'raphael-shu', canChangeHandle: false, handleChangeDeadline: null };
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const input = () => document.getElementById('public-profile-handle') as HTMLInputElement;
const button = (text: string) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === text) as HTMLButtonElement;
// React tracks the input's value; set it the way a keystroke does.
const type = async (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.values(api).forEach((fn) => fn.mockReset());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });

it('lets someone without a handle type one and claim it', async () => {
  api.getAccountPublicProfile.mockResolvedValue({ ...base, handle: null });
  api.saveAccountPublicProfile.mockResolvedValue({ ...base, handle: 'raphael', canChangeHandle: true, handleChangeDeadline: '2027-01-02T00:00:00Z' });
  await act(async () => root.render(createElement(PublicProfileCard, { idToken: 't', displayName: 'Raphael Shu' })));
  await flush();
  expect(input().readOnly).toBe(false);
  expect(input().value).toBe('raphael-shu');
  await type(input(), 'Raphael');
  await act(async () => button('Claim handle').click());
  await flush();
  expect(api.saveAccountPublicProfile).toHaveBeenCalledWith('t', { handle: 'raphael', bio: undefined });
  expect(document.body.textContent).toContain('Handle claimed.');
});

it('lets the owner change a handle once, after confirming', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const claimed = { ...base, handle: 'raphaelshu', canChangeHandle: true, handleChangeDeadline: '2027-01-01T00:00:00Z' };
  api.getAccountPublicProfile.mockResolvedValue(claimed);
  api.saveAccountPublicProfile.mockResolvedValue({ ...claimed, handle: 'raphael', canChangeHandle: false, handleChangeDeadline: null });
  await act(async () => root.render(createElement(PublicProfileCard, { idToken: 't', displayName: 'Raphael Shu' })));
  await flush();
  expect(input().readOnly).toBe(true);
  await act(async () => button('Change').click());
  expect(input().readOnly).toBe(false);
  await type(input(), 'raphael');
  await act(async () => button('Change handle').click());
  await flush();
  expect(window.confirm).toHaveBeenCalled();
  expect(api.saveAccountPublicProfile).toHaveBeenCalledWith('t', { handle: 'raphael', bio: '' });
  expect(document.body.textContent).toContain('Handle changed.');
  expect(document.body.textContent).toContain('Your handle is permanent.');
});
