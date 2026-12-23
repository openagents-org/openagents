// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkspaceMessage } from '@/lib/types';

// What the thread's message list was last asked to show, the composer's send
// handler, and a stand-in for the server's copy of each thread.
const h = vi.hoisted(() => ({
  ws: {} as Record<string, unknown>,
  threads: {} as Record<string, unknown[]>,
  health: new Map<string, unknown>(),
  seen: [] as unknown[][],
  scrollKeys: [] as (number | undefined)[],
  generation: 0,
  openView: vi.fn(),
  reply: null as null | ((message: WorkspaceMessage) => void),
  sent: [] as unknown[][],
  send: null as null | ((text: string) => Promise<void>),
  mounted: null as null | { sessionId: string | null; setMessages: (msgs: unknown[]) => void },
}));

vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => h.ws }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key, useFormatters: () => ({ timeAgo: () => '' }) }));
vi.mock('@/hooks/use-me', () => ({ useMe: () => ({ email: 'user@example.test', role: 'owner' }) }));
vi.mock('@/hooks/use-team-roster', () => ({ useHumanNames: () => ({}), useTeamRoster: () => [] }));
vi.mock('./work-brief', () => ({ useBrief: () => ({ brief: null }) }));
vi.mock('@/hooks/use-composing-signal', () => ({
  useComposingSignal: () => ({ notifyFocus: () => {}, notifyBlur: () => {}, notifyTyping: () => {} }),
}));
vi.mock('@/components/layout/layout-context', () => ({
  useLayout: () => ({ openView: h.openView, isMobile: false, viewMode: 'threads', splitBrowser: false, showBrowserPreview: false }),
}));
vi.mock('@/lib/api', () => ({
  workspaceApi: {
    isConfigured: () => false,
    listNodes: async () => [],
    sendMessage: async (sessionId: string, content: string, ...args: unknown[]) => { h.sent.push([sessionId, content, ...args]); return ({ id: 'a3', source: 'human:user-1', target: `channel/${sessionId}`, type: 'workspace.message.posted', timestamp: Date.now(), visibility: 'channel', payload: { content }, metadata: { target_agents: ['bot'] } }); },
    loadMessageHistory: async () => ({ events: [], has_more: false }),
    pollMessages: async () => ({ messages: [], hasMore: false }),
  },
}));
vi.mock('@/lib/agent-health-store', async (original) => ({
  ...await original<typeof import('@/lib/agent-health-store')>(),
  useAgentHealth: () => h.health,
}));
// Like the real hook, swaps in a thread's messages one render after the switch.
vi.mock('@/hooks/use-polling', async () => {
  const { useEffect, useState } = await import('react');
  return {
    useMessagePolling: ({ sessionId }: { sessionId: string | null }) => {
      const [messages, setMessages] = useState<unknown[]>([]);
      useEffect(() => {
        setMessages(sessionId ? (h.threads[sessionId] ?? []) : []);
      }, [sessionId]);
      h.mounted = { sessionId, setMessages };
      return {
        messages, loading: false, forceRefresh: () => {}, generation: h.generation,
        loadOlder: () => {}, hasOlder: false, loadingOlder: false,
      };
    },
  };
});
vi.mock('./chat-messages', () => ({
  ChatMessages: ({ messages, scrollKey, onReply }: { messages: unknown[]; scrollKey?: number; onReply: (message: WorkspaceMessage) => void }) => { h.scrollKeys.push(scrollKey); h.seen.push(messages); h.reply = onReply; return null; },
}));
vi.mock('./chat-input', () => ({
  ChatInput: ({ onSend }: { onSend: (text: string) => Promise<void> }) => { h.send = onSend; return null; },
}));
vi.mock('./yumi-guide', () => ({
  YumiGuide: ({ showSetup }: { showSetup: boolean }) =>
    React.createElement('div', { 'data-yumi-guide': String(showSetup) }),
}));
vi.mock('./yumi-dm-intro', () => ({ YumiDmIntro: () => null }));
vi.mock('./human-profile', () => ({ HumanProfile: () => null }));
vi.mock('./thread-live-browser', () => ({ ThreadLiveBrowser: () => null }));
vi.mock('./agent-message-access', () => ({ AgentMessageAccessProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('./thread-resources', () => ({ ThreadResources: () => null }));
vi.mock('./thread-status-bar', () => ({ ThreadStatusBar: () => null }));
vi.mock('./empty-state', () => ({ EmptyConversation: () => React.createElement('div', {}, 'Empty conversation') }));
vi.mock('./share-dialog', () => ({ ShareDialog: () => null }));
vi.mock('./orchestration-control', () => ({ OrchestrationControl: () => null }));
vi.mock('@/components/layout/app-header', () => ({ DetailHeader: () => null }));
vi.mock('@/components/agents/agent-avatar', () => ({ AgentAvatar: () => null }));
vi.mock('@/components/routines/routine-dialog', () => ({ RoutineDialog: () => null }));

import { resetProbeBannerStoreForTests } from '@/lib/probe-banner-store';
import { ChatView, resetOptimisticStoreForTests } from './chat-view';

function msg(messageId: string, sessionId: string, overrides: Partial<WorkspaceMessage> = {}): WorkspaceMessage {
  return {
    messageId,
    sessionId,
    senderId: 'user-1',
    senderName: 'User',
    senderType: 'human',
    content: messageId,
    messageType: 'chat',
    mentions: [],
    targetAgents: null,
    createdAt: null,
    metadata: {},
    ...overrides,
  } as WorkspaceMessage;
}
const step = (messageId: string, sessionId: string) =>
  msg(messageId, sessionId, { senderType: 'agent', senderName: 'bot', messageType: 'status' });

/** The server gains messages in a thread; the open thread receives them live. */
function deliver(sessionId: string, ...msgs: WorkspaceMessage[]) {
  h.threads[sessionId] = [...(h.threads[sessionId] ?? []), ...msgs];
  if (h.mounted?.sessionId === sessionId) h.mounted.setMessages(h.threads[sessionId]);
}

const shown = () => (h.seen[h.seen.length - 1] as WorkspaceMessage[]).map((m) => m.messageType);

let root: Root;
let container: HTMLDivElement;
const open = (sessionId: string) => act(async () => {
  h.ws = { ...h.ws, currentSessionId: sessionId };
  root.render(React.createElement(ChatView));
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  resetOptimisticStoreForTests();
  h.scrollKeys = []; h.generation = 0; h.openView.mockClear();
  h.seen = []; h.sent = []; h.reply = null;
  h.threads = {
    'thread-a': [msg('a1', 'thread-a'), step('a2', 'thread-a')],
    'thread-b': [msg('b1', 'thread-b'), step('b2', 'thread-b')],
  };
  h.ws = {
    workspace: { workspaceId: 'ws-1' },
    agents: [{ agentName: 'bot', status: 'online', role: 'worker', description: 'helper' }],
    currentUser: { id: 'user-1', name: 'User' },
    currentSessionId: null,
    sessions: ['thread-a', 'thread-b'].map((sessionId) => ({
      sessionId, title: sessionId, status: 'active', participants: ['bot'],
    })),
    activeSessionIds: new Set(),
    stoppingSessionIds: new Set(),
    knowledge: [],
    routines: [],
    updateLastMessage: () => {},
    setSessionActive: () => {},
    updateAgentMode: () => {},
    consumeSkipFocus: () => true,
  };
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('does not force a bottom jump for background history refreshes, but still does after sending', async () => {
  await open('thread-a');
  const initial = h.scrollKeys.at(-1)!;
  for (const generation of [1, 2, 3]) {
    h.generation = generation;
    await open('thread-a');
    expect(h.scrollKeys.at(-1)).toBe(initial);
  }
  await act(async () => { await h.send!('A new request'); });
  expect(h.scrollKeys.at(-1)).toBeGreaterThan(initial);
});

it('still shows the waiting bubble after the user looks at another thread and comes back', async () => {
  // The agent is mid-task in thread A when the user writes again.
  await open('thread-a');
  await act(async () => { await h.send!('hurry up'); });
  await act(async () => deliver('thread-a', msg('a3', 'thread-a', { content: 'hurry up' })));
  expect(shown()).toEqual(['chat', 'status', 'chat', 'loading']);

  await open('thread-b');
  expect(shown()).toEqual(['chat', 'status']);

  h.seen = [];
  await open('thread-a');
  expect(shown()).toEqual(['chat', 'status', 'chat', 'loading']);
  // The bubble comes back together with the thread's own messages, never ahead of them.
  expect(h.seen.map((msgs) => (msgs[0] as WorkspaceMessage).messageId)).toEqual(h.seen.map(() => 'a1'));

  // The agent acknowledges the message: its own step takes over from the bubble.
  await act(async () => deliver('thread-a', step('a4', 'thread-a')));
  expect(shown()).toEqual(['chat', 'status', 'chat', 'status']);
});

it('shows no stale bubble when the agent answered while the thread was not open', async () => {
  await open('thread-a');
  await act(async () => { await h.send!('hurry up'); });
  await open('thread-b');
  deliver('thread-a', msg('a3', 'thread-a', { content: 'hurry up' }), step('a4', 'thread-a'));

  h.seen = [];
  await open('thread-a');
  expect(shown()).toEqual(['chat', 'status', 'chat', 'status']);
  expect(h.seen.flat().some((m) => (m as WorkspaceMessage).messageType === 'loading')).toBe(false);
});

it('still shows the waiting bubble after ChatView unmounts and remounts', async () => {
  // Mobile: going to the thread list pane unmounts ChatView; so does a detour
  // through Files or the shared browser on desktop.
  await open('thread-a');
  await act(async () => { await h.send!('hurry up'); });
  await act(async () => deliver('thread-a', msg('a3', 'thread-a', { content: 'hurry up' })));
  expect(shown()).toEqual(['chat', 'status', 'chat', 'loading']);

  act(() => root.unmount());
  root = createRoot(container);
  h.seen = [];
  await open('thread-a');
  expect(shown()).toEqual(['chat', 'status', 'chat', 'loading']);
  // Still lands together with the thread's own messages, never ahead of them.
  expect(h.seen.map((msgs) => (msgs[0] as WorkspaceMessage).messageId)).toEqual(h.seen.map(() => 'a1'));

  await act(async () => deliver('thread-a', step('a4', 'thread-a')));
  expect(shown()).toEqual(['chat', 'status', 'chat', 'status']);
});

it('keeps pending messages of one workspace out of another with the same thread id', async () => {
  await open('thread-a');
  await act(async () => { await h.send!('hurry up'); });
  act(() => root.unmount());
  root = createRoot(container);
  h.ws = { ...h.ws, workspace: { workspaceId: 'ws-2' } };
  await open('thread-a');
  expect(shown()).toEqual(['chat', 'status']);
});


it('replying to an agent preserves the citation and targets that agent even without a typed mention', async () => {
  await open('thread-a');
  await act(async () => h.reply!(msg('agent-answer', 'thread-a', { senderType: 'agent', senderName: 'Friendly Bot', senderAddress: 'openagents:bot', content: 'Original answer' })));
  await act(async () => h.send!('Please explain this part'));
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0][3]).toEqual(['bot']);
  // reply_to, then metadata, then the send's idempotency key.
  expect(h.sent[0].at(-3)).toBe('agent-answer');
  expect(h.sent[0].at(-1)).toMatch(/^[0-9a-f-]{36}$/);
});

it('keeps routing attached to the sent message across thread switches until the server decides', async () => {
  const { workspaceApi } = await import('@/lib/api');
  let finish!: (value: unknown) => void;
  const spy = vi.spyOn(workspaceApi, 'sendMessage').mockImplementationOnce(() => new Promise(resolve => { finish = resolve as (value: unknown) => void; }));
  h.ws.sessions = ['thread-a', 'thread-b'].map(sessionId => ({ sessionId, title: sessionId, status: 'active', participants: ['bot', 'reviewer'], humanCount: 2, responseMode: 'proactive' }));
  await open('thread-a');
  let sending!: Promise<void>;
  await act(async () => { sending = h.send!('Did you open the page?'); });
  const pending = () => (h.seen.at(-1) as WorkspaceMessage[]).find(message => message.content === 'Did you open the page?');
  expect(pending()?.metadata._routingPending).toBe(true);
  expect(shown()).not.toContain('loading');
  await open('thread-b'); expect(pending()).toBeUndefined();
  await open('thread-a'); expect(pending()?.metadata._routingPending).toBe(true);
  await act(async () => {
    finish({ id: 'decided-message', source: 'human:user-1', target: 'channel/thread-a', type: 'workspace.message.posted', timestamp: Date.now(), visibility: 'channel', payload: { content: 'Did you open the page?' }, metadata: { target_agents: ['bot'], routing_decision: 'assign' } });
    await sending;
  });
  expect(pending()?.metadata._routingPending).toBeUndefined();
  expect(pending()?.targetAgents).toEqual(['bot']);
  expect(shown().at(-1)).toBe('loading');
  spy.mockRestore();
});


it('keeps messages readable with no connected agent', async () => {
  h.ws.agents = [];
  await open('thread-a');
  expect(shown()).toEqual(['chat', 'status']);
  expect(container.textContent).toContain('chat.connectAgentNotice');
  const connect = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'nav.connectAgent')!;
  await act(async () => connect.click());
  expect(h.openView).toHaveBeenCalledWith('connect');
  expect(h.send).not.toBeNull();
});

it('uses a conversation empty state rather than an agent catalog when all agents are offline', async () => {
  h.ws.agents = [{ agentName: 'bot', status: 'offline' }];
  h.threads['thread-a'] = [];
  await open('thread-a');
  expect(container.textContent).toContain('Empty conversation');
  expect(container.textContent).toContain('chat.connectAgentNotice');
  h.ws.agents = [{ agentName: 'bot', status: 'online' }];
  await open('thread-a');
  expect(container.textContent).not.toContain('chat.connectAgentNotice');
});

it('shows an archived thread as active again once the server unarchives it on send', async () => {
  const { workspaceApi } = await import('@/lib/api');
  const unarchived = vi.fn();
  h.ws.markSessionUnarchived = unarchived;
  await open('thread-a');
  const spy = vi.spyOn(workspaceApi, 'sendMessage').mockResolvedValueOnce({
    id: 'a9', source: 'human:user-1', target: 'channel/thread-a', type: 'workspace.message.posted', timestamp: Date.now(),
    visibility: 'channel', payload: { content: 'Back to this' }, metadata: { target_agents: ['bot'], thread_unarchived: true },
  } as never);
  await act(async () => { await h.send!('Back to this'); });
  expect(unarchived).toHaveBeenCalledWith('thread-a');
  spy.mockRestore();
});

it('keeps Yumi setup available after the welcome message and retires it once an agent is added', async () => {
  h.ws.agents = [{ agentName: 'yumi', builtin: true, status: 'online' }];
  h.ws.sessions = [{ sessionId: 'welcome', title: 'Welcome', status: 'active', participants: ['yumi'] }];
  h.threads.welcome = [msg('welcome-greeting', 'welcome', {
    senderName: 'yumi', senderType: 'agent', metadata: { onboarding: 'agent_location' },
  })];
  await open('welcome');
  expect(container.querySelector('[data-yumi-guide]')).toBeNull();

  await act(async () => deliver('welcome', msg('setup-question', 'welcome')));
  expect(container.querySelector('[data-yumi-guide="true"]')).not.toBeNull();

  h.ws.agents = [
    { agentName: 'yumi', builtin: true, status: 'online' },
    { agentName: 'codex', builtin: false, status: 'offline' },
  ];
  await open('welcome');
  expect(container.querySelector('[data-yumi-guide="false"]')).not.toBeNull();
});

it('keeps a closed health check failure closed in every thread, until it fails another way', async () => {
  const failing = (code: string) => new Map([['bot', { nodeId: 'node-1', type: 'claude', checking: false, probe: { ok: false, at: code, code, message: 'Boom' } }]]);
  const banners = () => container.querySelectorAll('[data-probe-banner]').length;
  localStorage.clear();
  resetProbeBannerStoreForTests();
  h.health = failing('timeout');
  try {
    await open('thread-a');
    expect(banners()).toBe(1);
    const close = container.querySelector<HTMLButtonElement>('[data-probe-banner] [aria-label="common.close"]')!;
    await act(async () => close.click());
    expect(banners()).toBe(0);

    await open('thread-b');
    expect(banners()).toBe(0);

    h.health = failing('network');
    await open('thread-b');
    expect(banners()).toBe(1);
  } finally {
    h.health = new Map();
    localStorage.clear();
    resetProbeBannerStoreForTests();
  }
});

it('warns again about a new failure from a device that names no kind, and not about the one that was closed', async () => {
  const failing = (since: string, at: string) => new Map([['bot', { nodeId: 'node-1', type: 'claude', checking: false, probe: { ok: false, at, since, message: 'Boom' } }]]);
  const banners = () => container.querySelectorAll('[data-probe-banner]').length;
  localStorage.clear();
  resetProbeBannerStoreForTests();
  h.health = failing('2026-12-22T08:00:00Z', '2026-12-22T08:00:00Z');
  try {
    await open('thread-a');
    expect(banners()).toBe(1);
    const close = container.querySelector<HTMLButtonElement>('[data-probe-banner] [aria-label="common.close"]')!;
    await act(async () => close.click());
    expect(banners()).toBe(0);

    // A re-test finds the same failure: it began when it began.
    h.health = failing('2026-12-22T08:00:00Z', '2026-12-22T09:00:00Z');
    await open('thread-b');
    expect(banners()).toBe(0);

    // It recovered, and something went wrong again later.
    h.health = failing('2026-12-22T15:30:00Z', '2026-12-22T15:30:00Z');
    await open('thread-a');
    expect(banners()).toBe(1);
  } finally {
    h.health = new Map();
    localStorage.clear();
    resetProbeBannerStoreForTests();
  }
});
