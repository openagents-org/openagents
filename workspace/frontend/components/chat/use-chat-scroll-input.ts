'use client';

import { useEffect, useLayoutEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { scrollDebug } from './chat-scroll-debug';

/** Where the reader was when an older page was requested. */
export interface PrependAnchor { session: string | null; scrollHeight: number; scrollTop: number }

/** Elements inside a message that handle arrow / paging keys themselves. */
const OWN_KEYS = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="radiogroup"], [role="listbox"], [role="menu"], [role="tablist"], [role="slider"], [role="combobox"], [role="grid"], [aria-haspopup]:not([aria-haspopup="false"]), [aria-expanded]';

interface UseChatScrollInputOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  userScrolledUpRef: MutableRefObject<boolean>;
  settlingRef: MutableRefObject<boolean>;
  scrollFrameRef: MutableRefObject<number | null>;
  targetPendingRef: MutableRefObject<string | null>;
  loadingOlderInternalRef: MutableRefObject<boolean>;
  prependAnchorRef: MutableRefObject<PrependAnchor | null>;
  prevSessionRef: MutableRefObject<string | null>;
  setShowScrollBtn: Dispatch<SetStateAction<boolean>>;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  loadOlder?: () => Promise<void>;
}

/**
 * The chat list's scroll listener and the reader's gestures: shows the "new
 * messages" button, decides when the reader has left the live edge (and when
 * they are back), and pages in older history at the top. See useChatScroll.
 */
