'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceApi } from '@/lib/api';
import { VoiceCapture } from '@/lib/voice/voice-capture';
import type { VoiceScreen } from '@/lib/voice/types';

/** idle → starting (asking for the microphone) → hearing (recording) → working (being written out) → idle. */
export type DictationPhase = 'idle' | 'starting' | 'hearing' | 'working';

export interface DictationHeard {
  transcript: string;
  at: number;
}

export type DictationProblem = 'microphone' | 'server' | 'short' | 'long';

/** The microphone is let go after this long without use; the next start opens it again. */
const KEEP_OPEN_MS = 120_000;
/** How long to wait for the text of one recording: five minutes of speech is a 10 MB upload plus about ten seconds of work. */
const DICTATION_ANSWER_MS = 120_000;

/** Whether the server has a speech server set up. Asked once per page, not once per message box. */
let configured: Promise<boolean> | null = null;
function dictationConfigured(): Promise<boolean> {
  if (!configured) {
    configured = workspaceApi.getVoiceConfig().then((c) => !!c.enabled).catch(() => { configured = null; return false; });
  }
  return configured;
}

/**
 * Dictation for a message box, as a switch: `toggle` starts recording and the
 * next `toggle` ends it; the recording goes to the speech server and what it
 * heard is handed to `onText`. Nothing is carried out or sent. Recordings are
 * written out one after another. The microphone is asked for at the first
 * start, never before.
 */
export function useDictation({ context, onText, onProblem }: {
  /** Names on screen, so the recogniser spells them right. */
  context: () => VoiceScreen;
  onText: (text: string) => void;
  onProblem: (problem: DictationProblem) => void;
}) {
  const [available, setAvailable] = useState(false);
  const [starting, setStarting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState(0);
  // Between the switch going off and the recording being handed over (its last quarter second): already "working".
  const [closing, setClosing] = useState(false);
  const [heard, setHeard] = useState<DictationHeard | null>(null);

  const contextRef = useRef(context); contextRef.current = context;
  const textRef = useRef(onText); textRef.current = onText;
  const problemRef = useRef(onProblem); problemRef.current = onProblem;
  const captureRef = useRef<VoiceCapture | null>(null);
  const readyRef = useRef(false);            // the microphone is open
  const onRef = useRef(false);               // the switch is on
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const idleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    dictationConfigured().then((yes) => { if (!cancelled) setAvailable(yes); });
    return () => { cancelled = true; };
  }, []);

  const letGo = useCallback(() => {
    if (idleRef.current) clearTimeout(idleRef.current);
    idleRef.current = null;
    captureRef.current?.stop();
    captureRef.current = null; readyRef.current = false; onRef.current = false;
    setStarting(false); setRecording(false); setClosing(false);
  }, []);

  const keepOpen = useCallback(() => {
    if (idleRef.current) clearTimeout(idleRef.current);
    idleRef.current = setTimeout(() => { if (!onRef.current) letGo(); }, KEEP_OPEN_MS);
  }, [letGo]);

  const handle = useCallback((wav: Blob) => {
    setPending((n) => n + 1);
    chainRef.current = chainRef.current.then(async () => {
      try {
        const result = await workspaceApi.voiceCommand(wav, contextRef.current(), AbortSignal.timeout(DICTATION_ANSWER_MS));
        const said = (result.transcript || '').trim();
        if (said) textRef.current(said);
        setHeard({ transcript: said, at: Date.now() });
      } catch {
        problemRef.current('server');
      } finally {
        setPending((n) => Math.max(0, n - 1));
      }
    });
  }, []);

  const start = useCallback(async () => {
    if (onRef.current) return;
    onRef.current = true;
    keepOpen();
    if (captureRef.current) {
      if (readyRef.current) { captureRef.current.begin(); setRecording(true); }
      return;                                  // still opening: it begins when ready, if the switch is still on
    }
    const capture = new VoiceCapture({
      onClip: (wav) => { keepOpen(); setClosing(false); handle(wav); },
      onTooShort: () => { setClosing(false); problemRef.current('short'); },
      onCutOff: () => { onRef.current = false; setRecording(false); problemRef.current('long'); },
    });
    captureRef.current = capture;
    setStarting(true);
    try {
      await capture.start();
      if (captureRef.current !== capture) return;
      readyRef.current = true; setStarting(false);
      if (onRef.current) { capture.begin(); setRecording(true); }
    } catch {
      if (captureRef.current === capture) { letGo(); problemRef.current('microphone'); }
    }
  }, [handle, keepOpen, letGo]);

  const stop = useCallback(() => {
    if (!onRef.current) return;
    onRef.current = false;
    setRecording(false);
    if (readyRef.current) { setClosing(true); captureRef.current?.end(); }
  }, []);

  /** One click or key press: starts recording, or ends it and has it written out. */
  const toggle = useCallback(() => { if (onRef.current) stop(); else void start(); }, [start, stop]);

  // The microphone is released when the message box goes away.
  useEffect(() => letGo, [letGo]);

  /** The microphone's loudness right now, 0 to 1. Read each frame by the level display; it is not React state. */
  const level = useCallback(() => captureRef.current?.level ?? 0, []);

  const phase: DictationPhase = recording ? 'hearing' : starting ? 'starting' : pending > 0 || closing ? 'working' : 'idle';
  return { available, phase, heard, toggle, level };
}
