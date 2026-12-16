// @vitest-environment jsdom
import React, { act, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
const formatters = { timeAgo: (d: unknown) => String(d), formatTime: () => 'T', formatDate: () => 'D', formatDateTime: () => 'DT', weekdayLabels: () => ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] };
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => formatters }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));
const auth = vi.hoisted(() => ({ value: { user: null as null | { email: string }, idToken: null as null | string, loading: false, signIn: () => {} } }));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => auth.value }));
const signedInBefore = { value: false };
vi.mock('@/lib/auth-redirects', () => ({ goToCentralLogin: vi.fn(), hasSignedInBefore: () => signedInBefore.value, rememberSignedIn: vi.fn() }));
vi.mock('next/image', () => ({ default: (props: Record<string, unknown>) => React.createElement('img', { alt: props.alt }) }));
vi.mock('@/components/chat/markdown-content', () => ({
  // Inline code naming a jam file renders as its link, as the real renderer does.
  MarkdownContent: ({ content, fileRefs, humanNames, selfMention }: { content: string; fileRefs?: Record<string, () => void>; humanNames?: Record<string, string>; selfMention?: string }) => React.createElement('div', { 'data-testid': 'markdown', 'data-human-names': Object.keys(humanNames ?? {}).join(','), 'data-self': selfMention ?? '' }, content,
    ...Object.entries(fileRefs ?? {}).filter(([name]) => content.includes('`' + name + '`')).map(([name, open]) => React.createElement('button', { key: name, type: 'button', 'data-file-ref': name, onClick: open }, name))),
}));

import SharedThreadPage from './page';

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

const INFO = {
  thread: { name: 'channel-1', title: 'PR reviewer' },
  workspace: { name: 'Alex’s shared workspace' },
  owner: { name: 'Alex' },
  agents: [{ name: 'claude-code', displayName: 'Claude Code', type: 'claude', online: true }],
  expiresAt: null,
  canPost: true,
  guest: { id: 'g-1', name: 'Maya' },
};
const MESSAGES = [
  { id: 'e1', type: 'workspace.message', source: 'human:alex@example.com', target: 'channel/channel-1', payload: { content: 'Review PR #18', sender_name: 'Alex' }, metadata: { share_seed: true }, timestamp: 1, visibility: 'channel' },
  { id: 'e2', type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1', payload: { content: 'Found one issue' }, metadata: { share_seed: true }, timestamp: 2, visibility: 'channel' },
  { id: 'e3', type: 'workspace.message', source: 'guest:g-1', target: 'channel/channel-1', payload: { content: 'Thanks!', sender_name: 'Maya' }, metadata: { guest: { id: 'g-1', name: 'Maya' } }, timestamp: 3, visibility: 'channel' },
];

function ok(data: unknown) {
  return new Response(JSON.stringify({ code: 0, message: 'ok', data }), { status: 200 });
}

/** Guests sign in to post (every jam): most tests read and post as a signed-in guest. */
const SIGNED_IN = { user: { email: 'maya@example.com' }, idToken: 'id-tok', loading: false, signIn: () => {} };
const SIGNED_OUT = { user: null, idToken: null, loading: false, signIn: () => {} };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  auth.value = { ...SIGNED_IN };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function serve(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
}

async function open(token = 'tok') {
  const params = Object.assign(Promise.resolve({ token }), { status: 'fulfilled', value: { token } });
  await act(async () => root.render(React.createElement(Suspense, { fallback: null }, React.createElement(SharedThreadPage, { params }))));
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

function urls(): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0]));
}

it('renders the thread for a guest without any workspace context', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  const text = host.textContent || '';
  expect(text).toContain('PR reviewer');
  expect(text).toContain('guestThread.seedDivider:{"owner":"Alex","agent":"Claude Code"}');
  expect(text).toContain('claude-code');
  expect(text).toContain('guestThread.agentBadge');
  expect(text).toContain('guestThread.you'); // the viewer's own guest message
  expect(text).toContain('guestThread.runsOn:{"agent":"claude-code","owner":"Alex"}');
  // "Ask Claude Code" is on by default with one agent.
  const chip = host.querySelector('[data-slot="toggle"]');
  expect(chip?.getAttribute('data-state')).toBe('on');
  // The stored session went along with the info request.
  const infoCall = fetchMock.mock.calls.find((call) => String(call[0]).endsWith('/v1/guest-links/public/tok'));
  expect((infoCall?.[1] as RequestInit).headers).toEqual({ 'X-Guest-Session': 'secret' });
  // Only this link's calls, and the signed-in person's own credits for the account row.
  for (const url of urls()) expect(url).toMatch(/^https:\/\/api\.test\/v1\/(guest-links\/public\/tok|jam\/credits$)/);
});

it.each([
  [404, 'not_found'],
  [410, 'expired'],
])('shows a final page for HTTP %s without retrying', async (status, state) => {
  serve(() => new Response(JSON.stringify({ code: status, message: 'x' }), { status }));
  await open();
  expect(host.querySelector(`[data-guest-link-state="${state}"]`)).not.toBeNull();
  const calls = fetchMock.mock.calls.length;
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  expect(fetchMock.mock.calls.length).toBe(calls);
  expect(urls().some((u) => /\/v1\/events|\/v1\/workspaces/.test(u))).toBe(false);
});

it('sends with the @agent prefix, the guest session and an idempotency key', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  serve((url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      return ok({ id: 'e9', type: 'workspace.message', source: 'guest:g-1', target: 'channel/channel-1', payload: { content: body.content, sender_name: 'Maya' }, metadata: { guest: INFO.guest }, timestamp: 9, visibility: 'channel' });
    }
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO);
  });
  await open();
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea, 'review https://github.com/example/repo/pull/42');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const post = fetchMock.mock.calls.find((call) => (call[1] as RequestInit | undefined)?.method === 'POST');
  expect(post?.[0]).toBe('https://api.test/v1/guest-links/public/tok/messages');
  const init = post?.[1] as RequestInit;
  expect((init.headers as Record<string, string>)['X-Guest-Session']).toBe('secret');
  const body = JSON.parse(String(init.body));
  expect(body.content).toBe('@claude-code review https://github.com/example/repo/pull/42');
  expect(typeof body.idempotency_key).toBe('string');
  expect(body.idempotency_key.length).toBeGreaterThan(8);
  expect(textarea.value).toBe('');
  // Reconciled: the stored event replaces the optimistic row, shown once.
  expect(host.querySelectorAll('[data-guest-message="e9"]').length).toBe(1);
  expect(host.querySelector('[data-guest-message^="optimistic-"]')).toBeNull();
});

function msg(id: string, timestamp: number, extra: Record<string, unknown> = {}) {
  return { id, type: 'workspace.message', source: 'human:alex@example.com', target: 'channel/channel-1', payload: { content: `message ${id}`, sender_name: 'Alex' }, metadata: {}, timestamp, visibility: 'channel', ...extra };
}

/** jsdom has no layout: give the list a height of 100px per message row. */
function fakeLayout() {
  const list = host.querySelector<HTMLDivElement>('[aria-live="polite"]')!;
  let top = 0;
  Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => list.querySelectorAll('[data-guest-message]').length * 100 });
  Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 300 });
  Object.defineProperty(list, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v; } });
  return list;
}

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

it('loads earlier messages on request, keeps the reading position, and keeps the excerpts together', async () => {
  const latest = [msg('l2', 200), msg('l3', 300)];
  const older = [
    msg('s1', 10, { metadata: { share_seed: true } }),
    msg('s2', 20, { source: 'openagents:claude-code', payload: { content: 'Found one issue' }, metadata: { share_seed: true } }),
    msg('l1', 100),
  ];
  serve((url) => {
    if (url.includes('before=')) return ok({ messages: older, hasMore: false });
    if (url.includes('/messages')) return ok({ messages: url.includes('after=') ? [] : latest, hasMore: !url.includes('after=') });
    return ok(INFO);
  });
  await open();
  expect(host.querySelector('[data-guest-load-earlier]')).not.toBeNull();
  expect(host.textContent).not.toContain('guestThread.seedDivider');
  const list = fakeLayout();
  list.scrollTop = 40;

  const loadButton = [...host.querySelectorAll('button')].find((b) => b.textContent === 'guestThread.loadEarlier')!;
  await act(async () => loadButton.click());
  await settle();

  const earlier = fetchMock.mock.calls.map((c) => String(c[0])).find((u) => u.includes('before='));
  expect(earlier).toBe('https://api.test/v1/guest-links/public/tok/messages?limit=100&before=l2');
  // 2 rows (200px) became 5 rows (500px): the same message stays in view.
  expect(list.scrollTop).toBe(500 - 200 + 40);
  // Everything is loaded: no button, no "more" note.
  expect(host.querySelector('[data-guest-load-earlier]')).toBeNull();
  // The excerpts sit together under their divider, above the live thread.
  const seedSection = [...host.querySelectorAll('section')].find((el) => el.textContent?.includes('guestThread.seedDivider') && !el.querySelector('section'))!;
  expect(seedSection.textContent).toContain('guestThread.seedDivider');
  expect([...seedSection.querySelectorAll('[data-guest-message]')].map((el) => el.getAttribute('data-guest-message'))).toEqual(['s1', 's2']);
  const order = [...host.querySelectorAll('[data-guest-message]')].map((el) => el.getAttribute('data-guest-message'));
  expect(order).toEqual(['s1', 's2', 'l1', 'l2', 'l3']);
});