export function useChatScrollInput({ containerRef, userScrolledUpRef, settlingRef, scrollFrameRef, targetPendingRef, loadingOlderInternalRef, prependAnchorRef, prevSessionRef, setShowScrollBtn, hasOlder, loadingOlder, loadOlder }: UseChatScrollInputOptions) {
  // Read through a ref so the listeners stay put while a page loads: re-adding
  // them reset the gesture state (a drag in progress) every time it flipped.
  const paging = useRef({ hasOlder, loadingOlder, loadOlder });
  useLayoutEffect(() => { paging.current = { hasOlder, loadingOlder, loadOlder }; });
  // Shared with the "Load older messages" button, which pages in from outside the listener.
  const compensateRef = useRef<(box: HTMLDivElement, anchor: PrependAnchor) => void>(() => {});

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let resumeOnScroll = false;
    let scrollbarDragging = false;
    let lastScrollTop = el.scrollTop;
    let lastTouchY: number | null = null;
    // The reader's own input — a key, a press, a drag, middle-click autoscroll —
    // and how far the view has moved up during it since it was last near the
    // bottom. Upward moves with no input are the virtualizer correcting for
    // re-measured rows, and never count.
    let lastInputAt = -Infinity;
    let autoscroll = false;
    let upSinceBottom = 0;
    const noteInput = () => { lastInputAt = performance.now(); };

    const onScroll = async () => {
      const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
      const movingDown = el.scrollTop > lastScrollTop;
      const movedUp = el.scrollTop < lastScrollTop;
      const byReader = performance.now() - lastInputAt < 1000;
      upSinceBottom = isNearBottom ? 0 : upSinceBottom + (movedUp && byReader ? lastScrollTop - el.scrollTop : 0);
      lastScrollTop = el.scrollTop;
      setShowScrollBtn(!isNearBottom);
      // Dragging the scrollbar upward, wherever the bar is drawn (classic or overlay).
      if (scrollbarDragging && movedUp && !userScrolledUpRef.current) cancelSettle();
      // Moved well up from the bottom by the reader's own input, with no settle,
      // link jump or history page of ours in flight — input the gesture
      // listeners below don't see (keys while a message has focus, middle-click
      // autoscroll, dragging a selection). Without this, the next streamed
      // chunk pulled them back to the bottom mid-sentence.
      if (upSinceBottom >= 100 && !userScrolledUpRef.current && !settlingRef.current
        && !targetPendingRef.current && !loadingOlderInternalRef.current) {
        userScrolledUpRef.current = true;
        scrollDebug('user-left-bottom', el);
      }
      // A reflow/programmatic scroll is not evidence of user intent. Only
      // resume following here after an actual gesture has scrolled back down.
      if (userScrolledUpRef.current && isNearBottom && (resumeOnScroll || (scrollbarDragging && movingDown))) {
        userScrolledUpRef.current = false;
      }
      resumeOnScroll = false;

      // Infinite scroll: load older messages when near the top
      const { hasOlder, loadingOlder, loadOlder } = paging.current;
      if (
        !targetPendingRef.current &&
        userScrolledUpRef.current &&
        el.scrollTop < 100 &&
        hasOlder &&
        !loadingOlder &&
        !loadingOlderInternalRef.current &&
        loadOlder
      ) {
        loadingOlderInternalRef.current = true;
        const anchor = { session: prevSessionRef.current, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
        prependAnchorRef.current = anchor;
        scrollDebug('load-older-start', el, { prevScrollHeight: anchor.scrollHeight });
        try {
          await loadOlder();
        } finally {
          requestAnimationFrame(() => {
            loadingOlderInternalRef.current = false;
            compensateLatePrepend(el, anchor);
          });
        }
      }
    };

    /**
     * The prepend's own commit normally compensates (see useChatScroll). This
     * covers rows that committed without it; rows not committed yet keep the
     * anchor, and their commit compensates.
     */
    const compensateLatePrepend = (box: HTMLDivElement, anchor: PrependAnchor) => {
      if (prependAnchorRef.current !== anchor || box.scrollHeight === anchor.scrollHeight) return;
      prependAnchorRef.current = null;
      if (containerRef.current !== box || prevSessionRef.current !== anchor.session) return;
      box.scrollTop = anchor.scrollTop + box.scrollHeight - anchor.scrollHeight;
      scrollDebug('load-older-compensate(late)', box, { prevScrollHeight: anchor.scrollHeight, newScrollHeight: box.scrollHeight });
    };
    compensateRef.current = compensateLatePrepend;

    // A real user scroll gesture cancels any in-flight settle-to-bottom so we
    // never yank them back while they're reading. Measurement-driven reflows
    // (which are what the settle loop exists to absorb) don't fire these.
    const cancelSettle = (allowResume = false) => {
      settlingRef.current = false;
      userScrolledUpRef.current = true;
      resumeOnScroll = allowResume;
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
    };
    const onWheel = (event: WheelEvent) => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 1;
      if (event.deltaY < 0 || !atBottom) cancelSettle(event.deltaY > 0);
    };
    // Only a press on the scrollbar is a scrollbar drag. A classic scrollbar
    // (Windows) lies outside the client area, so a press there stops the
    // follow at once; an overlay one is caught by the upward move it makes.
    const onMouseDown = (event: MouseEvent) => {
      noteInput();
      autoscroll = event.button === 1;
      if (event.target !== el) return;
      const onScrollbar = event.offsetX >= el.clientWidth || event.offsetX < 0;
      scrollbarDragging = onScrollbar || el.offsetWidth === el.clientWidth;
      if (onScrollbar) cancelSettle();
    };
    const endDrag = () => { scrollbarDragging = false; };
    const onMouseMove = (event: MouseEvent) => {
      if (event.buttons || autoscroll) noteInput();
      // A release outside the window never reached us.
      if (!event.buttons) scrollbarDragging = false;
    };
    const onTouchStart = (event: TouchEvent) => { lastTouchY = event.touches[0]?.clientY ?? null; };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? null;
      cancelSettle(y !== null && lastTouchY !== null && y < lastTouchY);
      lastTouchY = y;
    };
    // Scrolling keys count with the focus on the list or on something inside
    // a message (a link, a button), but not while typing in a field there or
    // using a control that takes the arrows itself. Space only scrolls from
    // the list itself; on a button it presses it.
    const onKeyDown = (event: KeyboardEvent) => {
      noteInput();
      autoscroll = false;
      const target = event.target as HTMLElement | null;
      if (!target || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
      if (event.key === ' ' ? target !== el : target.closest(OWN_KEYS)) return;
      cancelSettle(['ArrowDown', 'PageDown', 'End'].includes(event.key) || (event.key === ' ' && !event.shiftKey));
    };

    el.addEventListener('scroll', onScroll);
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('mousedown', onMouseDown);
    el.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousemove', onMouseMove, { passive: true });
    window.addEventListener('mouseup', endDrag);
    window.addEventListener('blur', endDrag);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('mousedown', onMouseDown);
      el.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', endDrag);
      window.removeEventListener('blur', endDrag);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- refs only

  return compensateRef;
}
