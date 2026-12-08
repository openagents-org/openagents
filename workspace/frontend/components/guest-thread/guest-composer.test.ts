// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({}) }));

import { GuestComposer, matchingPeople, mentionQuery } from './guest-composer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const AGENT = { name: 'pr-reviewer', type: 'claude', online: true } as never;

it('matches people by any word of their name, never an agent\'s name, once per name', () => {
  const people = [{ name: 'quan cheng' }, { name: '程权' }, { name: '程权' }, { name: 'pr-reviewer' }, { name: 'Raphael Shu' }];
  expect(matchingPeople(people, '', ['pr-reviewer']).map((p) => p.name)).toEqual(['quan cheng', '程权', 'Raphael Shu']);
  expect(matchingPeople(people, 'ch', []).map((p) => p.name)).toEqual(['quan cheng']);
  expect(matchingPeople(people, 'sh', []).map((p) => p.name)).toEqual(['Raphael Shu']);
  expect(matchingPeople(people, '程', []).map((p) => p.name)).toEqual(['程权']);
});

it('finds the @word being typed, in any script', () => {
  expect(mentionQuery('hi @qu', 6)).toEqual({ start: 3, query: 'qu' });
  expect(mentionQuery('@', 1)).toEqual({ start: 0, query: '' });
  expect(mentionQuery('@程', 2)).toEqual({ start: 0, query: '程' });
  expect(mentionQuery('mail a@b', 8)).toBeNull();
});

it('offers people after "@" and inserts the name that pings them', async () => {
  let draft = '';
  const render = async () => { await act(async () => {
    root.render(React.createElement(GuestComposer, { agents: [AGENT], people: [{ name: 'quan cheng' }, { name: 'Maya' }], askAgent: null, onAskAgentChange: () => {},
      draft, onDraftChange: (next: string) => { draft = next; }, onSubmit: () => {} }));
  }); };
  await render();
  const box = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '@');
    box.setSelectionRange(1, 1);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await render();
  const rows = [...host.querySelectorAll('button')].map((b) => b.textContent || '');
  expect(rows.some((text) => text.includes('quan cheng'))).toBe(true);
  expect(rows.some((text) => text.includes('Maya'))).toBe(true);
  expect(rows.some((text) => text.includes('pr-reviewer'))).toBe(true);   // the agent is still offered, after the people
  const row = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('quan cheng'))!;
  await act(async () => { row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); });
  expect(draft).toBe('@quan cheng ');
});
