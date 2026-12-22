'use client';

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';
import { MarkdownContent } from './markdown-content';

/** Messages people write longer than this open as an excerpt. */
export const LONG_MESSAGE_CHARS = 4000;
/** Agents write long reports on purpose; only far longer replies are cut. */
export const LONG_AGENT_MESSAGE_CHARS = 20000;
const EXCERPT_CHARS = 1500;

/**
 * Messages the reader has opened, by message id. The chat list is virtualized:
 * a row scrolled out of view unmounts, and when it came back it used to come
 * back collapsed — a sudden change of height under the reader that moved the
 * thread, and the reader lost the place they had opened.
 */
const expandedMessages = new Set<string>();
/** Enough for any session's reading; the oldest openings go first. */
const MAX_REMEMBERED = 200;

/** Remembers an opening, moving it to the newest end so the oldest go first. */
function remember(messageId: string) {
  expandedMessages.delete(messageId);
  expandedMessages.add(messageId);
  if (expandedMessages.size > MAX_REMEMBERED) expandedMessages.delete(expandedMessages.values().next().value as string);
}

/** Scrolls only the chat list (not the panes around it) so the box's top is in view. */
function revealTop(box: HTMLElement | null) {
  const list = box?.closest<HTMLElement>('[data-chat-scroll]');
  if (!box || !list) return;
  const offset = box.getBoundingClientRect().top - list.getBoundingClientRect().top;
  if (offset < 0) list.scrollTop += offset;
}

/**
 * A message body that shows a long message as its opening lines until the
 * reader asks for the rest. A pasted document laid out in full made the
 * thread — and every resize of the window — slow enough to lock up the app.
 */
export function LongMessageContent({ content, threshold = LONG_MESSAGE_CHARS, messageId, ...props }: ComponentProps<typeof MarkdownContent> & { threshold?: number; messageId?: string }) {
  const t = useT();
  const boxRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpandedState] = useState(() => !!messageId && expandedMessages.has(messageId));
  const setExpanded = (open: boolean) => {
    if (messageId) {
      if (open) remember(messageId);
      else expandedMessages.delete(messageId);
    }
    setExpandedState(open);
    // Collapsing from the end of a long text leaves the reader far below the
    // message; bring its opening lines back into view.
    if (!open) requestAnimationFrame(() => revealTop(boxRef.current));
  };
  // A sent message's temporary id is replaced by the server's: keep it open under the new one.
  const idRef = useRef(messageId);
  useEffect(() => {
    if (idRef.current === messageId) return;
    if (idRef.current) expandedMessages.delete(idRef.current);
    idRef.current = messageId;
    if (expanded && messageId) remember(messageId);
  }, [messageId, expanded]);
  if (content.length <= threshold) return <MarkdownContent content={content} {...props} />;

  return (
    <div ref={boxRef} className="flex flex-col gap-1" data-long-message>
      {expanded
        ? <MarkdownContent content={content} {...props} />
        // Only the head is parsed; the excerpt plugin still ends on a whole block.
        : <MarkdownContent content={content.slice(0, EXCERPT_CHARS * 2)} {...props} excerptLimit={EXCERPT_CHARS} />}
      <Button variant="link" size="xs" className="h-auto self-start px-0" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? <ChevronUp data-icon="inline-start" /> : <ChevronDown data-icon="inline-start" />}
        {expanded ? t('chat.longMessageCollapse') : t('chat.longMessageExpand', { count: content.length.toLocaleString() })}
      </Button>
    </div>
  );
}
