'use client';

import { createPortal } from 'react-dom';
import { Mic } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import type { VoiceHeard, VoicePhase } from './use-monitor-voice';

/**
 * Shows that the view is listening, what it last heard and what it did about
 * it. It sits above everything, the open thread included, because that is
 * where the eyes are while speaking; it takes no clicks.
 */
export function MonitorVoiceStatus({ phase, heard }: { phase: VoicePhase; heard: VoiceHeard | null }) {
  const t = useT();
  if (typeof document === 'undefined' || phase === 'off') return null;
  const state = t(`monitor.voice.${phase}` as 'monitor.voice.listening');
  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed top-2 left-1/2 z-[100] flex max-w-[min(36rem,90vw)] -translate-x-1/2 items-center gap-3 rounded-full border bg-popover/95 py-2 pr-5 pl-3 text-sm text-popover-foreground shadow-lg backdrop-blur"
    >
      <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground', phase === 'hearing' && 'animate-pulse')}>
        <Mic className="size-4" />
      </span>
      <span className="flex min-w-0 flex-col">
        {heard?.transcript ? (
          <>
            <span className="truncate text-muted-foreground">“{heard.transcript}”</span>
            <span className="truncate font-medium">{heard.outcome || t('monitor.voice.notUnderstood')}</span>
          </>
        ) : (
          <span className="truncate font-medium">{state}</span>
        )}
      </span>
      {heard?.transcript && <span className="shrink-0 text-xs text-muted-foreground">{state}</span>}
    </div>,
    document.body,
  );
}
