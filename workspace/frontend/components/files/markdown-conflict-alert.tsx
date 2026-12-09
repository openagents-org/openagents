'use client';

import { AlertTriangle } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';
import { STRIP } from '@/components/chat/chat-view-banners';

/**
 * A markdown save was refused because the file changed after it was opened
 * (often an agent writing to it). The draft is still in the editor; the user
 * either keeps their version over the new one or drops it for the latest.
 */
export function MarkdownConflictAlert({ saving, onOverwrite, onDiscard }: {
  saving: boolean;
  onOverwrite: () => void;
  onDiscard: () => void;
}) {
  const t = useT();
  return (
    <Alert variant="destructive" className={`${STRIP} border-destructive/30 bg-destructive/10`}>
      <AlertTriangle />
      <AlertTitle className="text-xs">{t('files.conflictTitle')}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center gap-2 text-xs">
        <span>{t('files.conflictDescription')}</span>
        <span className="flex gap-1.5">
          <Button variant="outline" size="xs" disabled={saving} onClick={onOverwrite}>{t('files.conflictKeepMine')}</Button>
          <Button variant="ghost" size="xs" disabled={saving} onClick={onDiscard}>{t('files.conflictLoadLatest')}</Button>
        </span>
      </AlertDescription>
    </Alert>
  );
}