it('keeps the button and offers a retry when loading earlier messages fails', async () => {
  serve((url) => {
    if (url.includes('before=')) return new Response(JSON.stringify({ code: 500, message: 'x' }), { status: 500 });
    if (url.includes('/messages')) return ok({ messages: url.includes('after=') ? [] : [msg('l2', 200)], hasMore: !url.includes('after=') });
    return ok(INFO);
  });
  await open();
  const loadButton = [...host.querySelectorAll('button')].find((b) => b.textContent === 'guestThread.loadEarlier')!;
  await act(async () => loadButton.click());
  await settle();
  expect(host.textContent).toContain('guestThread.loadEarlierFailed');
  expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'guestThread.loadEarlier')).toBe(true);
});

it('shows a send once when the poll returns it before the POST does', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  let sentKey = '';
  let sentContent = '';
  let finishPost!: () => void;
  const stored = () => ({ id: 'e9', type: 'workspace.message', source: 'human:guest-g-1@guest.invalid', target: 'channel/channel-1', payload: { content: sentContent, sender_name: 'Maya' }, metadata: { guest: INFO.guest, client_key: sentKey }, timestamp: 9, visibility: 'channel' });
  serve((url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      sentKey = body.idempotency_key; sentContent = body.content;
      return new Promise<Response>((resolve) => { finishPost = () => resolve(ok(stored())); });
    }
    if (url.includes('after=')) return ok({ messages: sentKey ? [stored()] : [], hasMore: false });
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO);
  });
  await open();
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea, 'hello there');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(host.querySelectorAll('[data-guest-message^="optimistic-"]').length).toBe(1);

  // The poll lands first and carries the send's key back as client_key.
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await settle();
  expect(host.querySelectorAll('[data-guest-message="e9"]').length).toBe(1);
  expect(host.querySelector('[data-guest-message^="optimistic-"]')).toBeNull();

  // Then the POST resolves: still one copy.
  await act(async () => finishPost());
  await settle();
  expect(host.querySelectorAll('[data-guest-message="e9"]').length).toBe(1);
  expect(host.querySelector('[data-guest-message^="optimistic-"]')).toBeNull();
  expect([...host.querySelectorAll('[data-guest-message]')].filter((el) => el.textContent?.includes('hello there')).length).toBe(1);
});

async function typeInto(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea, value);
    textarea.setSelectionRange(value.length, value.length);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('offers the thread agent when the guest types "@", and Enter picks it without sending', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  const textarea = host.querySelector('textarea')!;
  await typeInto(textarea, 'hey @cl');
  const option = [...host.querySelectorAll('[data-slot="item"]')].find((el) => el.textContent?.includes('claude-code'));
  expect(option).toBeTruthy();
  // The agent goes by its handle, so there's no separate "@handle" line.
  expect(option!.textContent).toContain('claude-code');
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(textarea.value).toBe('hey @claude-code ');
  expect(fetchMock.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === 'POST')).toBe(false);
  // Escape closes the picker.
  await typeInto(textarea, 'hey @claude-code @');
  expect([...host.querySelectorAll('[data-slot="item"]')].some((el) => el.textContent?.includes('collab.online'))).toBe(true);
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect([...host.querySelectorAll('[data-slot="item"]')].some((el) => el.textContent?.includes('collab.online'))).toBe(false);
});

it('copies an agent message from its Copy action', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  const agentRow = host.querySelector('[data-guest-message="e2"]')!;
  const copy = agentRow.querySelector<HTMLButtonElement>('[data-copy-message]')!;
  expect(copy).not.toBeNull();
  // People's messages have no Copy action, as in the workspace.
  expect(host.querySelector('[data-guest-message="e1"] [data-copy-message]')).toBeNull();
  await act(async () => { copy.click(); });
  expect(writeText).toHaveBeenCalledWith('Found one issue');
  expect(copy.textContent).toBe('common.copied');
});

it('shows who a live message went to, and the guest’s colour seed matches the workspace', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  const asked = { id: 'e4', type: 'workspace.message', source: 'guest:g-1', target: 'channel/channel-1', payload: { content: '@claude-code check #42', sender_name: 'Maya' }, metadata: { guest: { id: 'g-1', name: 'Maya' } }, timestamp: 4, visibility: 'channel' };
  serve((url) => (url.includes('/messages') ? ok({ messages: [...MESSAGES, asked], hasMore: false }) : ok(INFO)));
  await open();
  expect(host.querySelector('[data-guest-message="e3"] [data-message-audience="human"]')).not.toBeNull();
  expect(host.querySelector('[data-guest-message="e4"] [data-message-audience="agent"]')?.textContent).toContain('claude-code');
  // Excerpts carry no routing line.
  expect(host.querySelector('[data-guest-message="e1"] [data-message-audience]')).toBeNull();
  // The workspace seeds a guest's avatar with their posting address.
  const { humanColor } = await import('@/lib/human-color');
  const avatar = host.querySelector<HTMLElement>('[data-guest-message="e3"] [aria-hidden="true"][style]')!;
  const probe = document.createElement('span');
  probe.style.backgroundColor = humanColor('guest-g-1@guest.invalid');
  expect(avatar.style.backgroundColor).toBe(probe.style.backgroundColor);
});

const HELD = { id: 'e5', type: 'workspace.message', source: 'human:guest-g-1@guest.invalid', target: 'channel/channel-1', payload: { content: '@claude-code review #42', sender_name: 'Maya' }, metadata: { guest: { id: 'g-1', name: 'Maya' }, share_request: { id: 'r1', status: 'pending' } }, timestamp: 5, visibility: 'channel' };
const APPROVED_NOTICE = { id: 'e6', type: 'workspace.message.posted', source: 'system:share', target: 'channel/channel-1', payload: { content: 'Alex approved Maya’s request.', message_type: 'notice', sender_name: 'OpenAgents' }, metadata: { share_request_update: { id: 'r1', messageId: 'e5', status: 'approved' } }, timestamp: 6, visibility: 'channel' };
const RELEASED = { ...HELD, id: 'e7', timestamp: 7, metadata: { guest: { id: 'g-1', name: 'Maya' }, share_released_from: 'e5', share_request: { id: 'r1', status: 'approved' } } };

it('says a held request waits for the owner, then shows the decision and hides the re-post', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  let decided = false;
  serve((url) => {
    if (url.includes('after=')) return ok({ messages: decided ? [APPROVED_NOTICE, RELEASED] : [], hasMore: false });
    return url.includes('/messages') ? ok({ messages: [...MESSAGES, HELD], hasMore: false }) : ok({ ...INFO, approvalMode: 'owner' });
  });
  await open();
  const held = host.querySelector('[data-guest-message="e5"]')!;
  expect(held.querySelector('[data-share-request="pending"]')?.textContent).toBe('guestThread.waitingApproval:{"owner":"Alex"}');
  // No Approve/Decline for a guest.
  expect(host.querySelector('[data-share-decide]')).toBeNull();
  // The banner and the composer hint say requests wait for the owner.
  expect(host.textContent).toContain('guestThread.approvalNotice:{"agent":"claude-code","owner":"Alex"}');
  await typeInto(host.querySelector('textarea')!, 'check this');
  expect(host.querySelector('[data-composer-hint]')?.textContent).toBe('guestThread.askAgentHintApproval:{"agent":"claude-code","owner":"Alex"}');

  decided = true;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await settle();
  expect(host.querySelector('[data-share-notice="e6"]')?.textContent).toBe('Alex approved Maya’s request.');
  expect(held.querySelector('[data-share-request]')?.getAttribute('data-share-request')).toBe('approved');
  expect(host.querySelector('[data-guest-message="e7"]')).toBeNull();
});

