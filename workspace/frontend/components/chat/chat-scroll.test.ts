// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('./agent-message-access', () => ({ AgentMessageAccessProvider: ({ children }: any) => children }));
vi.mock('./message-reactions', () => ({ MessageReactionsProvider: ({ children }: any) => children }));
vi.mock('./chat-message', () => ({ ChatMessage: () => null }));
vi.mock('./intermediate-steps', () => ({ IntermediateSteps: () => null }));
vi.mock('./thinking-message', () => ({ ThinkingMessage: () => null }));
vi.mock('./working-bubble', () => ({ WorkingBubble: () => null }));
const scrollToIndex = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: () => ({ scrollToIndex, getTotalSize: () => 1000, getVirtualItems: () => [] }) }));
import { ChatMessages } from './chat-messages';
let host: HTMLDivElement, root: Root;
let frames: Map<number, FrameRequestCallback>, sequence: number;
let observers: Set<() => void>;
let height: number;
const message = (sessionId = 'first') => ({ messageId: sessionId, sessionId, messageType: 'chat', content: 'hello' }) as any;
const render = async (session = 'first') => act(async () => root.render(React.createElement(ChatMessages, { messages: [message(session)] })));
const viewport = () => host.querySelector('[tabindex="0"]') as HTMLDivElement;
async function flush() {
  await act(async () => {
    for (let i = 0; frames.size && i < 70; i++) {
      const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(i));
    }
  });
}
async function resize() { await act(async () => observers.forEach(callback => callback())); await flush(); }
const originalScrollTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop');
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.history.replaceState(null, '', '/');
  scrollToIndex.mockClear();
  height = 1000; frames = new Map(); sequence = 0; observers = new Set();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('ResizeObserver', class {
    callback: () => void;
    constructor(callback: () => void) { this.callback = callback; observers.add(callback); }
    observe() {} disconnect() { observers.delete(this.callback); }
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  const tops = new WeakMap<HTMLElement, number>();
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get() { return tops.get(this) ?? 0; }, set(value: number) { tops.set(this, Math.max(0, Math.min(value, height - 400))); } });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (originalScrollTop) Object.defineProperty(HTMLElement.prototype, 'scrollTop', originalScrollTop);
  else delete (HTMLElement.prototype as any).scrollTop;
});
it('opens at the bottom and follows images loading after the settle loop finished', async () => {
  await render(); await flush(); expect(viewport().scrollTop).toBe(600);
  height = 2400;
  await act(async () => viewport().dispatchEvent(new Event('scroll')));
  await resize(); expect(viewport().scrollTop).toBe(2000);
  expect(host.textContent).not.toContain('chat.newMessages');
});
it('does not pull readers down after a deliberate scroll, but resumes at the bottom', async () => {
  await render(); await flush();
  await act(async () => { viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: -200 })); viewport().scrollTop = 200; viewport().dispatchEvent(new Event('scroll')); });
  height = 2400; await resize(); expect(viewport().scrollTop).toBe(200);
  await act(async () => { viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: 200 })); viewport().scrollTop = 2000; viewport().dispatchEvent(new Event('scroll')); });
  height = 2600; await resize(); expect(viewport().scrollTop).toBe(2200);
});
it('keeps a small upward scroll and ignores resize-driven scroll events near the bottom', async () => {
  await render(); await flush();
  await act(async () => {
    viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    viewport().scrollTop = 560;
    viewport().dispatchEvent(new Event('scroll'));
  });
  height = 2400; await resize();
  expect(viewport().scrollTop).toBe(560);
  // A virtual row remeasurement can temporarily put the reader near the
  // estimated bottom. That is not a request to follow incoming messages.
  height = 900;
  await act(async () => { viewport().scrollTop = 500; viewport().dispatchEvent(new Event('scroll')); });
  height = 2400; await resize();
  expect(viewport().scrollTop).toBe(500);
});
it('resets user scroll intent when switching threads and cleans up pending work', async () => {
  await render(); await flush();
  await act(async () => { viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: -200 })); viewport().scrollTop = 200; viewport().dispatchEvent(new Event('scroll')); });
  await render('second'); await flush(); expect(viewport().scrollTop).toBe(600);
  await act(async () => observers.forEach(callback => callback()));
  await act(async () => root.render(null));
  expect(frames.size).toBe(0); expect(observers.size).toBe(0);
});


