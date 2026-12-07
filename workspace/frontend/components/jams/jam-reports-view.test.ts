// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  auth: { user: { email: 'team@openagents.test' } as null | { email: string }, idToken: 'id-1' as null | string, loading: false, signIn: vi.fn() },
  confirm: vi.fn(async () => true),
  toast: { success: vi.fn(), error: vi.fn() },
}));
const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ formatDateTime: () => 'DT' }) }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => state.auth }));
vi.mock('@/lib/auth-redirects', () => ({ goToCentralLogin: vi.fn() }));
vi.mock('@/components/ui/dialogs-provider', () => ({ useConfirm: () => state.confirm }));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('next/image', () => ({ default: (props: Record<string, unknown>) => React.createElement('img', { alt: props.alt }) }));

import { JamReportsView } from './jam-reports-view';

const JAM = {
  workspaceId: 'ws-1', title: 'Public one', owner: { name: 'Ana', email: 'ana@acme.test' }, url: 'https://jam.test/abc',
  published: true, deleted: false, open: true, reportedAt: '2026-12-07T10:00:00Z', reviewedAt: null,
  reports: [{ at: '2026-12-07T10:00:00Z', by: 'late@acme.test', reason: 'This is spam.' }],
};

let root: Root;
let host: HTMLDivElement;
let calls: { url: string; method: string; body: string | null; auth: string | null }[];
let respond: (url: string, method: string) => { status: number; body: unknown };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  calls = [];
  state.confirm.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: (init.body as string) ?? null, auth: (init.headers as Record<string, string>).Authorization ?? null });
    const r = respond(url, method);
    return new Response(JSON.stringify(r.body), { status: r.status });
  }));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

async function render() {
  await act(async () => { root.render(React.createElement(JamReportsView)); });
  await act(async () => { await Promise.resolve(); });
}

it('lists reported jams with what was said, and unpublishes one after a confirmation', async () => {
  respond = (_url, method) => (method === 'GET'
    ? { status: 200, body: { code: 0, data: { jams: [JAM] } } }
    : { status: 200, body: { code: 0, data: { jam: { ...JAM, published: false, open: false } } } });
  await render();
  expect(calls[0]).toMatchObject({ url: 'https://api.test/v1/jam/reports', auth: 'Bearer id-1' });
  const row = host.querySelector('[data-reported-jam="ws-1"]')!;
  expect(row.textContent).toContain('Public one');
  expect(row.textContent).toContain('This is spam.');
  expect(row.textContent).toContain('late@acme.test');
  expect(row.textContent).toContain('jamReports.waiting');
  await act(async () => { (row.querySelector('[data-report-unpublish]') as HTMLButtonElement).click(); });
  await act(async () => { await Promise.resolve(); });
  expect(state.confirm).toHaveBeenCalledOnce();
  expect(calls[1]).toMatchObject({ url: 'https://api.test/v1/jam/reports/ws-1', method: 'POST', body: '{"action":"unpublish"}' });
  const after = host.querySelector('[data-reported-jam="ws-1"]')!;
  expect(after.textContent).toContain('jamReports.reviewed');
  expect(after.querySelector('[data-report-unpublish]')).toBeNull();
  expect(after.querySelector('[data-report-dismiss]')).toBeNull();
});

it('dismisses reports without asking, and the jam stays public', async () => {
  respond = (_url, method) => (method === 'GET'
    ? { status: 200, body: { code: 0, data: { jams: [JAM] } } }
    : { status: 200, body: { code: 0, data: { jam: { ...JAM, open: false } } } });
  await render();
  await act(async () => { (host.querySelector('[data-report-dismiss]') as HTMLButtonElement).click(); });
  await act(async () => { await Promise.resolve(); });
  expect(state.confirm).not.toHaveBeenCalled();
  expect(calls[1].body).toBe('{"action":"dismiss"}');
  expect(host.querySelector('[data-report-unpublish]')).not.toBeNull();
});

it('tells someone who is not a reviewer that the page is not for them', async () => {
  respond = () => ({ status: 404, body: { code: 404, message: 'Not found' } });
  await render();
  expect(host.querySelector('[data-reports-state="not-team"]')).not.toBeNull();
  expect(host.querySelector('[data-reports-list]')).toBeNull();
});