it('shows the agent working when it is mentioned anywhere in the newest message, not while it waits for approval', async () => {
  const recent = (metadata: Record<string, unknown> = {}) => ({ id: 'e8', type: 'workspace.message', source: 'guest:g-1', target: 'channel/channel-1', payload: { content: 'thanks — @claude-code can you check #43?', sender_name: 'Maya' }, metadata: { guest: { id: 'g-1', name: 'Maya' }, ...metadata }, timestamp: Date.now(), visibility: 'channel' });
  serve((url) => (url.includes('/messages') ? ok({ messages: [...MESSAGES, recent()], hasMore: false }) : ok(INFO)));
  await open();
  expect(host.querySelector('.working-bubble')).not.toBeNull();
  expect(host.querySelector('[data-guest-message="e8"] [data-message-audience="agent"]')).not.toBeNull();
  await act(async () => root.unmount());
  root = createRoot(host);
  serve((url) => (url.includes('/messages') ? ok({ messages: [...MESSAGES, recent({ share_request: { id: 'r9', status: 'pending' } })], hasMore: false }) : ok({ ...INFO, approvalMode: 'owner' })));
  await open();
  expect(host.querySelector('.working-bubble')).toBeNull();
  // A notice that the message didn't reach the agent: nobody is working on it.
  await act(async () => root.unmount());
  root = createRoot(host);
  const blocked = { id: 'e9', type: 'workspace.message.posted', source: 'system:workspace', target: 'channel/channel-1', payload: { content: 'Your message was posted, but Claude Code can’t take requests from guests yet.', sender_type: 'system', sender_name: 'System' }, metadata: {}, timestamp: Date.now() + 60_000, visibility: 'channel' };
  serve((url) => (url.includes('/messages') ? ok({ messages: [...MESSAGES, recent(), blocked], hasMore: false }) : ok(INFO)));
  await open();
  expect(host.querySelector('[data-share-notice="e9"]')).not.toBeNull();
  expect(host.querySelector('.working-bubble')).toBeNull();
});

it('renders a message’s attachments with link-scoped bytes and opens them in the artifact panel', async () => {
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => `blob:${++n}`), revokeObjectURL: vi.fn() }));
  const withFiles = { id: 'e10', type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1',
    payload: { content: 'Here is the chart and the data.', attachments: [{ fileId: 'a1', filename: 'chart.png', contentType: 'image/png' }, { fileId: 'a2', filename: 'data.csv', contentType: 'text/csv' }] },
    metadata: {}, timestamp: 10, visibility: 'channel' };
  serve((url) => {
    if (url.endsWith('/files/a1')) return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } });
    if (url.endsWith('/files/a2')) return new Response('a,b\n1,2\n', { status: 200, headers: { 'Content-Type': 'text/csv' } });
    if (url.endsWith('/resources')) return ok({ files: [], browsers: [], routines: [] });
    return url.includes('/messages') ? ok({ messages: [...MESSAGES, withFiles], hasMore: false }) : ok(INFO);
  });
  await open();
  const row = host.querySelector('[data-guest-message="e10"]')!;
  expect(row.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/);
  expect(urls()).toContain('https://api.test/v1/guest-links/public/tok/files/a1');
  const chip = [...row.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'data.csv')!;
  await act(async () => { chip.click(); });
  await settle();
  const panel = host.querySelector('[data-share-artifact-panel]')!;
  expect(host.querySelector('[data-jam-open-name]')?.textContent).toBe('data.csv');
  expect(panel.querySelector('table')?.textContent).toContain('1');
  // No workspace calls, and no "Request revision" for a guest.
  expect(urls().some((u) => /\/v1\/(events|workspaces|files)\b/.test(u))).toBe(false);
});

it('turns asking off when the owner doesn’t let guests ask the agent', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  serve((url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      return ok({ id: 'e11', type: 'workspace.message', source: 'guest:g-1', target: 'channel/channel-1', payload: { content: body.content, sender_name: 'Maya' }, metadata: { guest: INFO.guest }, timestamp: 11, visibility: 'channel' });
    }
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, approvalMode: 'off' });
  });
  await open();
  const chip = host.querySelector('[data-slot="toggle"]')!;
  expect(chip.getAttribute('data-state')).toBe('off');
  expect(chip.getAttribute('aria-disabled')).toBe('true');
  await act(async () => { (chip as HTMLElement).click(); });
  expect(chip.getAttribute('data-state')).toBe('off');
  expect(host.querySelector('[data-ask-blocked-note]')?.textContent).toBe('guestThread.askDisabled:{"owner":"Alex","agent":"claude-code"}');
  expect(host.textContent).toContain('guestThread.agentOffNotice:{"agent":"claude-code","owner":"Alex"}');
  const textarea = host.querySelector('textarea')!;
  expect(textarea.getAttribute('placeholder')).toBe('guestThread.placeholderComment');
  await typeInto(textarea, 'nice @cl');
  expect(host.querySelector('[data-slot="item"]')).toBeNull();
  await typeInto(textarea, 'nice work');
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  const post = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST')!;
  expect(JSON.parse(String((post[1] as RequestInit).body)).content).toBe('nice work');
});

it('switches a removed guest to read-only and remembers it', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  serve((url, init) => {
    if (init?.method === 'POST') return new Response(JSON.stringify({ code: 403, message: 'The owner removed you from this conversation. You can still read it.' }), { status: 403 });
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO);
  });
  await open();
  const textarea = host.querySelector('textarea')!;
  await typeInto(textarea, 'hello');
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(host.querySelector('[data-guest-removed-notice]')?.textContent).toBe('guestThread.removedNotice');
  expect(host.querySelector('textarea')).toBeNull();
  expect(host.querySelector('[data-guest-message^="optimistic-"]')?.textContent).toContain('guestThread.removedNotice');
  expect(localStorage.getItem('oa-guest-removed:tok')).toBe('1');
});

it('picks up a link made read-only when it re-reads the link info', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let canPost = true;
    serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, canPost })));
    await open();
    expect(host.querySelector('textarea')).not.toBeNull();
    canPost = false;
    await act(async () => { vi.advanceTimersByTime(30000); });
    await settle();
    expect(host.querySelector('textarea')).toBeNull();
    expect(host.textContent).toContain('guestThread.readOnlyNotice');
  } finally {
    vi.useRealTimers();
  }
});

const PIN_RESOURCES = { files: [{ id: 'f-md', name: 'notes.md', path: 'notes.md', contentType: 'text/markdown', size: 10, createdAt: null, uploadedBy: 'openagents:claude-code' }], browsers: [], routines: [] };
function pinServer(pinned: unknown = { kind: 'file', id: 'f-md' }) {
  return (url: string) => {
    if (url.endsWith('/resources')) return ok(PIN_RESOURCES);
    if (url.includes('/files/')) return new Response('# Notes', { status: 200, headers: { 'Content-Type': 'text/markdown' } });
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, pinnedArtifact: pinned });
  };
}

it('opens the artifact the owner is showing, and remembers when the guest closes it', async () => {
  sessionStorage.clear();
  serve(pinServer());
  await open();
  expect(host.querySelector('[data-jam-work]')?.textContent).toContain('notes.md');
  // Guests can't change what guests see.
  expect(host.querySelector('[data-guests-see]')).toBeNull();
  await act(async () => { (host.querySelector('[data-share-viewer-close]') as HTMLElement).click(); });
  expect(host.querySelector('[data-share-artifact-panel]')).toBeNull();
  expect(sessionStorage.getItem('oa-share-pin-closed:tok')).toBe('1');
  await act(async () => root.unmount());
  root = createRoot(host);
  await open();
  expect(host.querySelector('[data-share-artifact-panel]')).toBeNull();
  sessionStorage.clear();
});

it('turns a file named in a message into a link that opens the jam’s copy', async () => {
  sessionStorage.clear();
  const intro = { id: 'e4', type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1', payload: { content: 'See `notes.md` and `missing.md`' }, metadata: { share_seed: true, share_seed_kind: 'intro' }, timestamp: 4, visibility: 'channel' };
  serve((url) => {
    if (url.endsWith('/resources')) return ok(PIN_RESOURCES);
    if (url.includes('/files/')) return new Response('# Notes', { status: 200, headers: { 'Content-Type': 'text/markdown' } });
    return url.includes('/messages') ? ok({ messages: [...MESSAGES, intro], hasMore: false }) : ok(INFO);
  });
  await open();
  // The opening message is in the cover that opens the conversation, above the shared history.
  const marker = host.querySelector('[data-jam-start]')!;
  expect(host.querySelector('[data-jam-cover] [data-file-ref="notes.md"]')).not.toBeNull();
  expect(marker.compareDocumentPosition(host.querySelector('[data-file-ref="notes.md"]')!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  // Only files the jam has become links.
  expect(host.querySelector('[data-file-ref="missing.md"]')).toBeNull();
  await act(async () => { (host.querySelector('[data-share-viewer-close]') as HTMLElement).click(); });
  expect(host.querySelector('[data-share-artifact-panel]')).toBeNull();
  await act(async () => { (host.querySelector('[data-file-ref="notes.md"]') as HTMLElement).click(); });
  expect(host.querySelector('[data-jam-work]')?.textContent).toContain('notes.md');
});

it('shows the workspace’s notice about a message as a small system line, not a message from “System”', async () => {
  const notice = { id: 'e9', type: 'workspace.message.posted', source: 'system:workspace', target: 'channel/channel-1', payload: { content: 'Your message was posted, but Claude hasn’t connected yet.', sender_type: 'system', sender_name: 'System', message_type: 'chat' }, metadata: {}, timestamp: 9, visibility: 'channel' };
  serve((url) => (url.includes('/messages') ? ok({ messages: [...MESSAGES, notice], hasMore: false }) : ok(INFO)));
  await open();
  const line = host.querySelector('[data-share-notice="e9"]');
  expect(line?.textContent).toContain('hasn’t connected yet');
});

it('stays at the newest message when the layout shifts after loading (the shelf arriving above)', async () => {
  const callbacks: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { callbacks.push(cb); } observe() {} disconnect() {} });
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  const list = host.querySelector('[aria-live="polite"][aria-relevant="additions"]') as HTMLElement;
  Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 2400 });
  list.scrollTop = 0;
  await act(async () => { callbacks.forEach((cb) => cb()); });
  expect(list.scrollTop).toBe(2400);
  // Once the reader scrolls up, a layout shift leaves them where they are.
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 500 });
  list.scrollTop = 100;
  await act(async () => { list.dispatchEvent(new Event('scroll')); });
  Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 2600 });
  await act(async () => { callbacks.forEach((cb) => cb()); });
  expect(list.scrollTop).toBe(100);
});

