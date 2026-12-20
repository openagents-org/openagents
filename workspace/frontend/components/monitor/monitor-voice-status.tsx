'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Mic } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import type { VoiceHeard, VoicePhase } from './use-monitor-voice';

/** Something voice control is about to send, waiting for a yes. */
export interface VoiceConfirm {
  /** Where it would go, in words: "Reply to FD arch". */
  summary: string;
  /** The message itself; empty for a new thread with nothing said yet. */
  text: string;
  /** Sends it; returns what was done, in words. */
  run: () => Promise<string | null>;
}

/** How long the last result stays on screen once nothing more is happening. */
const RESULT_MS = 6_000;

/**
 * Says what voice control is doing: recording while the talk key is held, then
 * what it heard and what it did about it. It sits above everything, the open
 * thread included, because that is where the eyes are while speaking, and goes
 * away a few seconds after the last result. It takes no clicks, except while it
 * asks before sending: then it shows the message and offers Send and Cancel.
 */
export function MonitorVoiceStatus({ phase, heard, confirm, onAnswer }: {
  phase: VoicePhase; heard: VoiceHeard | null; confirm?: VoiceConfirm | null; onAnswer?: (yes: boolean) => void;
}) {
  const t = useT();
  // The last result fades once it has been read; a new phrase or a question brings the bar back.
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!heard) return;
    setFresh(true);
    const timer = setTimeout(() => setFresh(false), Math.max(0, heard.at + RESULT_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [heard]);
  if (typeof document === 'undefined') return null;
  const busy = phase !== 'idle';
  if (!busy && !confirm && !(fresh && heard)) return null;
  const state = busy ? t(`monitor.voice.${phase}` as 'monitor.voice.hearing') : '';
  if (confirm) return createPortal(
    <div
      role="alertdialog"
      aria-live="assertive"
      aria-label={confirm.summary}
      data-voice-confirm
      className="fixed top-2 left-1/2 z-[100] flex w-[min(36rem,90vw)] -translate-x-1/2 items-start gap-3 rounded-2xl border bg-popover/95 py-3 pr-3 pl-3 text-sm text-popover-foreground shadow-lg backdrop-blur"
    >
      <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground', phase === 'hearing' && 'animate-pulse')}>
        <Mic className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{confirm.summary}</span>
        {confirm.text && <span className="line-clamp-3 break-words text-muted-foreground">“{confirm.text}”</span>}
        <span className="text-xs text-muted-foreground">{t('monitor.voice.confirmHint')}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="ghost" onClick={() => onAnswer?.(false)}>{t('monitor.voice.confirmCancel')}</Button>
        <Button size="sm" onClick={() => onAnswer?.(true)}>{t('monitor.voice.confirmSend')}</Button>
      </span>
    </div>,
    document.body,
  );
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
        {busy || !heard ? (
          <span className="truncate font-medium">{state}</span>
        ) : (
          <>
            {heard.transcript && <span className="truncate text-muted-foreground">“{heard.transcript}”</span>}
            <span className="truncate font-medium">{heard.outcome || t('monitor.voice.notUnderstood')}</span>
          </>
        )}
      </span>
    </div>,
    document.body,
  );
}
