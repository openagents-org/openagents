'use client';

import * as React from 'react';

export const MAX_TEXTAREA_HEIGHT = 200;
const RESIZE_SETTLE_MS = 120;

/**
 * Sets the composer's height from its content, capped at MAX_TEXTAREA_HEIGHT.
 * Returns whether the content reached the cap.
 *
 * Overflow stays scrollable afterwards even when the text fits: the height is
 * a measurement taken at one moment, and if anything later makes the text
 * wrap onto more lines (a narrower pane, a font that loads late) the box must
 * still scroll rather than cut the text off with no way to reach it.
 */
export function fitComposerHeight(ta: HTMLTextAreaElement): boolean {
  // Measure without a scrollbar, so its width doesn't change the wrapping.
  ta.style.overflowY = 'hidden';
  ta.style.height = 'auto';
  const contentHeight = ta.scrollHeight;
  ta.style.height = `${Math.min(contentHeight, MAX_TEXTAREA_HEIGHT)}px`;
  ta.style.overflowY = 'auto';
  return contentHeight >= MAX_TEXTAREA_HEIGHT;
}

/**
 * Sizes the composer to its content (capped, with a scrollbar past the cap)
 * and focuses it when `focusKey` changes (thread opened or switched).
 *
 * Every path that changes the text — typing, mention insert, draft restore on
 * thread switch, send-clear — goes through `text`, so they all resize alike.
 * A change of width (pane resized, side panel opened, composer shown after
 * being hidden) re-wraps the text, so it resizes too.
 */
export function useComposerTextarea(
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  text: string,
  focusKey: number | undefined,
) {
  const lastTextRef = React.useRef('');
  const atCapRef = React.useRef(false);

  // useLayoutEffect runs before paint, so there's no flicker.
  React.useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const previous = lastTextRef.current;
    lastTextRef.current = text;
    // Already at the cap and only appended to: the height cannot change.
    // Measuring means laying out the whole text, which is what makes typing
    // at the end of a pasted document crawl.
    if (atCapRef.current && text.length > previous.length && text.startsWith(previous)) return;
    atCapRef.current = fitComposerHeight(ta);
  }, [text, textareaRef]);

  React.useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === 'undefined') return;
    // The box around it, whose width doesn't change when the textarea's own
    // scrollbar comes or goes (that would re-measure on every crossing of the cap).
    const frame = ta.parentElement ?? ta;
    let width: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1]?.contentRect.width;
      if (next == null) return;
      const previous = width;
      width = next;
      // The first report is the size it mounted at, already measured by the
      // layout effect. After that our own height changes come back here too;
      // only a new width re-wraps the text.
      if (previous === null || next === previous) return;
      // Once the width settles: measuring lays out the whole text, and a
      // window being dragged changes the width every frame. Meanwhile the box
      // keeps its old height and still scrolls.
      clearTimeout(timer);
      timer = setTimeout(() => {
        atCapRef.current = fitComposerHeight(ta);
      }, RESIZE_SETTLE_MS);
    });
    observer.observe(frame);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [textareaRef]);

  React.useEffect(() => {
    if (focusKey == null || !textareaRef.current) return;
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }, [focusKey, textareaRef]);
}