it('opens the file whose path is named before one that only shares its name', async () => {
  const files = [
    { id: 'f-nested', name: 'report.md', path: 'docs/report.md', contentType: 'text/markdown', size: 10, createdAt: null, uploadedBy: 'openagents:claude-code' },
    { id: 'f-top', name: 'report.md', path: 'report.md', contentType: 'text/markdown', size: 10, createdAt: null, uploadedBy: 'openagents:claude-code' },
  ];
  const intro = { id: 'e4', type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1', payload: { content: 'See `report.md`' }, metadata: { share_seed: true, share_seed_kind: 'intro' }, timestamp: 4, visibility: 'channel' };
  const opened: string[] = [];
  serve((url) => {
    if (url.endsWith('/resources')) return ok({ files, browsers: [], routines: [] });
    if (url.includes('/files/')) { opened.push(url); return new Response('# Notes', { status: 200, headers: { 'Content-Type': 'text/markdown' } }); }
    return url.includes('/messages') ? ok({ messages: [...MESSAGES, intro], hasMore: false }) : ok({ ...INFO, leadOff: true });
  });
  await open();
  await act(async () => { (host.querySelector('[data-file-ref="report.md"]') as HTMLElement).click(); });
  await settle();
  expect(opened.some((u) => u.includes('f-top'))).toBe(true);
  expect(opened.some((u) => u.includes('f-nested'))).toBe(false);
});

it('treats the names of people in the jam as mentions, and the reader’s own name as theirs', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, guest: { id: 'g-1', name: 'Maya' } })));
  await open();
  const md = host.querySelector('[data-testid="markdown"]')!;
  expect(md.getAttribute('data-human-names')?.split(',').sort()).toEqual(['Alex', 'Maya']);
  expect(md.getAttribute('data-self')).toBe('Maya');
});

it('tells guests whose computer the agent runs on', async () => {
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  expect(host.querySelector('[data-agent-row="claude-code"] [data-agent-place]')?.textContent).toBe('jamAgents.runsOnComputer:{"name":"Alex"}');
});

it('shows who is here in the header, with a way to bring someone in', async () => {
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  const crowd = host.querySelector('[data-jam-header] [data-jam-crowd]')!;
  expect(crowd.querySelector('[data-jam-crowd-faces]')!.children.length).toBeGreaterThan(0);
  expect(crowd.querySelector('[data-jam-crowd-add]')).not.toBeNull();
  // The pictures open the list of everyone here.
  await act(async () => { (crowd.querySelector('[data-jam-crowd-faces]') as HTMLElement).click(); });
  expect(host.querySelector('[data-jam-tab="people"]')?.getAttribute('aria-selected')).toBe('true');
});

it('lets a guest invite people by copying the link, but not on an invite-only jam', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  const invite = host.querySelector('[data-invite-people]') as HTMLElement;
  expect(invite.textContent).toBe('jamAgents.invitePeople');
  await act(async () => { invite.click(); });
  expect(writeText).toHaveBeenCalledWith(`${window.location.origin}${window.location.pathname}`);
  expect(host.querySelector('[data-invite-people]')?.textContent).toBe('jamAgents.inviteLinkCopied');
  await act(async () => root.unmount());
  root = createRoot(host);
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, access: 'invited' })));
  await open();
  expect(host.querySelector('[data-invite-people]')).toBeNull();
});

it('keeps a message sent to a busy agent out of the thread, in the queue, until the agent starts on it', async () => {
  const ev = (id: string, source: string, content: string, extra: Record<string, unknown> = {}, ts = 10) => ({ id, type: 'workspace.message', source, target: 'channel/channel-1', payload: { content, message_type: 'chat', ...((extra.payload as object) || {}) }, metadata: (extra.metadata as object) || {}, timestamp: ts, visibility: 'channel' });
  const owner = ev('a1', 'human:owner', '@claude-code restyle the tabs', { metadata: { share_owner: true } }, 10);
  const step = ev('a2', 'openagents:claude-code', 'Reading the page', { payload: { message_type: 'status' } }, 11);
  const cherie = ev('a3', 'guest:g-2', '@claude-code sync the groups to the sheet', { payload: { sender_name: 'Cherie' }, metadata: { guest: { id: 'g-2', name: 'Cherie' } } }, 12);
  const queued = ev('a4', 'openagents:claude-code', 'message queued — will process after current task', { payload: { message_type: 'status' }, metadata: { queue_id: 'q-1', queued_message: '@claude-code sync the groups to the sheet' } }, 13);
  const reply = ev('a5', 'openagents:claude-code', 'The tabs are restyled.', {}, 14);
  let thread = [...MESSAGES, owner, step, cherie, queued, reply];
  serve((url) => (url.includes('/messages') ? ok({ messages: thread, hasMore: false }) : ok(INFO)));
  await open();
  // Waiting: not in the thread, listed in the queue above the composer.
  expect(host.querySelector('[data-guest-message="a3"]')).toBeNull();
  expect(host.querySelector('[data-jam-queued="a3"]')?.textContent).toContain('Cherie');
  expect(host.querySelector('[data-jam-queue]')?.textContent).toContain('guestThread.queueHint:{"agent":"claude-code"}');
  // The agent starts on it: it leaves the queue and shows after the reply to the first task.
  await act(async () => root.unmount());
  root = createRoot(host);
  const started = ev('a6', 'openagents:claude-code', 'processing queued message', { payload: { message_type: 'status' }, metadata: { queue_id: 'q-1', queue_status: 'processed' } }, 15);
  thread = [...MESSAGES, owner, step, cherie, queued, reply, started];
  await open();
  expect(host.querySelector('[data-jam-queue]')).toBeNull();
  const shown = host.querySelector('[data-guest-message="a3"]')!;
  expect(host.querySelector('[data-guest-message="a5"]')!.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('turning Ask off is for one message: the next one asks the only agent again', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  const posts: string[] = [];
  serve((url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)); posts.push(body.content);
      return ok({ id: `p${posts.length}`, type: 'workspace.message', source: 'guest:g-1', target: 'channel/channel-1', payload: { content: body.content, sender_name: 'Maya' }, metadata: { guest: { id: 'g-1', name: 'Maya' }, client_key: body.idempotency_key }, timestamp: 50 + posts.length, visibility: 'channel' });
    }
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, guest: { id: 'g-1', name: 'Maya' } });
  });
  await open();
  const textarea = host.querySelector('textarea')!;
  const chip = () => host.querySelector('button[aria-pressed]') as HTMLButtonElement;
  expect(chip().getAttribute('aria-pressed')).toBe('true');
  await act(async () => { chip().click(); });
  expect(chip().getAttribute('aria-pressed')).toBe('false');
  await typeInto(textarea, 'just a comment');
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(chip().getAttribute('aria-pressed')).toBe('true');
  await typeInto(textarea, 'please change the title');
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(posts).toEqual(['just a comment', '@claude-code please change the title']);
});

