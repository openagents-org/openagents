'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Mic } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import type { DictationHeard, DictationPhase } from '@/lib/voice/use-dictation';

/** How long the last result stays on screen once nothing more is happening. */
const RESULT_MS = 6_000;

/**
 * Says what dictation is doing: listening, then what it heard. It sits at the
 * top of the window, above everything, and goes away a few seconds after the
 * last result. It takes no clicks.
 */
export function DictationStatus({ phase, heard }: { phase: DictationPhase; heard: DictationHeard | null }) {
  const t = useT();
  // The last result fades once it has been read; a new recording brings the bar back.
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!heard) return;
    setFresh(true);
    const timer = setTimeout(() => setFresh(false), Math.max(0, heard.at + RESULT_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [heard]);
  if (typeof document === 'undefined') return null;
  const busy = phase !== 'idle';
  if (!busy && !(fresh && heard)) return null;
  return createPortal(
    <div
      role="status"
      aria-live="polite"
      data-dictation-status
      className="pointer-events-none fixed top-2 left-1/2 z-[100] flex max-w-[min(36rem,90vw)] -translate-x-1/2 items-center gap-3 rounded-full border bg-popover/95 py-2 pr-5 pl-3 text-sm text-popover-foreground shadow-lg backdrop-blur"
    >
      <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground', phase === 'hearing' && 'animate-pulse')}>
        <Mic className="size-4" />
      </span>
      <span className="flex min-w-0 flex-col">
        {busy || !heard ? (
          <span className="truncate font-medium">{t(`dictation.${phase}` as 'dictation.hearing')}</span>
        ) : heard.transcript ? (
          <>
            <span className="truncate text-muted-foreground">“{heard.transcript}”</span>
            <span className="truncate font-medium">{t('dictation.added')}</span>
          </>
        ) : (
          <span className="truncate font-medium">{t('dictation.notUnderstood')}</span>
        )}
      </span>
    </div>,
    document.body,
  );
}
