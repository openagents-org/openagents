// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
vi.mock('./mermaid-block', () => ({ MermaidBlock: () => null }));
import { MarkdownContent } from './markdown-content';

it('links a file once the file list arrives after the message rendered', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const props = { content: 'See `report.md`', agentNames: [] as string[] };
  await act(async () => root.render(createElement(MarkdownContent, props)));
  expect(host.querySelector('[data-file-ref]')).toBeNull();
  const open = vi.fn();
  await act(async () => root.render(createElement(MarkdownContent, { ...props, fileRefs: { 'report.md': open } })));
  (host.querySelector('[data-file-ref="report.md"]') as HTMLElement).click();
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});