const LEAD_FILES = [
  { id: 'f-md', name: 'notes.md', path: 'notes.md', contentType: 'text/markdown', size: 10, createdAt: '2026-12-01T10:00:00Z', uploadedBy: 'openagents:claude-code' },
  { id: 'f-game', name: 'game.html', path: 'game.html', contentType: 'text/html', size: 40, createdAt: '2026-12-01T09:00:00Z', uploadedBy: 'openagents:claude-code' },
];
function leadServer(info: Record<string, unknown> = {}, files: () => unknown[] = () => LEAD_FILES) {
  return (url: string) => {
    if (url.endsWith('/resources')) return ok({ files: files(), browsers: [], routines: [] });
    if (url.includes('/files/')) return new Response('<h1>Game</h1>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, ...info });
  };
}

it('opens the jam’s main artifact by itself when the owner is showing none: the page before the document', async () => {
  sessionStorage.clear();
  serve(leadServer());
  await open();
  expect(host.querySelector('[data-jam-work]')?.textContent).toContain('game.html');
  // Closed by this visitor: it stays closed when they come back.
  await act(async () => { (host.querySelector('[data-share-viewer-close]') as HTMLElement).click(); });
  await act(async () => root.unmount());
  root = createRoot(host);
  await open();
  expect(host.querySelector('[data-share-artifact-panel]')).toBeNull();
  sessionStorage.clear();
});

it('opens nothing by itself once the owner chose not to show guests anything', async () => {
  sessionStorage.clear();
  serve(leadServer({ leadOff: true }));
  await open();
  expect(host.querySelector('[data-share-artifact-panel]')).toBeNull();
});

it('on a phone lists the jam’s main artifact in the Artifacts row instead of opening it', async () => {
  sessionStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  serve(leadServer());
  await open();
  expect(host.querySelector('[data-share-artifact-panel]')).toBeNull();
  // No strip for it: the strip is for what the owner chose to show.
  expect(host.querySelector('[data-pin-banner]')).toBeNull();
  expect([...host.querySelectorAll('[data-jam-artifact-chip]')].some((el) => el.textContent?.includes('game.html'))).toBe(true);
});

it('on a phone offers the owner’s artifact in a banner instead of opening it', async () => {
  sessionStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  serve(pinServer());
  await open();
  expect(host.querySelector('[data-share-artifact-panel]')).toBeNull();
  expect(host.querySelector('[data-pin-banner]')?.textContent).toContain('guestThread.ownerShowing:{"owner":"Alex","name":"notes.md"}');
});

it('on a phone lists the artifacts in a row over the conversation and opens one in a sheet', async () => {
  sessionStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  serve(pinServer(null));
  await open();
  // The rows are part of the conversation panel; nothing is open beside it.
  expect(host.querySelector('[data-jam-work]')).toBeNull();
  const chip = host.querySelector('[data-jam-panel] [data-share-resources] [data-jam-artifact-chip]') as HTMLElement;
  expect(chip.textContent).toContain('notes.md');
  expect(document.querySelector('[data-share-viewer]')).toBeNull();
  await act(async () => { chip.click(); });
  await settle();
  expect(document.querySelector('[data-share-viewer="file"]')?.textContent).toContain('notes.md');
});

it('on a phone opens on the page of notes, a tab of its own, with no row of note chips', async () => {
  sessionStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const topic = (id: string, title: string, body: string, ts: number) => ({ id, type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1',
    payload: { content: `## ${title}\n\n${body}` }, metadata: { share_seed: true, share_seed_kind: 'topic' }, timestamp: ts, visibility: 'channel' });
  serve((url) => {
    if (url.includes('/resources')) return ok({ files: [], browsers: [], routines: [] });
    return url.includes('/messages') ? ok({ messages: [topic('t1', 'Winter hours', 'Open **8am to 2pm**.', 1), topic('t2', 'Prices', 'In prices.json.', 2)], hasMore: false }) : ok(INFO);
  });
  await open();
  await settle();
  expect(host.querySelector('[data-jam-tab="notes"]')?.getAttribute('aria-selected')).toBe('true');
  expect(host.querySelectorAll('[data-jam-notes-panel] [data-jam-note-section]').length).toBe(2);
  expect(host.querySelector('[data-share-topic]')).toBeNull();
  // The conversation is one tab away.
  await act(async () => { (host.querySelector('[data-jam-tab="chat"]') as HTMLElement).click(); });
  expect(host.querySelector('[data-jam-tab="chat"]')?.getAttribute('aria-selected')).toBe('true');
  expect(host.querySelector('[data-jam-notes-panel]')?.hasAttribute('hidden')).toBe(true);
});

it('shows the owner’s preview read-only: no session, no name prompt, nothing posts', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  const params = Object.assign(Promise.resolve({ token: 'tok' }), { status: 'fulfilled', value: { token: 'tok' } });
  const searchParams = Object.assign(Promise.resolve({ preview: '1' }), { status: 'fulfilled', value: { preview: '1' } });
  await act(async () => root.render(React.createElement(Suspense, { fallback: null }, React.createElement(SharedThreadPage, { params, searchParams }))));
  await settle();
  const infoCall = fetchMock.mock.calls.find((call) => String(call[0]).endsWith('/v1/guest-links/public/tok'));
  expect((infoCall?.[1] as RequestInit).headers).toBeUndefined();
  expect(host.querySelector('[data-guest-preview]')?.textContent).toContain('guestThread.previewBar');
  expect(host.querySelector('[data-fork-open]')).toBeNull();
  // The composer is shown but inert.
  expect(host.querySelector('[data-guest-preview] [aria-hidden="true"] textarea')).not.toBeNull();
  expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === 'POST')).toBe(false);
  expect(localStorage.getItem('oa-guest-session:tok')).toBe('secret');
});

function failWith(status: number, data: unknown, message = 'no') {
  return new Response(JSON.stringify({ code: status, message, data }), { status });
}

it('asks a signed-out visitor of an invite-only jam to sign in', async () => {
  serve(() => failWith(401, { access: 'invited' }));
  await open();
  expect(host.querySelector('[data-guest-link-state="invite_signin"]')?.textContent).toContain('guestThread.inviteOnlyTitle');
  expect(host.querySelector('[data-invite-sign-in]')).not.toBeNull();
});

it('tells a signed-in visitor who isn’t invited which account was checked', async () => {
  auth.value = { ...auth.value, user: { email: 'sam@example.com' }, idToken: 'id-tok' };
  try {
    // Without credentials the jam asks to sign in; with them, it checks the account.
    serve((_url, init) => (((init?.headers || {}) as Record<string, string>).Authorization
      ? failWith(403, { access: 'invited', email: 'sam@example.com' })
      : failWith(401, { access: 'invited' })));
    await open();
    expect(host.querySelector('[data-guest-link-state="invite_denied"]')?.textContent).toContain('guestThread.inviteDeniedTitle:{"email":"sam@example.com"}');
    expect(host.querySelector('[data-invite-switch]')).not.toBeNull();
    // Asked first without credentials, then as the signed-in account.
    expect(((fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
    const last = fetchMock.mock.calls.at(-1)!;
    expect(((last[1] as RequestInit).headers as Record<string, string>).Authorization).toBe('Bearer id-tok');
  } finally {
    auth.value = { ...auth.value, user: null, idToken: null };
  }
});

it('lets an invited, signed-in guest in with their account: bearer on every call, no name prompt', async () => {
  auth.value = { ...auth.value, user: { email: 'maya@example.com' }, idToken: 'id-tok' };
  try {
    serve((url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return ok({ id: 'e20', type: 'workspace.message', source: 'human:guest-g-7@guest.invalid', target: 'channel/channel-1', payload: { content: body.content, sender_name: 'maya' }, metadata: { guest: { id: 'g-7', name: 'maya' }, client_key: body.idempotency_key }, timestamp: 20, visibility: 'channel' });
      }
      if (url.endsWith('/resources')) return ok({ files: [], browsers: [], routines: [] });
      return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, access: 'invited', guest: null });
    });
    await open();
    expect(host.querySelector('[data-invite-only-badge]')?.textContent).toBe('guestThread.inviteOnlyBadge');
    const textarea = host.querySelector('textarea')!;
    await typeInto(textarea, 'hello');
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await settle();
    // No name prompt: the account is the identity.
    expect(host.textContent).not.toContain('guestThread.nameTitle');
    const post = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST')!;
    const headers = (post[1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer id-tok');
    expect(headers['X-Guest-Session']).toBeUndefined();
    // Once the jam says it's invite-only, every call carries the account.
    for (const call of fetchMock.mock.calls.slice(1)) {
      expect([String(call[0]), ((call[1] as RequestInit).headers as Record<string, string> | undefined)?.Authorization]).toEqual([String(call[0]), 'Bearer id-tok']);
    }
    expect(host.querySelector('[data-guest-message="e20"]')?.textContent).toContain('guestThread.you');
  } finally {
    auth.value = { ...auth.value, user: null, idToken: null };
  }
});

it('a signed-in jam lets anyone read, then asks for a sign-in (not a name) at the first post, keeping the message', async () => {
  const { goToCentralLogin } = await import('@/lib/auth-redirects');
  vi.mocked(goToCentralLogin).mockClear();
  sessionStorage.clear();
  auth.value = { ...SIGNED_OUT };
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, access: 'signed_in', guest: null })));
  await open();
  expect(host.textContent).toContain('Found one issue');
  const textarea = host.querySelector('textarea')!;
  await typeInto(textarea, 'can you review #43?');
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(document.querySelector('[data-guest-sign-in]')).not.toBeNull();
  expect(document.body.textContent).not.toContain('guestThread.nameTitle');
  expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === 'POST')).toBe(false);
  await act(async () => { (document.querySelector('[data-guest-sign-in-button]') as HTMLElement).click(); });
  expect(goToCentralLogin).toHaveBeenCalledTimes(1);
  // A new visitor is asked to sign up; signing in is the smaller option next to it.
  expect((document.querySelector('[data-guest-sign-in-button]') as HTMLElement).getAttribute('data-guest-sign-in-button')).toBe('signup');
  expect(vi.mocked(goToCentralLogin).mock.calls[0][1]).toEqual({ signUp: true });
  await act(async () => { (document.querySelector('[data-guest-sign-in-other]') as HTMLElement).click(); });
  expect(vi.mocked(goToCentralLogin).mock.calls[1][1]).toEqual({ signUp: false });
  expect(sessionStorage.getItem('oa-jam-draft:channel-1')).toBe('can you review #43?');
  // Back from signing in: the message is still in the composer.
  await act(async () => root.unmount());
  root = createRoot(host);
  await open();
  expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('can you review #43?');
});

