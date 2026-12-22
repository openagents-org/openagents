// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('./markdown-content', () => ({
  MarkdownContent: ({ content }: { content: string }) => React.createElement('div', { 'data-length': content.length }),
}));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
import { LONG_MESSAGE_CHARS, LongMessageContent } from './long-message-content';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const shownLength = () => Number(host.querySelector('[data-length]')?.getAttribute('data-length'));
const show = (messageId: string, content: string) => act(() => root.render(React.createElement(LongMessageContent, { key: messageId, messageId, content, agentNames: [] })));

it('shows a message at the threshold in full and opens a longer one as an excerpt', () => {
  show('a', 'x'.repeat(LONG_MESSAGE_CHARS));
  expect(shownLength()).toBe(LONG_MESSAGE_CHARS);
  show('b', 'x'.repeat(LONG_MESSAGE_CHARS + 1));
  expect(shownLength()).toBeLessThan(LONG_MESSAGE_CHARS);
});

it('stays open when its row scrolls out of the virtual list and back', () => {
  const content = 'x'.repeat(50_000);
  show('c', content);
  act(() => (host.querySelector('button') as HTMLButtonElement).click());
  expect(shownLength()).toBe(50_000);
  act(() => root.render(null)); // the row unmounts off-screen
  show('c', content);
  expect(shownLength()).toBe(50_000);
  show('d', content); // another message is not opened by it
  expect(shownLength()).toBeLessThan(50_000);
});
