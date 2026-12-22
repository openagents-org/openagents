'use client';

import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { useT } from '@/lib/i18n';
import type { QueuedMessage } from './use-queued-messages';

/**
 * One card per message waiting in an agent's queue, as list items for the
 * caller's own <ul>. Shared by the thread's Queue tab and the monitor
 * overlay, so a queued message looks and cancels the same in both.
 */
export function QueuedMessageCards({ queued, onCancel }: { queued: QueuedMessage[]; onCancel: (queueId: string) => void }) {
  const t = useT();
  return (
    <>
      {queued.map((q, i) => <li key={q.queueId} className="flex w-64 shrink-0 snap-start flex-col gap-1 rounded-lg border bg-background p-2">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-xs font-medium text-muted-foreground">{q.pending ? t('threadResources.queuing') : t('threadResources.queuedPosition', { position: i + 1 })}</span>
          {!q.pending && <WithTooltip label={t('threadStatus.cancelQueuedMessage')}><Button variant="outline" size="xs" onClick={() => onCancel(q.queueId)} aria-label={t('threadStatus.cancelQueuedMessage')}><X data-icon="inline-start" />{t('common.cancel')}</Button></WithTooltip>}
        </div>
        <p className="line-clamp-3 whitespace-pre-wrap break-words text-xs leading-4">{q.content}</p>
      </li>)}
    </>
  );
}
