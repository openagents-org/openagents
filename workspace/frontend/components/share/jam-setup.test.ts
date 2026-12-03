// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
const formatters = { formatDate: () => 'D', formatDateTime: () => 'DT', formatNumber: (n: number) => String(n) };
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => formatters }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));
const auth = vi.hoisted(() => ({ value: { idToken: null as string | null } }));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => auth.value }));
const login = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-redirects', () => ({ goToCentralLogin: login }));

import { DraftForm, JamSetup, type Draft, type JamSelection } from './jam-setup';
import { svgDataUrl } from './jam-file-preview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const draft = (over: Partial<Draft> = {}): Draft => ({
  title: 'Review', agent_name: 'reviewer', agent_type: 'claude', owner_name: 'Alex', intro: 'Hi guests',
  excerpts: [{ author: 'owner', text: 'Please review' }, { author: 'agent', text: 'Found one bug' }],
  files: ['report.md'], guest_agent_access: 'open', access: 'link', invited_emails: [],
  guests_can_post: true, guests_can_bring_agents: true, link_expires_at: null, ...over,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as never;
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const createButton = () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('jamSetup.createJam')) as HTMLButtonElement;

describe('Jam setup form', () => {
  it("starts with the agent's staged messages and files selected, and sends them in order", async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft(), save })); });
    expect(createButton().disabled).toBe(false);
    await act(async () => { createButton().click(); });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({ excerpts: [0, 1], files: [0], intro: 'Hi guests' });
  });

  it('will not publish an empty jam', async () => {
    const save = vi.fn(async () => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ excerpts: [], files: [], intro: '' }), save })); });
    expect(createButton().disabled).toBe(true);
    expect(host.textContent).toContain('jamSetup.blockerEmpty');
  });

  it('explains when the selection is over the shared-text limit', async () => {
    const long = Array.from({ length: 8 }, () => ({ author: 'agent' as const, text: 'x'.repeat(8000) }));
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ excerpts: long, files: [] }), save: vi.fn() })); });
    expect(createButton().disabled).toBe(true);
    expect(host.textContent).toContain('jamSetup.blockerTooLong:{"used":"64009","max":"60000"}');
  });
});

describe('local SVG preview', () => {
  it('becomes a data: URL (never a same-origin page that could run its script)', async () => {
    const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/svg+xml' });
    const url = await svgDataUrl(svg);
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(atob(url.split(',')[1])).toContain('<script>');
  });
});

describe('setup link states', () => {
  async function openSetup(hash: string, response: () => Response) {
    window.location.hash = hash;
    await new Promise((r) => setTimeout(r, 0)); // let the hashchange from setting it fire first
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
  afterEach(() => { vi.unstubAllGlobals(); window.location.hash = ''; });

  it('says an expired link has expired, points to the owner link and My jams, and offers no retry', async () => {
    await openSetup('#old', () => new Response(JSON.stringify({ code: 404, message: 'This setup link is invalid or expired.', data: null }), { status: 404 }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('jamSetup.linkExpired');
    expect(host.querySelector('[data-setup-expired] a')?.getAttribute('href')).toBe('/jams');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'jamSetup.tryAgain')).toBe(false);
  });

  it('shows why a moved or turned-off jam can’t open, without a retry', async () => {
    await openSetup('#moved', () => new Response(JSON.stringify({ code: 410, message: 'The jam has moved or its link was turned off.', data: null }), { status: 410 }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The jam has moved or its link was turned off.');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'jamSetup.tryAgain')).toBe(false);
  });

  it('offers a retry when OpenAgents can’t be reached', async () => {
    window.location.hash = '#tok';
    await new Promise((r) => setTimeout(r, 0));
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('jamSetup.networkError');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'jamSetup.tryAgain')).toBe(true);
  });
});

describe('creating the jam', () => {
  async function createJam(idToken: string | null, hash = '#secret') {
    auth.value = { idToken };
    window.location.hash = hash;
    await new Promise((r) => setTimeout(r, 0));
    const calls: { url: string; init?: RequestInit }[] = [];
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, message: 'ok', data }), { status: 200 });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/confirm')) return ok({ status: 'published', draft: draft(), jam: { guestUrl: 'https://jam.test/g', ownerUrl: 'https://jam.test/own/s?token=t', slug: 's', token: 't', link: { url: 'https://jam.test/g' } } });
      return ok({ status: 'draft', draft: draft() });
    }));
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const form = host.querySelector('form') as HTMLFormElement;
    await act(async () => { form.requestSubmit(); });
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    vi.unstubAllGlobals(); window.location.hash = '';
    return calls.find((c) => c.url.endsWith('/confirm'))!;
  }

  it('creates it in the signed-in account, so there is nothing to save afterwards', async () => {
    const call = await createJam('id-token');
    expect((call.init?.headers as Record<string, string>).Authorization).toBe('Bearer id-token');
  });

  it('creates an unowned jam when nobody is signed in', async () => {
    const call = await createJam(null);
    expect((call.init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('an app’s draft (#draft:) opens and is created with the draft id and the sign-in, never a setup secret', async () => {
    const call = await createJam('id-token', '#draft:d1');
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['X-Jam-Draft']).toBe('d1');
    expect(headers['X-Jam-Setup']).toBeUndefined();
    expect(headers.Authorization).toBe('Bearer id-token');
  });
});


describe('a draft an app made through the Jam MCP server', () => {
  afterEach(() => { vi.unstubAllGlobals(); window.location.hash = ''; auth.value = { idToken: null }; });

  it('asks for a sign-in instead of loading it, and loads nothing meanwhile', async () => {
    auth.value = { idToken: null };
    window.location.hash = '#draft:d1';
    await new Promise((r) => setTimeout(r, 0));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector('[data-setup-sign-in]')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { (host.querySelector('[data-setup-sign-in] button') as HTMLElement).click(); });
    expect(login).toHaveBeenCalled();
  });

});
