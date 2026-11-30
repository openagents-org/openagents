// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
const formatters = { formatDate: () => 'D', formatDateTime: () => 'DT', formatNumber: (n: number) => String(n) };
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => formatters }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));

import { DraftForm, type Draft, type JamSelection } from './jam-setup';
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
