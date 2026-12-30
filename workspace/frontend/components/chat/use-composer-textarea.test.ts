// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composerMaxHeight, fitComposerHeight, MIN_MAX_TEXTAREA_HEIGHT, useComposerTextarea } from './use-composer-textarea';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/** A textarea whose content height follows a variable, since jsdom has no layout. */
function measuredTextarea(contentHeight: () => number) {
  const ta = document.createElement('textarea');
  Object.defineProperty(ta, 'scrollHeight', { get: contentHeight });
  return ta;
}

it('stays scrollable when the text fits, so a later re-wrap is never cut off', () => {
  const ta = measuredTextarea(() => 60);
  expect(fitComposerHeight(ta)).toBe(false);
  expect(ta.style.height).toBe('60px');
  expect(ta.style.overflowY).toBe('auto');
});

it('caps the height and reports the cap', () => {
  const ta = measuredTextarea(() => 900);
  expect(fitComposerHeight(ta)).toBe(true);
  expect(ta.style.height).toBe(`${composerMaxHeight()}px`);
  expect(ta.style.overflowY).toBe('auto');
});

it('lets a long message take two fifths of the window, and at least 200px', () => {
  const height = window.innerHeight;
  const set = (value: number) => Object.defineProperty(window, 'innerHeight', { value, configurable: true });
  try {
    set(1000);
    expect(composerMaxHeight()).toBe(400);
    const ta = measuredTextarea(() => 900);
    fitComposerHeight(ta);
    expect(ta.style.height).toBe('400px');
    set(300);
    expect(composerMaxHeight()).toBe(MIN_MAX_TEXTAREA_HEIGHT);
  } finally {
    set(height);
  }
});

let root: Root;
let host: HTMLDivElement;
let resize: (width: number) => void;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: ResizeObserverCallback) {
      resize = (width) => this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

it('re-measures when the composer gets narrower and the text wraps onto more lines', () => {
  let contentHeight = 48;
  const ta = measuredTextarea(() => contentHeight);
  document.createElement('div').append(ta); // observed through its frame
  const ref = { current: ta };
  function Harness() {
    useComposerTextarea(ref, 'some text that wraps', undefined);
    return null;
  }
  act(() => root.render(React.createElement(Harness)));
  expect(ta.style.height).toBe('48px');

  resize(600); // the size it mounted at
  contentHeight = 96; // a side panel opens, the same text now takes twice the lines
  resize(450); // dragging the window: nothing is measured mid-drag
  resize(320);
  expect(ta.style.height).toBe('48px');
  act(() => { vi.advanceTimersByTime(200); });
  expect(ta.style.height).toBe('96px');
});