it('a signed-in jam posts as the signed-in account, with no name prompt', async () => {
  auth.value = { ...auth.value, user: { email: 'maya@example.com' }, idToken: 'id-tok' };
  try {
    serve((url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return ok({ id: 'e21', type: 'workspace.message', source: 'human:guest-g-8@guest.invalid', target: 'channel/channel-1', payload: { content: body.content, sender_name: 'Maya' }, metadata: { guest: { id: 'g-8', name: 'Maya' }, client_key: body.idempotency_key }, timestamp: 21, visibility: 'channel' });
      }
      if (url.endsWith('/resources')) return ok({ files: [], browsers: [], routines: [] });
      return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, access: 'signed_in', guest: null });
    });
    await open();
    const textarea = host.querySelector('textarea')!;
    await typeInto(textarea, 'hello');
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await settle();
    expect(document.querySelector('[data-guest-sign-in]')).toBeNull();
    expect(document.body.textContent).not.toContain('guestThread.nameTitle');
    const post = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST')!;
    expect(((post[1] as RequestInit).headers as Record<string, string>).Authorization).toBe('Bearer id-tok');
  } finally {
    auth.value = { ...auth.value, user: null, idToken: null };
  }
});

it('asks a signed-out guest on an open link to sign in (not for a name) at the first post', async () => {
  auth.value = { ...SIGNED_OUT };
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, access: 'link', guest: null })));
  await open();
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'hello');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(document.querySelector('[data-guest-sign-in]')).not.toBeNull();
  expect(fetchMock.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === 'POST')).toBe(false);
});

const AGENT_COMMANDS = ['npm i -g @openagents-org/agent-launcher', 'agn create mine --path ~/mine', 'agn connect mine gtok-once'];
function agentServer(extra?: (url: string, init?: RequestInit) => Response | null, info: Record<string, unknown> = {}) {
  return (url: string, init?: RequestInit) => {
    const hit = extra?.(url, init);
    if (hit) return hit;
    if (url.endsWith('/resources')) return ok({ files: [], browsers: [], routines: [] });
    return url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok({ ...INFO, allowGuestAgents: true, ...info });
  };
}
async function typeName(value: string) {
  const input = document.querySelector('[data-add-agent-name]') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('offers guests "Add agent" only when the owner allows it', async () => {
  serve(agentServer(undefined, { allowGuestAgents: false }));
  await open();
  expect(host.querySelector('[data-add-agent-button]')).toBeNull();
});

it('asks a signed-out guest to sign in before adding an agent', async () => {
  auth.value = { ...SIGNED_OUT };
  serve(agentServer());
  await open();
  await act(async () => { (host.querySelector('[data-add-agent-button]') as HTMLElement).click(); });
  await settle();
  expect(document.querySelector('[data-guest-sign-in]')).not.toBeNull();
  expect(document.querySelector('[data-add-agent-dialog]')).toBeNull();
});

it('opens the pairing-code panel for a named guest: one sentence, no form', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  const asked: Array<Record<string, string>> = [];
  serve(agentServer((url, init) => {
    if (url.endsWith('/agent-codes') && init?.method === 'POST') {
      asked.push(init.headers as Record<string, string>);
      return ok({ code: 'K7M2Q-9XWPA', url: 'https://api.test/v1/jam/connect/K7M2Q-9XWPA', expiresInSeconds: 900 });
    }
    return null;
  }));
  await open();
  await act(async () => { (host.querySelector('[data-add-agent-button]') as HTMLElement).click(); });
  await settle();
  expect(document.querySelector('[data-connect-agent-dialog]')?.getAttribute('data-connect-agent-dialog')).toBe('guest');
  expect(asked[0]['X-Guest-Session']).toBe('secret');
  expect(document.querySelector('[data-connect-agent-code]')?.textContent).toBe('K7M2Q-9XWPA');
  expect(document.querySelector('[data-connect-agent-sentence]')?.textContent).toContain('https://api.test/v1/jam/connect/K7M2Q-9XWPA');
  expect(document.querySelector('[data-add-agent-dialog]')).toBeNull();
});

