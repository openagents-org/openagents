// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ formatFileSize: (n: number) => `${n} B` }) }));

import { GuestThreadError } from '@/lib/guest-thread-api';
import { JamAddition, type AddSelection, type AdditionState } from './jam-addition';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const state = (over: Partial<AdditionState> = {}): AdditionState => ({
  status: 'draft', mode: 'add', by: { kind: 'owner', name: 'Alex' }, jam: { title: 'Staging rollout', url: 'https://jam.test/abc' },
  draft: { title: 'Staging rollout', topics: [{ title: 'Load test', summary: 'The numbers held.' }, { title: 'Old login', summary: 'Used a password.' }], files: ['report.md', 'late.csv'] },
  uploads: { files: { 'report.md': { bytes: 120, contentType: 'text/markdown' } } }, ...over,
});
const passed = { report: { checkers: [{ id: 'guardrail' as const, status: 'passed' as const, findings: [] }, { id: 'google' as const, status: 'not_configured' as const, findings: [] }], blocked: false, unread: [] },
  state: 'ready' as const, recheck: vi.fn() };
const addButton = () => host.querySelector('[data-jam-addition-add]') as HTMLButtonElement;
const show = async (s: AdditionState, save = vi.fn(async (_: AddSelection) => {}), safety: unknown = passed) => {
  await act(async () => { root.render(React.createElement(JamAddition, { state: s, save, safety: safety as never })); });
  return save;
};

it('shows what the agent prepared and adds what the person kept', async () => {
  const save = await show(state());
  expect(host.textContent).toContain('jamAdd.title:{"title":"Staging rollout"}');
  expect(host.textContent).toContain('jamAdd.lead:{"name":"Alex"}');
  // A file the agent hasn't uploaded yet can't be ticked.
  expect((host.querySelector('[data-jam-addition-file="1"]') as HTMLInputElement).disabled).toBe(true);
  expect(host.textContent).toContain('jamAdd.fileWaiting');
  expect(host.querySelector('[data-jam-addition-knowledge]')).toBeNull();   // no knowledge offered: nothing about it
  await act(async () => { (host.querySelector('[data-jam-topic-keep="1"]') as HTMLInputElement).click(); });
  await act(async () => { addButton().click(); });
  expect(save.mock.calls[0][0]).toEqual({ topics: [{ index: 0 }], files: [0], knowledge: null });
});

it('lets the owner compare and edit the new knowledge, or leave the agent as it is', async () => {
  const save = await show(state({ draft: { title: 'Staging rollout', topics: [], files: [], knowledge: '# Role\nNew version.' }, currentKnowledge: '# Role\nOld version.', uploads: { files: {} } }));
  expect((host.querySelector('[data-jam-addition-knowledge-text]') as HTMLTextAreaElement).value).toBe('# Role\nNew version.');
  await act(async () => { (host.querySelector('[data-jam-addition-knowledge-current-toggle]') as HTMLButtonElement).click(); });
  expect(host.querySelector('[data-jam-addition-knowledge-current]')!.textContent).toBe('# Role\nOld version.');
  await act(async () => { addButton().click(); });
  expect(save.mock.calls[0][0]).toEqual({ topics: [], files: [], knowledge: '# Role\nNew version.' });
  // Switched off, there is nothing left to add.
  await act(async () => { (host.querySelector('[data-jam-addition-knowledge-switch]') as HTMLButtonElement).click(); });
  expect(addButton().disabled).toBe(true);
  expect(host.querySelector('[data-jam-addition-blocker]')!.textContent).toBe('jamAdd.blockerNothing');
});

it('a secret blocks Add to jam until that topic is left out, and a refusal shows what was found', async () => {
  const finding = { id: 'f1', where: 'topic:1', label: 'Topic “Old login”', kind: 'secret', type: 'Password', masked: 'hun…ord', blocking: true, overridable: true, ignored: false };
  const blocked = { ...passed, report: { ...passed.report, checkers: [{ id: 'guardrail', status: 'found', findings: [finding] }, passed.report.checkers[1]], blocked: true } };
  await show(state(), undefined, blocked);
  expect(addButton().disabled).toBe(true);
  await act(async () => { (host.querySelector('[data-jam-topic-keep="1"]') as HTMLInputElement).click(); });
  expect(addButton().disabled).toBe(false);
  // The server's own check has the last word: its report replaces the page's.
  const save = vi.fn(async (_: AddSelection) => { throw new GuestThreadError('server', 'no', 409, { safety: { ...blocked.report, checkers: [{ id: 'guardrail', status: 'found', findings: [{ ...finding, id: 'late', where: 'topic:0' }] }, passed.report.checkers[1]] } }); });
  await show(state(), save, passed);
  await act(async () => { addButton().click(); });
  expect(host.querySelector('[data-jam-safety-finding="late"]')).not.toBeNull();
  expect(addButton().disabled).toBe(true);
});

it('says what went in once it is added', async () => {
  await show(state({ status: 'added', added: { topics: 2, files: ['report.md'], knowledge: true } }));
  const done = host.querySelector('[data-jam-addition="added"]')!;
  expect(done.textContent).toContain('jamAdd.doneTitle:{"title":"Staging rollout"}');
  expect(done.textContent).toContain('jamAdd.doneTopics:{"count":2}');
  expect(done.textContent).toContain('jamAdd.doneKnowledge');
  expect(done.querySelector('a')!.getAttribute('href')).toBe('https://jam.test/abc');
});
