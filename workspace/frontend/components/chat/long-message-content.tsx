'use client';

import { useState, type ComponentProps } from 'react';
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
 * A message body that shows a long message as its opening lines until the
 * reader asks for the rest. A pasted document laid out in full made the
 * thread — and every resize of the window — slow enough to lock up the app.
 */
export function LongMessageContent({ content, threshold = LONG_MESSAGE_CHARS, ...props }: ComponentProps<typeof MarkdownContent> & { threshold?: number }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  if (content.length <= threshold) return <MarkdownContent content={content} {...props} />;

  return (
    <div className="flex flex-col gap-1" data-long-message>
      {expanded
        ? <MarkdownContent content={content} {...props} />
        // Only the head is parsed; the excerpt plugin still ends on a whole block.
        : <MarkdownContent content={content.slice(0, EXCERPT_CHARS * 2)} {...props} excerptLimit={EXCERPT_CHARS} />}
      <Button variant="link" size="xs" className="h-auto self-start px-0" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
        {expanded ? <ChevronUp data-icon="inline-start" /> : <ChevronDown data-icon="inline-start" />}
        {expanded ? t('chat.longMessageCollapse') : t('chat.longMessageExpand', { count: content.length.toLocaleString() })}
      </Button>
    </div>
  );
}
