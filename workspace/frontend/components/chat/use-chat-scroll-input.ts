'use client';

import { useEffect, useLayoutEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { scrollDebug } from './chat-scroll-debug';

/** Where the reader was when an older page was requested. */
export interface PrependAnchor { session: string | null; scrollHeight: number; scrollTop: number }

/** Elements inside a message that handle arrow / paging keys themselves. */
const OWN_KEYS = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="radiogroup"], [role="listbox"], [role="menu"], [role="tablist"], [role="slider"], [role="combobox"], [role="grid"], [aria-haspopup]:not([aria-haspopup="false"])';

/** Whether the key goes to such a control inside the list (not to the list, or to something around it). */
function ownsKeys(target: HTMLElement, list: HTMLElement) {
  const control = target.closest(OWN_KEYS);
  return !!control && control !== list && list.contains(control);
}

/** How long an older page's anchor waits for rows that hadn't committed by the next frame. */
const ANCHOR_GRACE_MS = 1000;
/** Width of an overlay scrollbar's hit area at the list's right edge. */
const OVERLAY_SCROLLBAR_PX = 16;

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
    // A mouse button went down inside the list and is still held (selection drag).
    let pressInList = false;
    // Middle-click autoscroll is on: it runs until the next press or key.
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
     * covers rows that committed without it. Rows not committed yet keep the
     * anchor a moment longer for their commit; a load that added nothing
     * drops it, so it can't later shift some other prepend (a link jump).
     */
    const compensateLatePrepend = (box: HTMLDivElement, anchor: PrependAnchor) => {
      if (prependAnchorRef.current !== anchor) return;
      if (box.scrollHeight === anchor.scrollHeight) {
        setTimeout(() => { if (prependAnchorRef.current === anchor) prependAnchorRef.current = null; }, ANCHOR_GRACE_MS);
        return;
      }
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
    // follow at once; an overlay one (macOS) is drawn over the right edge and
    // is caught by the upward move it makes.
    const onMouseDown = (event: MouseEvent) => {
      // A press alone (a click on a link) scrolls nothing; the drag after it does.
      pressInList = true;
      const target = event.target as HTMLElement | null;
      // A middle-click on a link opens it in a new tab; elsewhere it starts autoscroll.
      autoscroll = event.button === 1 && !target?.closest('a[href]');
      if (autoscroll) noteInput();
      if (target !== el) return;
      const classic = event.offsetX >= el.clientWidth || event.offsetX < 0;
      const overlay = el.offsetWidth === el.clientWidth && event.offsetX >= el.clientWidth - OVERLAY_SCROLLBAR_PX;
      scrollbarDragging = classic || overlay;
      if (classic) cancelSettle();
    };
    // Any press elsewhere, a release, or leaving the window ends what began here.
    const endPress = () => { scrollbarDragging = false; pressInList = false; };
    const onWindowMouseDown = (event: MouseEvent) => { if (!el.contains(event.target as Node)) autoscroll = false; };
    const onBlur = () => { endPress(); autoscroll = false; };
    const onMouseMove = (event: MouseEvent) => {
      // A release outside the window never reached us.
      if (!event.buttons) endPress();
      // Drags that began elsewhere (a pane divider, text in the composer) aren't the reader scrolling this list.
      if ((event.buttons && pressInList) || autoscroll) noteInput();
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
      if (event.key === ' ' ? target !== el : ownsKeys(target, el)) return;
      cancelSettle(['ArrowDown', 'PageDown', 'End'].includes(event.key) || (event.key === ' ' && !event.shiftKey));
    };

    el.addEventListener('scroll', onScroll);
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('mousedown', onMouseDown);
    el.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousemove', onMouseMove, { passive: true });
    window.addEventListener('mousedown', onWindowMouseDown, true);
    window.addEventListener('mouseup', endPress);
    window.addEventListener('blur', onBlur);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('mousedown', onMouseDown);
      el.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mousedown', onWindowMouseDown, true);
      window.removeEventListener('mouseup', endPress);
      window.removeEventListener('blur', onBlur);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- refs only

  return compensateRef;
}
