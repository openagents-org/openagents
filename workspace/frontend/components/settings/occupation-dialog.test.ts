// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { messages } from '@/lib/i18n/messages/en-US';
import { messages as chinese } from '@/lib/i18n/messages/zh-CN';
import { translate } from '@/lib/i18n/translate';

const api = vi.hoisted(() => ({ getAccountProfile: vi.fn(), updateAccountProfile: vi.fn() }));
vi.mock('@/lib/account-api', () => api);
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ idToken: 'token' }) }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => translate(messages, messages, 'en-US', key) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

import { OCCUPATIONS, useOccupation } from '@/lib/occupation';
import { OccupationDialog } from './occupation-dialog';

let root: Root;
let host: HTMLDivElement;
let job: ReturnType<typeof useOccupation>;
/** Asks as the workspace does, beside a second reader of the same answer. */
function Workspace() {
  const current = useOccupation();
  const [skipped, setSkipped] = useState(false);
  return createElement(OccupationDialog, {
    open: current.unanswered && !skipped, current, onClose: () => {},
    onSkip: () => { setSkipped(true); current.save('skipped').catch(() => {}); },
  });
}
function Elsewhere() { job = useOccupation(); return null; }

const QUESTION = 'What do you do?';
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const click = async (text: string) => {
  await act(async () => (Array.from(document.querySelectorAll('button')).find((b) => b.textContent === text) as HTMLButtonElement).click());
  await flush();
};
/** An account whose server keeps the answer. */
const start = async (occupation?: string | null) => {
  let saved: object = { email: 'a@b.c', occupation };
  api.getAccountProfile.mockImplementation(async () => saved);
  api.updateAccountProfile.mockImplementation(async (_token: string, next: object) => (saved = { ...saved, ...next }));
  await act(async () => root.render([createElement(Workspace, { key: 1 }), createElement(Elsewhere, { key: 2 })]));
  await flush();
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  Object.values(api).forEach((fn) => fn.mockReset());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('asks an account that never answered, with nothing picked for them', async () => {
  await start(null);
  expect(document.body.textContent).toContain(QUESTION);
  expect(document.querySelector('[aria-pressed="true"]')).toBeNull();
  expect(job.chosen).toBe(false);
  await click('Student');
  expect(document.body.textContent).not.toContain(QUESTION);
  // Every other place that shows it follows.
  expect(job.occupation.id).toBe('student');
});

it('remembers a skip and assumes no occupation', async () => {
  await start(null);
  await click('Skip');
  expect(api.updateAccountProfile).toHaveBeenCalledWith('token', { occupation: 'skipped', occupationOther: '' });
  expect(document.body.textContent).not.toContain(QUESTION);
  expect([job.chosen, job.unanswered, job.occupation.id]).toEqual([false, false, 'skipped']);
});

it('lets them skip even when the answer cannot be saved', async () => {
  await start(null);
  api.updateAccountProfile.mockRejectedValue(new Error('offline'));
  await click('Student');
  expect(document.body.textContent).toContain(QUESTION);
  await click('Skip');
  expect(document.body.textContent).not.toContain(QUESTION);
});

it.each([['student'], ['skipped'], [undefined]])('does not ask when the account has %s', async (occupation) => {
  await start(occupation);
  expect(document.body.textContent).not.toContain(QUESTION);
});

it('has three requests for every occupation in both languages', () => {
  for (const catalogue of [messages, chinese]) {
    for (const { starters } of OCCUPATIONS) {
      const lines = translate(catalogue, catalogue, 'en-US', starters).split('\n');
      expect(lines).toHaveLength(3);
      for (const line of lines) expect(line).toMatch(/^[^|]+\|[^|]+$/);
    }
  }
});
