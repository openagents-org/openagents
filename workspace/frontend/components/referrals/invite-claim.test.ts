// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ claimReferral: vi.fn() }));
vi.mock('@/lib/referral-api', () => api);
const analytics = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('@/lib/analytics', () => analytics);

import { InviteClaim } from './invite-claim';

let root: Root;
let host: HTMLDivElement;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const clearCookie = () => { document.cookie = 'oa_invite=; path=/; max-age=0'; };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  api.claimReferral.mockReset();
  analytics.capture.mockReset();
  clearCookie();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearCookie(); });

it('does nothing without an invite code', async () => {
  await act(async () => root.render(createElement(InviteClaim, { idToken: 't' })));
  await flush();
  expect(api.claimReferral).not.toHaveBeenCalled();
});

it('claims the code once and forgets it when the backend answers', async () => {
  document.cookie = 'oa_invite=Lin; path=/';
  api.claimReferral.mockResolvedValue({ status: 'claimed' });
  await act(async () => root.render(createElement('div', null,
    createElement(InviteClaim, { idToken: 't' }), createElement(InviteClaim, { idToken: 't' }))));
  await flush();
  expect(api.claimReferral).toHaveBeenCalledTimes(1);
  expect(api.claimReferral).toHaveBeenCalledWith('t', 'lin');
  expect(document.cookie).not.toContain('oa_invite=lin');
  expect(analytics.capture).toHaveBeenCalledWith('invite_claimed', { status: 'claimed', code: 'lin' });
});

it('also forgets a code that does not count', async () => {
  document.cookie = 'oa_invite=lin; path=/';
  api.claimReferral.mockResolvedValue({ status: 'not_new_account' });
  await act(async () => root.render(createElement(InviteClaim, { idToken: 't' })));
  await flush();
  expect(document.cookie).not.toContain('oa_invite=lin');
});

it('keeps the code for the next visit when the request fails', async () => {
  document.cookie = 'oa_invite=lin; path=/';
  api.claimReferral.mockRejectedValue(new Error('offline'));
  await act(async () => root.render(createElement(InviteClaim, { idToken: 't' })));
  await flush();
  expect(document.cookie).toContain('oa_invite=lin');
  expect(analytics.capture).not.toHaveBeenCalled();
});
