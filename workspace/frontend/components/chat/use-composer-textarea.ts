'use client';

import * as React from 'react';

const MAX_TEXTAREA_HEIGHT = 200;

/**
 * Sizes the composer to its content (capped, with a scrollbar past the cap)
 * and focuses it when `focusKey` changes (thread opened or switched).
 *
 * Every path that changes the text — typing, mention insert, draft restore on
 * thread switch, send-clear — goes through `text`, so they all resize alike.
 */
export function useComposerTextarea(
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  text: string,
  focusKey: number | undefined,
) {
  const lastTextRef = React.useRef('');

  // useLayoutEffect runs before paint, so there's no flicker.
  React.useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const previous = lastTextRef.current;
    lastTextRef.current = text;
    // Already at the cap and only appended to: the height cannot change.
    // Measuring means laying out the whole text, which is what makes typing
    // at the end of a pasted document crawl.
    if (ta.style.overflowY === 'auto' && text.length > previous.length && text.startsWith(previous)) return;
    ta.style.height = 'auto';
    const contentHeight = ta.scrollHeight;
    ta.style.height = `${Math.min(contentHeight, MAX_TEXTAREA_HEIGHT)}px`;
    ta.style.overflowY = contentHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
  }, [text, textareaRef]);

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