it.each(['/?message=older', '/acme/threads/thread-id/messages/older'])('loads earlier history for a message link %s and scrolls to its row instead of the bottom', async (url) => {
  window.history.replaceState(null, '', url);
  const loadOlder = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(React.createElement(ChatMessages, { messages: [message()], hasOlder: true, loadOlder })));
  await flush();
  expect(loadOlder).toHaveBeenCalledTimes(1);
  expect(viewport().scrollTop).toBe(0);
  await act(async () => root.render(React.createElement(ChatMessages, { messages: [{...message(),messageId:'older'},message()], hasOlder: false, loadOlder })));
  await flush();
  expect(scrollToIndex).toHaveBeenCalledWith(0,{align:'center'});
  expect(viewport().scrollTop).toBe(0);
});

it('stops following when the reader scrolls up by middle-click autoscroll', async () => {
  await render(); await flush(); expect(viewport().scrollTop).toBe(600);
  const row = document.createElement('div');
  viewport().append(row);
  await act(async () => {
    row.dispatchEvent(new MouseEvent('mousedown', { button: 1, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mousemove'));
    viewport().scrollTop = 150; viewport().dispatchEvent(new Event('scroll'));
  });
  height = 2400; await resize();
  expect(viewport().scrollTop).toBe(150);
});

it('keeps following when the view moves up with no input (rows re-measured above it)', async () => {
  await render(); await flush();
  height = 1600; // a big chunk lands at the bottom, not pinned yet
  await act(async () => { viewport().scrollTop = 450; viewport().dispatchEvent(new Event('scroll')); });
  await resize();
  expect(viewport().scrollTop).toBe(1200);
});

it('keeps following after a click on empty space in the list', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  await render(); await flush();
  await act(async () => { viewport().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300 })); window.dispatchEvent(new MouseEvent('mouseup')); });
  height = 2400; await resize();
  expect(viewport().scrollTop).toBe(2000);
});

it('counts Page Up from a focused link inside a message as leaving the bottom', async () => {
  await render(); await flush();
  const link = document.createElement('a');
  viewport().append(link);
  await act(async () => { link.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })); });
  height = 2400; await resize();
  expect(viewport().scrollTop).toBe(600);
});

it('keeps the reading position in the same commit that prepends older history', async () => {
  let resolveLoad!: () => void;
  const loadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve; }));
  const older = { ...message(), messageId: 'older' };
  await act(async () => root.render(React.createElement(ChatMessages, { messages: [message()], hasOlder: true, loadOlder })));
  await flush();
  await act(async () => { viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: -200 })); viewport().scrollTop = 50; viewport().dispatchEvent(new Event('scroll')); });
  expect(loadOlder).toHaveBeenCalledTimes(1);
  height = 1800; // the page of older rows adds 800px above the reader
  await act(async () => root.render(React.createElement(ChatMessages, { messages: [older, message()], hasOlder: true, loadOlder })));
  // No frame has run yet: the offset was already corrected before paint.
  expect(viewport().scrollTop).toBe(850);
  await act(async () => { resolveLoad(); });
  await flush();
  expect(viewport().scrollTop).toBe(850);
});

it('keeps following when a middle-click opened a link or a drag began outside the list', async () => {
  await render(); await flush();
  const link = document.createElement('a'); link.href = 'https://example.com';
  viewport().append(link);
  const divider = document.createElement('div'); document.body.append(divider);
  await act(async () => {
    link.dispatchEvent(new MouseEvent('mousedown', { button: 1, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    divider.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { buttons: 1 }));
    viewport().scrollTop = 150; viewport().dispatchEvent(new Event('scroll'));
  });
  height = 2400; await resize();
  expect(viewport().scrollTop).toBe(2000);
  divider.remove();
});
