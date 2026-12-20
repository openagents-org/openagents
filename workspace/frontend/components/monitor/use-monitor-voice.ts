'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceApi } from '@/lib/api';
import { VoiceCapture } from '@/lib/voice/voice-capture';
import type { VoiceAction, VoiceScreen } from '@/lib/voice/types';

/** idle → starting (asking for the microphone) → hearing (the talk key is down) → working (the phrase is being resolved) → idle. */
export type VoicePhase = 'idle' | 'starting' | 'hearing' | 'working';

export interface VoiceHeard {
  transcript: string;
  /** What was done about it, in words; null when nothing was. */
  outcome: string | null;
  at: number;
}

export type VoiceProblem = 'microphone' | 'server' | 'action' | 'short' | 'long';

/** The microphone is let go after this long without a press; the next press opens it again. */
const KEEP_OPEN_MS = 120_000;

/**
 * Voice control for the monitor view, held like a walkie-talkie: speech is
 * recorded while the talk key is down and sent when it comes up, together with
 * the current screen; `perform` carries out what comes back. Phrases are
 * handled one after another, each against the screen as the previous one left it.
 * The microphone is asked for at the first press, never before.
 */
export function useMonitorVoice({ screen, perform, onProblem }: {
  screen: () => VoiceScreen;
  perform: (action: VoiceAction, transcript: string) => Promise<string | null>;
  onProblem: (problem: VoiceProblem) => void;
}) {
  const [available, setAvailable] = useState(false);
  const [starting, setStarting] = useState(false);
  const [holding, setHolding] = useState(false);
  const [pending, setPending] = useState(0);
  const [heard, setHeard] = useState<VoiceHeard | null>(null);

  const screenRef = useRef(screen); screenRef.current = screen;
  const performRef = useRef(perform); performRef.current = perform;
  const problemRef = useRef(onProblem); problemRef.current = onProblem;
  const captureRef = useRef<VoiceCapture | null>(null);
  const readyRef = useRef(false);            // the microphone is open
  const downRef = useRef(false);             // the talk key is down
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const idleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    workspaceApi.getVoiceConfig().then((c) => { if (!cancelled) setAvailable(!!c.enabled); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const letGo = useCallback(() => {
    if (idleRef.current) clearTimeout(idleRef.current);
    idleRef.current = null;
    captureRef.current?.stop();
    captureRef.current = null; readyRef.current = false; downRef.current = false;
    setStarting(false); setHolding(false);
  }, []);

  const keepOpen = useCallback(() => {
    if (idleRef.current) clearTimeout(idleRef.current);
    idleRef.current = setTimeout(() => { if (!downRef.current) letGo(); }, KEEP_OPEN_MS);
  }, [letGo]);

  const handle = useCallback((wav: Blob) => {
    setPending((n) => n + 1);
    chainRef.current = chainRef.current.then(async () => {
      try {
        const result = await workspaceApi.voiceCommand(wav, screenRef.current(), AbortSignal.timeout(30_000));
        let outcome: string | null = null;
        try {
          outcome = await performRef.current(result.action, result.transcript);
        } catch {
          // Understood, but the app could not do it (for example a message the thread refused).
          problemRef.current('action');
        }
        setHeard({ transcript: result.transcript, outcome, at: Date.now() });
      } catch {
        problemRef.current('server');
      } finally {
        setPending((n) => Math.max(0, n - 1));
      }
    });
  }, []);

  /** The talk key went down. */
  const press = useCallback(async () => {
    if (downRef.current) return;
    downRef.current = true;
    keepOpen();
    if (captureRef.current) {
      if (readyRef.current) { captureRef.current.begin(); setHolding(true); }
      return;                                  // still opening: it begins when ready, if the key is still down
    }
    const capture = new VoiceCapture({
      onClip: (wav) => { keepOpen(); handle(wav); },
      onTooShort: () => problemRef.current('short'),
      onCutOff: () => { setHolding(false); problemRef.current('long'); },
    });
    captureRef.current = capture;
    setStarting(true);
    try {
      await capture.start();
      if (captureRef.current !== capture) return;
      readyRef.current = true; setStarting(false);
      // Whatever was said while the browser asked for the microphone was not recorded: say so rather than send half of it.
      if (downRef.current) { capture.begin(); setHolding(true); }
    } catch {
      if (captureRef.current === capture) { letGo(); problemRef.current('microphone'); }
    }
  }, [handle, keepOpen, letGo]);

  /** The talk key came up. */
  const release = useCallback(() => {
    if (!downRef.current) return;
    downRef.current = false;
    setHolding(false);
    if (readyRef.current) captureRef.current?.end();
  }, []);

  /** One click or key press: starts listening, or ends it and hands the recording over. */
  const toggle = useCallback(() => { if (downRef.current) release(); else void press(); }, [press, release]);

  /** Replaces what the status line says was done about the last phrase (for an outcome that arrives later). */
  const report = useCallback((outcome: string) => setHeard((h) => ({ transcript: h?.transcript || '', outcome, at: Date.now() })), []);

  // The microphone is released when the monitor view goes away.
  useEffect(() => letGo, [letGo]);

  const phase: VoicePhase = holding ? 'hearing' : starting ? 'starting' : pending > 0 ? 'working' : 'idle';
  return { available, phase, heard, press, release, toggle, report };
}