it('lets a named guest set an agent up by hand, shows the one-time commands, and says when a name is taken', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  let taken = true;
  const posts: Array<{ body: unknown; headers: Record<string, string> }> = [];
  serve(agentServer((url, init) => {
    if (url.endsWith('/agents') && init?.method === 'POST') {
      posts.push({ body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
      if (taken) { taken = false; return new Response(JSON.stringify({ code: 409, message: 'taken' }), { status: 409 }); }
      return ok({ agent: { name: 'mine', type: 'claude', broughtBy: 'Maya', mine: true }, token: 'gtok-once', commands: AGENT_COMMANDS });
    }
    return null;
  }));
  await open();
  await act(async () => { (host.querySelector('[data-add-agent-button]') as HTMLElement).click(); });
  await settle();
  await act(async () => { (document.querySelector('[data-connect-agent-manual]') as HTMLElement).click(); });
  await settle();
  expect(document.querySelector('[data-add-agent-explain]')?.textContent).toBe('jamAgents.guestExplain');
  await typeName('mine');
  await act(async () => { (document.querySelector('[data-add-agent-submit]') as HTMLElement).click(); });
  await settle();
  expect(document.querySelector('[data-add-agent-error]')?.textContent).toBe('jamAgents.nameTaken:{"name":"mine"}');
  await act(async () => { (document.querySelector('[data-add-agent-submit]') as HTMLElement).click(); });
  await settle();
  expect(posts.map((p) => p.body)).toEqual([{ name: 'mine', type: 'claude' }, { name: 'mine', type: 'claude' }]);
  expect(posts[0].headers['X-Guest-Session']).toBe('secret');
  expect(document.querySelector('[data-add-agent-commands]')?.textContent).toBe(AGENT_COMMANDS.join('\n'));
  expect(document.querySelector('[data-add-agent-token-once]')?.textContent).toBe('jamAgents.tokenOnce');
});

it('shows who brought an agent and lets a guest remove only their own', async () => {
  localStorage.setItem('oa-guest-session:tok', 'secret');
  const deletes: string[] = [];
  serve(agentServer((url, init) => {
    if (url.includes('/agents/') && init?.method === 'DELETE') { deletes.push(url); return ok({ name: 'mine', removed: true }); }
    return null;
  }, { agents: [
    ...INFO.agents,
    { name: 'mine', displayName: 'mine', type: 'claude', online: true, broughtBy: 'Maya', mine: true },
    { name: 'sams-bot', displayName: 'sams-bot', type: 'codex', online: false, broughtBy: 'Sam', mine: false },
  ] }));
  await open();
  expect(host.querySelector('[data-agent-row="sams-bot"] [data-agent-brought-by]')?.textContent).toBe('jamAgents.broughtBy:{"name":"Sam"}');
  expect(host.querySelector('[data-agent-row="sams-bot"] [data-agent-remove]')).toBeNull();
  expect(host.querySelector('[data-agent-row="claude-code"] [data-agent-remove]')).toBeNull();
  await act(async () => { (host.querySelector('[data-agent-row="mine"] [data-agent-remove]') as HTMLElement).click(); });
  await act(async () => { (host.querySelector('[data-agent-remove-confirm="mine"]') as HTMLElement).click(); });
  await settle();
  expect(deletes).toEqual(['https://api.test/v1/guest-links/public/tok/agents/mine']);
});

// ── Cloud copies ──

const COPY = { name: 'pr-reviewer', displayName: 'pr-reviewer', type: 'cloud:jam-copy', online: true, acceptsGuests: true, cloud: true, copyStatus: 'ready' };
const copyInfo = (agent: Record<string, unknown> = {}) => ({ ...INFO, agents: [{ ...COPY, ...agent }] });
const CREDITS = { available: true, trialMicros: 19_980_000, balanceMicros: 0, trialGranted: true, free: false, topUpUrl: 'https://acenta.ai/dashboard#balance', pricesPerMillion: null };

function serveCopy(info: unknown, messages: unknown[], credits: (() => Response) | null = () => ok(CREDITS)) {
  serve((url) => {
    if (url.endsWith('/v1/jam/credits')) return credits ? credits() : new Response('{}', { status: 500 });
    return url.includes('/messages') ? ok({ messages, hasMore: false }) : ok(info);
  });
}

it('shows a cloud copy as a cloud copy that is always on, with what the asker has left', async () => {
  serveCopy(copyInfo(), MESSAGES.slice(0, 1));
  await open();
  const banner = host.querySelector('[data-agent-status]')!;
  expect(banner.getAttribute('data-agent-status')).toBe('ok');
  expect(banner.getAttribute('data-copy-state')).toBe('ready');
  expect(banner.textContent).toContain('jamCopy.bannerReady:{"agent":"pr-reviewer","owner":"Alex"}');
  expect(host.textContent).not.toContain('guestThread.runsOn');
  expect(host.querySelector('[data-agent-place="cloud"]')?.textContent).toContain('jamCopy.label');
  // The session it was shared from isn't called a "Cloud copy session".
  expect(host.textContent).toContain('guestThread.seedDividerNoAgent:{"owner":"Alex"}');
  const line = host.querySelector('[data-copy-credits]')!;
  expect(line.getAttribute('data-copy-credits')).toBe('amount');
  expect(line.textContent).toContain('jamCopy.creditsLine:{"agent":"pr-reviewer"}');
  expect(line.textContent).toContain('jamCopy.creditsLeft:{"amount":"$19.98"}');
  const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/v1/jam/credits'))!;
  expect((call[1] as RequestInit).headers).toEqual({ Authorization: 'Bearer id-tok' });
});

it.each([
  ['waiting_for_pack', 'jamCopy.bannerSettingUp', 'jamCopy.stateSettingUp'],
  ['checking', 'jamCopy.bannerSettingUp', 'jamCopy.stateSettingUp'],
  ['failed', 'jamCopy.bannerFailedGuest', 'jamCopy.stateFailed'],
  ['off', 'jamCopy.bannerOffGuest', 'jamCopy.stateOff'],
])('says what a cloud copy that is %s is doing instead of calling it offline', async (copyStatus, bannerKey, stateKey) => {
  serveCopy(copyInfo({ online: false, copyStatus }), []);
  await open();
  const banner = host.querySelector('[data-agent-status]')!;
  expect(banner.getAttribute('data-agent-status')).toBe('warning');
  expect(banner.textContent).toContain(bannerKey);
  expect(host.querySelector('[data-agent-offline]')?.textContent).toBe(stateKey);
  const text = host.textContent || '';
  expect(text).not.toContain('guestThread.offlineNotice');
  expect(text).not.toContain('guestThread.offline');
  expect(host.querySelector('[data-start-agent-help]')).toBeNull();
});

it('does not charge-warn an account that is free, and says so', async () => {
  serveCopy(copyInfo(), [], () => ok({ ...CREDITS, free: true }));
  await open();
  const line = host.querySelector('[data-copy-credits]')!;
  expect(line.getAttribute('data-copy-credits')).toBe('free');
  expect(line.textContent).toContain('jamCopy.creditsFree');
  expect(line.textContent).not.toContain('$');
});

it('tells someone out of credits where to add them', async () => {
  serveCopy(copyInfo(), [], () => ok({ ...CREDITS, trialMicros: 0, balanceMicros: 0 }));
  await open();
  const line = host.querySelector('[data-copy-credits]')!;
  expect(line.getAttribute('data-copy-credits')).toBe('out');
  expect(line.textContent).toContain('jamCopy.creditsOut:{"agent":"pr-reviewer"}');
  const link = line.querySelector('a[data-copy-credits-add]') as HTMLAnchorElement;
  expect(link.getAttribute('href')).toBe('https://acenta.ai/dashboard#balance');
  expect(link.getAttribute('rel')).toContain('noopener');
});

it('keeps the credits line, without an amount, when the credits can’t be read', async () => {
  serveCopy(copyInfo(), [], () => new Response(JSON.stringify({ code: 503, message: 'down' }), { status: 503 }));
  await open();
  const line = host.querySelector('[data-copy-credits]')!;
  expect(line.getAttribute('data-copy-credits')).toBe('unknown');
  expect(line.textContent).toContain('jamCopy.creditsLine');
  expect(line.querySelector('[data-copy-credits-left]')).toBeNull();
});

it('tells a signed-out reader that answers run on the asker’s credits', async () => {
  auth.value = { ...SIGNED_OUT };
  serveCopy(copyInfo(), []);
  await open();
  const line = host.querySelector('[data-copy-credits]')!;
  expect(line.getAttribute('data-copy-credits')).toBe('signed-out');
  expect(line.textContent).toContain('jamCopy.creditsSignedOut');
  expect(line.querySelector('[data-copy-credits-sign-in]')).not.toBeNull();
  // A thin box over the message box, not a line under it.
  const box = host.querySelector('[data-jam-composer] textarea')!;
  expect(line.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(urls().some((u) => u.endsWith('/v1/jam/credits'))).toBe(false);
});

it('shows no credits line for an agent on someone’s computer, or in the owner’s preview', async () => {
  serve((url) => (url.includes('/messages') ? ok({ messages: [], hasMore: false }) : ok(INFO)));
  await open();
  // No line by the message box: nothing here is paid from credits. (The balance itself is read for the account row.)
  expect(host.querySelector('[data-copy-credits]')).toBeNull();
});

it('shows what a cloud copy’s answer cost and who paid, and nothing for free or readiness replies', async () => {
  const reply = (id: string, jam_run: unknown, at: number) => ({ id, type: 'workspace.message', source: 'openagents:pr-reviewer', target: 'channel/channel-1',
    payload: { content: `answer ${id}` }, metadata: { jam_run }, timestamp: at, visibility: 'channel' });
  serveCopy(copyInfo(), [
    reply('r0', { id: 'run-0', kind: 'readiness' }, 10),
    reply('r1', { id: 'run-1', status: 'done', costMicros: 4200, paidBy: 'Sam', seconds: 8 }, 11),
    reply('r2', { id: 'run-2', status: 'done', costMicros: 0, paidBy: 'Sam', seconds: 3 }, 12),
    reply('r3', { id: 'run-3', status: 'done', costMicros: 1_250_000, paidBy: 'Maya', seconds: 60 }, 13),
  ]);
  await open();
  const costs = [...host.querySelectorAll('[data-run-cost]')];
  expect(costs.map((el) => el.getAttribute('data-run-cost'))).toEqual(['run-1', 'run-3']);
  expect(costs[0].textContent).toBe('jamCopy.runCost:{"amount":"$0.004"} · jamCopy.runPaidBy:{"name":"Sam"}');
  // The viewer (Maya) paid for the last one.
  expect(costs[1].textContent).toBe('jamCopy.runCost:{"amount":"$1.25"} · jamCopy.runPaidByYou');
});

it('reads the credits again after the copy answers', async () => {
  const messages: unknown[] = [];
  serveCopy(copyInfo(), messages);
  await open();
  const reads = () => urls().filter((u) => u.endsWith('/v1/jam/credits')).length;
  const before = reads();
  expect(before).toBeGreaterThan(0);
  // Looking at the tab again re-reads (credits may have been added elsewhere).
  await act(async () => { window.dispatchEvent(new Event('focus')); await new Promise((r) => setTimeout(r, 0)); });
  expect(reads()).toBe(before + 1);
});

it('makes the address in a notice from the copy a link', async () => {
  serveCopy(copyInfo(), [{ id: 'n1', type: 'workspace.message', source: 'system:workspace', target: 'channel/channel-1',
    payload: { content: 'Maya: you’re out of credits, so pr-reviewer wasn’t asked. Add credits to continue: https://acenta.ai/dashboard#balance.', sender_type: 'system', sender_name: 'System' },
    metadata: { system_notice: 'jam_copy_refused' }, timestamp: 20, visibility: 'channel' }]);
  await open();
  const notice = host.querySelector('[data-share-notice="n1"]')!;
  const link = notice.querySelector('a') as HTMLAnchorElement;
  expect(link.getAttribute('href')).toBe('https://acenta.ai/dashboard#balance');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(notice.textContent).toContain('Add credits to continue: https://acenta.ai/dashboard#balance.');
});

it('lists a request waiting for a busy cloud copy in the queue', async () => {
  serveCopy(copyInfo(), [
    { id: 'q1', type: 'workspace.message', source: 'guest:g-1', target: 'channel/channel-1', payload: { content: '@pr-reviewer check the footer', sender_name: 'Maya' }, metadata: { guest: { id: 'g-1', name: 'Maya' } }, timestamp: 30, visibility: 'channel' },
    { id: 'q2', type: 'workspace.message', source: 'openagents:pr-reviewer', target: 'channel/channel-1', payload: { content: 'Queued: check the footer', message_type: 'status' }, metadata: { queue_id: 'run-9', queued_message: '@pr-reviewer check the footer' }, timestamp: 31, visibility: 'channel' },
  ]);
  await open();
  const queue = host.querySelector('[data-jam-queue]')!;
  expect(queue.querySelector('[data-jam-queued="q1"]')?.textContent).toContain('@pr-reviewer check the footer');
});

it('says a just-created agent is connecting, and only calls it offline once it has had its time', async () => {
  const agent = { name: 'claude-code', displayName: 'Claude Code', type: 'claude', online: false };
  serve((url) => (url.includes('/messages') ? ok({ messages: [], hasMore: false }) : ok({ ...INFO, agents: [{ ...agent, connecting: true }] })));
  await open();
  const banner = host.querySelector('[data-agent-status]')!;
  expect(banner.getAttribute('data-agent-status')).toBe('connecting');
  expect(banner.textContent).toContain('guestThread.connectingNotice');
  expect(host.textContent).not.toContain('guestThread.offlineNotice');
  expect(host.textContent).toContain('guestThread.connecting');
});

it('still warns when an agent that has been here is offline', async () => {
  serve((url) => (url.includes('/messages') ? ok({ messages: [], hasMore: false }) : ok({ ...INFO, agents: [{ name: 'claude-code', displayName: 'Claude Code', type: 'claude', online: false }] })));
  await open();
  const banner = host.querySelector('[data-agent-status]')!;
  expect(banner.getAttribute('data-agent-status')).toBe('warning');
  expect(banner.textContent).toContain('guestThread.offlineNotice');
});

it('shows real profile pictures and gives a signed-in guest an account menu', async () => {
  auth.value = { ...auth.value, user: { email: 'maya@example.com', displayName: 'Maya', photoURL: 'https://img.test/maya-own.png' } as never, idToken: 'id-tok' };
  try {
    serve((url) => (url.includes('/messages') ? ok({ messages: [], hasMore: false })
      : url.endsWith('/v1/jam/credits') ? ok({ available: true, trialMicros: 15_000_000, balanceMicros: 3_420_000, trialGranted: true, free: false, topUpUrl: 'https://pay.test/topup' })
      : ok({ ...INFO, guest: { id: 'g1', name: 'Maya' }, avatars: { owner: 'https://img.test/alex.png', guests: { g1: 'https://img.test/maya.png' } } })));
    await open();
    const pictures = [...host.querySelectorAll('img')].map((img) => img.getAttribute('src') || '');
    expect(pictures.some((src) => src.includes('alex.png'))).toBe(true);        // the owner, in the people list
    expect(pictures.some((src) => src.includes('maya-own.png'))).toBe(true);    // the viewer's own, from their sign-in
    // The account row shows what they have left in any jam, a live agent's included (this one runs on a computer).
    const row = host.querySelector('[data-share-identity-menu]')!;
    expect(row.querySelector('[data-share-identity-credits]')!.getAttribute('data-share-identity-credits')).toBe('ok');
    expect(row.textContent).toContain('jamAccount.creditsShort:{"amount":"$18.42"}');
  } finally {
    auth.value = { ...auth.value, user: null, idToken: null };
  }
});

it('a guest who is not signed in has no account menu', async () => {
  auth.value = { ...auth.value, user: null, idToken: null };
  serve((url) => (url.includes('/messages') ? ok({ messages: [], hasMore: false }) : ok({ ...INFO, guest: { id: 'g1', name: 'Maya' } })));
  await open();
  expect(host.querySelector('[data-share-identity-menu]')).toBeNull();
});

it('says on each reply where the agent that wrote it runs', async () => {
  serve((url) => (url.includes('/messages') ? ok({ messages: MESSAGES, hasMore: false }) : ok(INFO)));
  await open();
  // What came from the owner's session (seeded) has no place; a reply given in the jam does.
  expect(host.querySelector('[data-reply-place]')).toBeNull();
});

it('tags a reply given in the jam with where its agent runs', async () => {
  const reply = { id: 'e9', type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1', payload: { content: 'Looked at it.' }, metadata: {}, timestamp: 9, visibility: 'channel' };
  serve((url) => (url.includes('/messages') ? ok({ messages: [...MESSAGES, reply], hasMore: false }) : ok(INFO)));
  await open();
  const local = host.querySelector('[data-reply-place="agent"]');
  expect(local?.textContent).toBe('jamAgents.runsOnComputer:{"name":"Alex"}');
});

it('marks a cloud copy\'s reply as a cloud copy\'s, whatever the agent is now', async () => {
  const reply = { id: 'c1', type: 'workspace.message', source: 'openagents:pr-reviewer', target: 'channel/channel-1', payload: { content: 'Done.' },
    metadata: { jam_run: { id: 'r1', status: 'done', costMicros: 0, paidBy: 'Maya' } }, timestamp: 9, visibility: 'channel' };
  serveCopy(copyInfo(), [reply]);
  await open();
  expect(host.querySelector('[data-reply-place="cloud"]')?.textContent).toBe('jamCopy.label');
});

it('opens the conversation with what the session covered: each topic with its title and content, then the opening message', async () => {
  const topic = (id: string, title: string, body: string, ts: number) => ({ id, type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1',
    payload: { content: `## ${title}\n\n${body}` }, metadata: { share_seed: true, share_seed_kind: 'topic' }, timestamp: ts, visibility: 'channel' });
  const intro = { id: 'i1', type: 'workspace.message', source: 'openagents:claude-code', target: 'channel/channel-1', payload: { content: 'Ask me about the page.' },
    metadata: { share_seed: true, share_seed_kind: 'intro' }, timestamp: 5, visibility: 'channel' };
  serve((url) => {
    if (url.includes('/resources')) return ok({ files: [], browsers: [], routines: [] });
    return url.includes('/messages') ? ok({ messages: [topic('t1', 'Winter hours', 'Open **8am to 2pm**.', 1), topic('t2', 'Prices', 'In prices.json.', 2), intro], hasMore: false }) : ok(INFO);
  });
  await open();
  await settle();
  // Not raw messages: the cover lists the topics under the agent's opening message.
  expect(host.querySelector('[data-guest-message="t1"]')).toBeNull();
  const cover = host.querySelector('[data-jam-cover]')!;
  expect(cover.querySelector('[data-jam-cover-opening]')?.textContent).toContain('Ask me about the page.');
  // The cover doesn't list the topics again: they are the Topics row beside it.
  expect(cover.querySelector('[data-jam-topic-block]')).toBeNull();
  expect(cover.textContent).not.toContain('jamPage.knows');
  // The notes are one page on the left, each a section under its title. No row of notes above it:
  // the page carries its own index, like the contents of a book, and marks the note being read.
  expect(host.querySelector('[data-jam-work] [data-share-topic]')).toBeNull();
  expect(host.querySelector('[data-jam-notes-tab]')?.getAttribute('aria-pressed')).toBe('true');
  const page = () => host.querySelector('[data-jam-work] [data-jam-note-page]')!;
  expect([...page().querySelectorAll('[data-jam-note-section] h2')].map((el) => el.textContent)).toEqual(['Winter hours', 'Prices']);
  expect(page().textContent).toContain('8am to 2pm');
  expect(page().textContent).toContain('In prices.json.');
  const index = () => [...page().querySelectorAll('[data-jam-note-index="top"] [data-jam-note-index-item]')] as HTMLElement[];
  expect(index().map((el) => el.textContent)).toEqual(['1Winter hours', '2Prices']);
  expect(index().map((el) => el.getAttribute('aria-current'))).toEqual(['true', null]);
  // From the index, the other note is the one marked (its section is brought up on the page).
  await act(async () => { index()[1].click(); });
  expect(index().map((el) => el.getAttribute('aria-current'))).toEqual([null, 'true']);
  // "Ask about this" starts a message about the note it stands under.
  await act(async () => { (page().querySelector('[data-jam-topic-ask]') as HTMLElement).click(); });
  expect((host.querySelector('[data-jam-panel] textarea') as HTMLTextAreaElement).value).toBe('jamPage.askAboutDraft:{"topic":"Winter hours"}');
});
