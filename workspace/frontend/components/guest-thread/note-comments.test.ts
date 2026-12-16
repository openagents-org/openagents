// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => ({ formatDateTime: () => 'now' }) }));

import { NOTES_ARTIFACT, NoteComments } from './note-comments';
import type { ArtifactCommentsSetup } from './artifact-comments';

let host: HTMLDivElement;
let dockHost: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); dockHost = document.createElement('div');
  document.body.append(host, dockHost);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); dockHost.remove(); });

function setup(canComment = true) {
  const made = { id: 'c1', artifact: NOTES_ARTIFACT, body: 'Check this number', quote: 'China passed the United States', author: { kind: 'owner', guestId: null, name: 'Pat' },
    mine: true, canDelete: true, resolved: false, resolvedBy: null, sentTo: null, sentBy: null, createdAt: null, edited: false };
  const client = {
    key: 'test', list: vi.fn(async () => ({ comments: [], counts: {}, available: true })), add: vi.fn(async () => made),
    edit: vi.fn(), resolve: vi.fn(), remove: vi.fn(), markSent: vi.fn(),
  };
  return { client, value: { client, canComment } as unknown as ArtifactCommentsSetup };
}

const page = () => React.createElement('article', { 'data-jam-note-page': '' },
  React.createElement('p', { id: 'passage' }, 'China passed the United States in 2006.'));

it('comments on the notes go to the Comments tab, under the notes’ own name, about the passage selected', async () => {
  const { client, value } = setup();
  const onCount = vi.fn(), show = vi.fn();
  await act(async () => { root.render(React.createElement(NoteComments, { setup: value, dock: { host: dockHost, show, onCount }, children: page() })); });
  expect(client.list).toHaveBeenCalledWith(NOTES_ARTIFACT);
  // The panel sits in the tab beside the conversation, with "Select an area" by the comment box.
  expect(dockHost.querySelector('[data-artifact-comments-panel="docked"] [data-artifact-comment-input]')).toBeTruthy();
  expect(dockHost.querySelector('[data-artifact-select-area="off"]')).toBeTruthy();
  // A passage selected in a note offers "Comment on this" beside it; taking it opens the tab with the passage named.
  const passage = host.querySelector('#passage')!;
  const range = document.createRange(); range.selectNodeContents(passage);
  range.getBoundingClientRect = () => ({ left: 10, right: 100, top: 10, bottom: 30, width: 90, height: 20, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect;
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  await act(async () => { passage.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); });
  const offer = host.querySelector('[data-artifact-comment-selection]') as HTMLElement;
  expect(offer).toBeTruthy();
  await act(async () => { offer.click(); });
  expect(show).toHaveBeenCalled();
  expect(dockHost.querySelector('[data-artifact-comment-quote]')?.textContent).toContain('China passed the United States in 2006.');
  // Writing it stores the comment on the notes, with the passage.
  const box = dockHost.querySelector('[data-artifact-comment-input]') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Check this number');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { (dockHost.querySelector('[data-artifact-comment-form]') as HTMLFormElement).requestSubmit(); });
  expect(client.add).toHaveBeenCalledWith(NOTES_ARTIFACT, 'Check this number', 'China passed the United States in 2006.');
  expect(onCount).toHaveBeenLastCalledWith(1);
  // "Select an area" turns the page into a surface to draw a box on; Esc leaves it.
  await act(async () => { (dockHost.querySelector('[data-artifact-select-area]') as HTMLElement).click(); });
  expect(host.querySelector('[data-artifact-area-layer]')).toBeTruthy();
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(host.querySelector('[data-artifact-area-layer]')).toBeNull();
});

it('someone who may not comment reads the comments and is offered nothing to select', async () => {
  const { value } = setup(false);
  await act(async () => { root.render(React.createElement(NoteComments, { setup: value, dock: { host: dockHost, show: vi.fn(), onCount: vi.fn() }, children: page() })); });
  expect(dockHost.querySelector('[data-artifact-comment-input]')).toBeNull();
  const passage = host.querySelector('#passage')!;
  const range = document.createRange(); range.selectNodeContents(passage);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  await act(async () => { passage.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); });
  expect(host.querySelector('[data-artifact-comment-selection]')).toBeNull();
});

it('a box says what it covers: the words inside it, and the file placed in the note under it', async () => {
  const { textInBox } = await import('./note-comments');
  const sheet = document.createElement('article');
  sheet.innerHTML = '<p id="a">Per person the order changes.</p><figure data-jam-note-embed="per-person.html"><figcaption>CO₂ per person</figcaption></figure><p id="b">Far below.</p>';
  document.body.append(sheet);
  const at = (el: Element, top: number, bottom: number) => { el.getBoundingClientRect = () => ({ left: 0, right: 400, top, bottom, width: 400, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect; };
  at(sheet.querySelector('#a')!, 0, 20); at(sheet.querySelector('figure')!, 30, 300); at(sheet.querySelector('figcaption')!, 280, 300); at(sheet.querySelector('#b')!, 900, 920);
  expect(textInBox(sheet, { left: 0, top: 0, right: 400, bottom: 200 })).toBe('in per-person.html: Per person the order changes.');
  expect(textInBox(sheet, { left: 50, top: 100, right: 300, bottom: 200 })).toBe('in per-person.html');
  expect(textInBox(sheet, { left: 0, top: 890, right: 400, bottom: 930 })).toBe('Far below.');
  sheet.remove();
});
