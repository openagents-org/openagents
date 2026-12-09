// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ dm: vi.fn(), history: vi.fn(), poll: vi.fn(), sse: vi.fn() }));
vi.mock('@/lib/api', () => ({ workspaceApi: {
  pollConversation: h.dm, loadMessageHistory: h.history, pollMessages: h.poll, getSSEUrl: h.sse,
} }));
import { useMessagePolling } from './use-polling';
import type { WorkspaceMessage } from '@/lib/types';

const SESSION = 'dm:human:me@example.com,openagents:bot';
function Probe() { useMessagePolling({ sessionId: SESSION }); return null; }
function Channel() { useMessagePolling({ sessionId: 'thread' }); return null; }
class FakeSource {
  static instances: FakeSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  close = vi.fn();
  constructor(public url: string) { FakeSource.instances.push(this); }
}
let root: Root;
const empty = { events: [], has_more: false };
const message = (sessionId: string, content: string): WorkspaceMessage => ({
  messageId: `${sessionId}-message`, sessionId, senderType: 'human', senderName: 'User',
  content, mentions: [], targetAgents: null, messageType: 'chat', metadata: {}, createdAt: null,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.dm.mockReset();
  h.dm.mockResolvedValue(empty);
  h.history.mockReset().mockResolvedValue(empty);
  h.poll.mockReset().mockResolvedValue({ messages: [], hasMore: false });
  h.sse.mockReset().mockReturnValue('https://api.example/v1/events/stream?access_token=first');
  FakeSource.instances = [];
  vi.stubGlobal('EventSource', FakeSource);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(Math, 'random').mockReturnValue(0);
  root = createRoot(document.createElement('div'));
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('shows cached messages immediately on a switch and loading on an uncached switch', async () => {
  const host = document.createElement('div');
  root = createRoot(host);
  const cached = message('cached', 'Cached conversation');
  function View({ sessionId, initialMessages }: { sessionId: string; initialMessages?: WorkspaceMessage[] }) {
    const state = useMessagePolling({ sessionId, initialMessages });
    return React.createElement('div', null, state.loading ? 'Loading' : state.messages.map(m => m.content).join(',') || 'Empty');
  }
  await act(async () => root.render(React.createElement(View, { sessionId: 'cached', initialMessages: [cached] })));
  expect(host.textContent).toBe('Cached conversation');
  h.history.mockImplementation(() => new Promise(() => {}));
  await act(async () => root.render(React.createElement(View, { sessionId: 'uncached' })));
  expect(host.textContent).toBe('Loading');
  await act(async () => root.render(React.createElement(View, { sessionId: 'cached', initialMessages: [cached] })));
  expect(host.textContent).toBe('Cached conversation');
});

it('stops a poll loop whose request was in flight during cleanup', async () => {
  await act(async () => root.render(React.createElement(Probe)));
  let resolve!: (r: typeof empty) => void;
  h.dm.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  await act(async () => { vi.advanceTimersByTime(2_000); });   // timer fired, poll pending
  const before = h.dm.mock.calls.length;
  await act(async () => root.unmount());
  await act(async () => { resolve(empty); });
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(h.dm.mock.calls.length).toBe(before);
});

it('reconnects after a stream error with fresh auth and stops fallback polling', async () => {
  await act(async () => root.render(React.createElement(Channel)));
  const source = FakeSource.instances[0];
  await act(async () => source.onopen?.());
  await act(async () => { source.onerror?.(); source.onerror?.(); });
  expect(source.close).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  expect(h.poll).toHaveBeenCalledTimes(2);
  h.sse.mockReturnValue('https://api.example/v1/events/stream?access_token=refreshed');
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(FakeSource.instances).toHaveLength(2);
  expect(FakeSource.instances[1].url).toContain('access_token=refreshed');
  await act(async () => FakeSource.instances[1].onopen?.());
  const count = h.poll.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(h.poll).toHaveBeenCalledTimes(count);
});

it('does not restart an in-flight fallback loop when the stream recovers', async () => {
  await act(async () => root.render(React.createElement(Channel)));
  await act(async () => FakeSource.instances[0].onerror?.());
  let resolve!: (r: { messages: []; hasMore: false }) => void;
  h.poll.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  await act(async () => FakeSource.instances[1].onopen?.());
  await act(async () => resolve({ messages: [], hasMore: false }));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(h.poll).toHaveBeenCalledTimes(1);
});

it('backfills from the known cursor on reconnect because SSE does not replay', async () => {
  h.history.mockResolvedValue({ events: [{
    id: 'before-disconnect', source: 'human:test', target: 'channel/thread',
    type: 'workspace.message.posted', timestamp: Date.now(), payload: { content: 'Hello' },
  }], has_more: false });
  await act(async () => root.render(React.createElement(Channel)));
  await act(async () => FakeSource.instances[0].onopen?.());
  await act(async () => FakeSource.instances[0].onerror?.());
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  h.poll.mockClear();
  await act(async () => FakeSource.instances[1].onopen?.());
  expect(h.poll).toHaveBeenCalledExactlyOnceWith('thread', 'before-disconnect');
});

it('uses a deadline and bounded backoff when streaming cannot connect', async () => {
  await act(async () => root.render(React.createElement(Channel)));
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(FakeSource.instances[0].close).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(FakeSource.instances).toHaveLength(2);
  await act(async () => FakeSource.instances[1].onerror?.());
  await act(async () => vi.advanceTimersByTimeAsync(9_999));
  expect(FakeSource.instances).toHaveLength(2);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(FakeSource.instances).toHaveLength(3);
  await act(async () => root.unmount());
  const polls = h.poll.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(FakeSource.instances).toHaveLength(3);
  expect(h.poll).toHaveBeenCalledTimes(polls);
});

it('pauses streams and retries in hidden tabs and resumes when visible', async () => {
  await act(async () => root.render(React.createElement(Channel)));
  await act(async () => FakeSource.instances[0].onerror?.());
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  const count = h.poll.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(FakeSource.instances).toHaveLength(1);
  expect(h.poll).toHaveBeenCalledTimes(count);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(FakeSource.instances).toHaveLength(2);
  expect(h.poll.mock.calls.length).toBeGreaterThan(count);
});

it('pauses DM polling while hidden and does not overlap a pending poll on refocus', async () => {
  await act(async () => root.render(React.createElement(Probe)));
  let resolve!: (r: typeof empty) => void;
  h.dm.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  const count = h.dm.mock.calls.length;
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(h.dm).toHaveBeenCalledTimes(count);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(h.dm).toHaveBeenCalledTimes(count);
  await act(async () => resolve(empty));
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(h.dm).toHaveBeenCalledTimes(count + 1);
});

it('does not leave the old loop running when a refocus restarts polling', async () => {
  await act(async () => root.render(React.createElement(Probe)));
  let resolve!: (r: typeof empty) => void;
  h.dm.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  await act(async () => { vi.advanceTimersByTime(2_000); });   // loop's poll in flight
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await act(async () => { resolve(empty); });
  const start = h.dm.mock.calls.length;
  await act(async () => { vi.advanceTimersByTime(2_000); });
  expect(h.dm.mock.calls.length - start).toBe(1);   // a leaked loop would poll here too
  await act(async () => root.unmount());
});

it('uses the workspace live stream instead of its own stream or polling, for threads and DMs', async () => {
  const { LiveStreamContext } = await import('@/lib/live-stream-context');
  const eventFns = new Set<(e: Record<string, unknown>) => void>();
  const stream = {
    onEvent: (fn: (e: Record<string, unknown>) => void) => { eventFns.add(fn); return () => eventFns.delete(fn); },
    onResync: () => () => {},
  };
  const host = document.createElement('div');
  root = createRoot(host);
  function View({ sessionId }: { sessionId: string }) {
    const state = useMessagePolling({ sessionId });
    return React.createElement('div', null, state.messages.map(m => m.content).join(','));
  }
  const render = (sessionId: string) => act(async () => root.render(React.createElement(
    LiveStreamContext.Provider, { value: { stream: stream as never, state: 'live' } },
    React.createElement(View, { sessionId }),
  )));
  await render('thread');
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(FakeSource.instances).toHaveLength(0);
  expect(h.poll).not.toHaveBeenCalled();
  const send = (event: Record<string, unknown>) => act(async () => { eventFns.forEach(fn => fn(event)); });
  await send({ id: 'e1', type: 'workspace.message.posted', source: 'human:me@example.com', target: 'channel/thread',
    timestamp: 1, payload: { content: 'live hello' } });
  await send({ id: 'e2', type: 'workspace.message.posted', source: 'human:me@example.com', target: 'channel/other',
    timestamp: 2, payload: { content: 'elsewhere' } });
  expect(host.textContent).toBe('live hello');

  await render(SESSION);
  const afterHistory = h.dm.mock.calls.length; // the DM's initial history load
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(h.dm.mock.calls.length).toBe(afterHistory); // and no polling after it
  await send({ id: 'e3', type: 'workspace.message.posted', source: 'openagents:bot', target: 'human:me@example.com',
    visibility: 'direct', timestamp: 3, payload: { content: 'dm via live' } });
  expect(host.textContent).toContain('dm via live');
});

// Agent test 2026-12-09: with Hermes's DM open, OpenCode's DM reply to the same
// person showed up in it. Both replies are addressed to that person; only the
// sender tells which DM each belongs to.
it('keeps another agent\'s DM reply to you out of the open DM', async () => {
  const { LiveStreamContext } = await import('@/lib/live-stream-context');
  const eventFns = new Set<(e: Record<string, unknown>) => void>();
  const stream = {
    onEvent: (fn: (e: Record<string, unknown>) => void) => { eventFns.add(fn); return () => eventFns.delete(fn); },
    onResync: () => () => {},
  };
  const host = document.createElement('div');
  root = createRoot(host);
  function View() {
    const state = useMessagePolling({ sessionId: SESSION });
    return React.createElement('div', null, state.messages.map(m => m.content).join(','));
  }
  await act(async () => root.render(React.createElement(
    LiveStreamContext.Provider, { value: { stream: stream as never, state: 'live' } },
    React.createElement(View),
  )));
  const send = (event: Record<string, unknown>) => act(async () => { eventFns.forEach(fn => fn(event)); });
  await send({ id: 'o1', type: 'workspace.message.posted', source: 'openagents:opencode', target: 'human:me@example.com',
    visibility: 'direct', timestamp: 1, payload: { content: 'from opencode' } });
  await send({ id: 'b1', type: 'workspace.message.posted', source: 'openagents:bot', target: 'human:me@example.com',
    visibility: 'direct', timestamp: 2, payload: { content: 'from bot' } });
  await send({ id: 'm1', type: 'workspace.message.posted', source: 'human:me@example.com', target: 'openagents:bot',
    visibility: 'direct', timestamp: 3, payload: { content: 'to bot' } });
  await send({ id: 'm2', type: 'workspace.message.posted', source: 'human:me@example.com', target: 'openagents:opencode',
    visibility: 'direct', timestamp: 4, payload: { content: 'to opencode' } });
  expect(host.textContent).toBe('from bot,to bot');
});
