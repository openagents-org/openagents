'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceApi } from '@/lib/api';
import { VoiceCapture } from '@/lib/voice/voice-capture';
import type { VoiceAction, VoiceScreen } from '@/lib/voice/types';

/** off → starting (asking for the microphone) → listening ⇄ hearing (someone is speaking); `working` while a phrase is being resolved. */
export type VoicePhase = 'off' | 'starting' | 'listening' | 'hearing' | 'working';

export interface VoiceHeard {
  transcript: string;
  /** What was done about it, in words; null when nothing was. */
  outcome: string | null;
  at: number;
}

export type VoiceProblem = 'microphone' | 'server' | 'action';

/**
 * Voice control for the monitor view. While on, every spoken phrase is sent
 * with the current screen and the action that comes back is carried out by
 * `perform`. Phrases are handled one after another, each against the screen
 * as the previous one left it.
 */
export function useMonitorVoice({ screen, perform, onProblem }: {
  screen: () => VoiceScreen;
  perform: (action: VoiceAction, transcript: string) => Promise<string | null>;
  onProblem: (problem: VoiceProblem) => void;
}) {
  const [available, setAvailable] = useState(false);
  const [on, setOn] = useState(false);
  const [starting, setStarting] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [pending, setPending] = useState(0);
  const [heard, setHeard] = useState<VoiceHeard | null>(null);

  const screenRef = useRef(screen); screenRef.current = screen;
  const performRef = useRef(perform); performRef.current = perform;
  const problemRef = useRef(onProblem); problemRef.current = onProblem;
  const captureRef = useRef<VoiceCapture | null>(null);
  const chainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    let cancelled = false;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    workspaceApi.getVoiceConfig().then((c) => { if (!cancelled) setAvailable(!!c.enabled); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const stop = useCallback(() => {
    captureRef.current?.stop();
    captureRef.current = null;
    setOn(false); setStarting(false); setSpeaking(false);
  }, []);

  const start = useCallback(async () => {
    if (captureRef.current) return;
    const capture = new VoiceCapture({
      onSpeaking: setSpeaking,
      onPhrase: (wav) => {
        setPending((n) => n + 1);
        chainRef.current = chainRef.current.then(async () => {
          try {
            if (captureRef.current !== capture) return;      // switched off while this phrase waited
            const result = await workspaceApi.voiceCommand(wav, screenRef.current(), AbortSignal.timeout(25_000));
            if (captureRef.current !== capture) return;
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
      },
    });
    captureRef.current = capture;
    setOn(true); setStarting(true); setHeard(null);
    try {
      await capture.start();
      if (captureRef.current === capture) setStarting(false);
    } catch {
      if (captureRef.current === capture) { stop(); problemRef.current('microphone'); }
    }
  }, [stop]);

  const toggle = useCallback(() => { if (captureRef.current) stop(); else void start(); }, [start, stop]);

  // The microphone is released when the monitor view goes away.
  useEffect(() => () => { captureRef.current?.stop(); captureRef.current = null; }, []);

  /** Replaces what the status line says was done about the last phrase (for an outcome that arrives later). */
  const report = useCallback((outcome: string) => setHeard((h) => (h ? { ...h, outcome, at: Date.now() } : h)), []);

  const phase: VoicePhase = !on ? 'off' : starting ? 'starting' : speaking ? 'hearing' : pending > 0 ? 'working' : 'listening';
  return { available, on, phase, heard, toggle, stop, report };
}
