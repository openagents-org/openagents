// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  useFormatters: () => ({ formatNumber: (n: number) => String(n), formatDateTime: (d: unknown) => String(d), formatTime: (d: unknown) => String(d), formatDate: (d: unknown) => String(d), formatRelative: (d: unknown) => String(d), timeAgo: (d: unknown) => String(d) }),
  useLocale: () => 'en-US',
}));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ user: null, idToken: null, loading: false }) }));

import { JamGuestReview, previewInfo, previewMessages } from './jam-guest-review';
import { JamFileSource } from './jam-file-preview';
import type { Draft, JamSelection } from './jam-setup';
import { jamTopics } from '@/lib/guest-thread';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const draft: Draft = {
  title: 'Cafe page', agent_name: 'cafe-builder', agent_type: 'opencode', owner_name: null, intro: 'Give me a cafe name.',
  excerpts: [{ author: 'agent', text: '## Bean and Board cafe page\n\nAsked for a one-page site.' }, { author: 'agent', text: '## Left out\n\nNot shared.' }],
  files: ['cafe.html', 'notes.md'], guest_agent_access: 'approval', access: 'link', invited_emails: [],
  guests_can_post: true, guests_can_bring_agents: false, link_expires_at: null,
};
const selection = {
  title: 'Cafe page', intro: 'Give me a cafe name.', access: 'link', invited_emails: [], guest_agent_access: 'approval', guests_can_post: true,
  guests_can_bring_agents: false, excerpts: [0], files: [0], expiry: 'never', hosting: 'cloud', skills: [], include_knowledge: true, agent_name: 'cafe-builder',
} as unknown as JamSelection;

describe('the guest preview on the setup page', () => {
  it('describes the jam the way the server will: unnamed owner, cloud copy, approval', () => {
    const info = previewInfo(draft, selection);
    expect(info.owner).toEqual({ name: 'Owner', named: false });
    expect(info.agents[0]).toMatchObject({ name: 'cafe-builder', cloud: true, copyStatus: 'ready' });
    expect(info.approvalMode).toBe('owner');
    expect(previewInfo(draft, { ...selection, owner_name: 'Alex' } as JamSelection).owner).toEqual({ name: 'Alex', named: true });
  });

  it('starts with the kept topics, then the opening line', () => {
    const messages = previewMessages(draft, selection, '2026-12-14T00:00:00Z');
    expect(jamTopics(messages).map((topic) => topic.title)).toEqual(['Bean and Board cafe page']);
    expect(messages.at(-1)).toMatchObject({ content: 'Give me a cafe name.', senderName: 'cafe-builder', metadata: { share_seed_kind: 'intro' } });
  });

  it('shows the real guest page, read-only', async () => {
    window.matchMedia = ((q: string) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} })) as never;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} };
    Element.prototype.scrollIntoView ??= () => {};
    Element.prototype.scrollTo ??= (() => {}) as never;
    const host = document.createElement('div'); document.body.appendChild(host);
    const root = createRoot(host);
    const back = vi.fn();
    await act(async () => {
      root.render(React.createElement(JamFileSource, { uploaded: new Set(['cafe.html']), load: async () => new Blob(['<h1>Bean</h1>'], { type: 'text/html' }),
        children: React.createElement(JamGuestReview, { draft, selection, back }) }));
    });
    expect(host.querySelector('[data-jam-header]')).not.toBeNull();          // the guest page's own header
    expect(host.querySelector('[data-guest-preview]')).not.toBeNull();       // where the message box would be
    expect(host.textContent).toContain('Bean and Board cafe page');
    expect(host.textContent).not.toContain('Left out');
    expect(host.textContent).toContain('cafe.html');
    await act(async () => { ([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('jamSetup.backToSelection')) as HTMLButtonElement).click(); });
    expect(back).toHaveBeenCalled();
    act(() => root.unmount()); host.remove();
  });
});
