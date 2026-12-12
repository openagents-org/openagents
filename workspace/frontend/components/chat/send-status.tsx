'use client';
/**
 * Under the viewer's own message while it is not stored yet: "Sending…" once
 * the send has taken long enough to notice, or "Not sent" with Retry and Edit
 * when it failed. A stored message shows its recipients instead (MessageAudience).
 */
import { useEffect, useState } from 'react';
import { AlertCircle, Pencil, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useT } from '@/lib/i18n';
import { failedSend, retryFailedSend } from '@/lib/send-retry';
import type { WorkspaceMessage } from '@/lib/types';

/** A send answered faster than this never shows "Sending…", so normal sends don't flicker. */
const SENDING_HINT_DELAY_MS = 1500;

export function SendStatus({ message }: { message: WorkspaceMessage }) {
  const t = useT();
  const status = message.metadata?.send_status as 'sending' | 'failed' | undefined;
  const pending = message.messageId.startsWith('optimistic-user-');
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending || status === 'failed') { setSlow(false); return; }
    // A retry is something the user just asked for: say so at once.
    if (status === 'sending') { setSlow(true); return; }
    const id = setTimeout(() => setSlow(true), SENDING_HINT_DELAY_MS);
    return () => clearTimeout(id);
  }, [pending, status]);

  if (!pending) return null;
  if (status === 'failed') {
    const entry = failedSend(message.messageId);
    const error = typeof message.metadata?.send_error === 'string' ? message.metadata.send_error : '';
    return (
      <div role="alert" className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-destructive">
        <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 wrap-break-word">{t('delivery.sendFailed')}{error ? ` · ${error}` : ''}</span>
        {entry && (
          <span className="flex gap-1">
            <Button variant="outline" size="xs" onClick={() => void retryFailedSend(message.messageId)}>
              <RotateCw data-icon="inline-start" />{t('delivery.retry')}
            </Button>
            <Button variant="ghost" size="xs" onClick={entry.edit}>
              <Pencil data-icon="inline-start" />{t('delivery.editAgain')}
            </Button>
          </span>
        )}
      </div>
    );
  }
  if (!slow) return null;
  return (
    <span role="status" className="mt-1.5 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <Spinner className="size-3" aria-hidden="true" />{t('delivery.sending')}
    </span>
  );
}
