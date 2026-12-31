'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceApi } from '@/lib/api';
import { VoiceCapture } from '@/lib/voice/voice-capture';
import { glue, joinPieces } from '@/lib/voice/pieces';
import type { VoiceScreen } from '@/lib/voice/types';

/** idle → starting (asking for the microphone) → hearing (recording) → working (being written out) → idle. */
export type DictationPhase = 'idle' | 'starting' | 'hearing' | 'working';

export interface DictationHeard {
  transcript: string;
  at: number;
  /** Nothing was written because no sound came from the microphone at all. */
  noSound?: boolean;
}

export type DictationProblem = 'microphone' | 'server' | 'short' | 'long';

/** The microphone is let go after this long without use; the next start opens it again. */
const KEEP_OPEN_MS = 120_000;
/** How long to wait for the text of one recording: five minutes of speech is a 10 MB upload plus about ten seconds of work. */
const DICTATION_ANSWER_MS = 120_000;

/** Whether the server has a speech server set up, and whether that takes Opus. Asked once per page, not once per message box. */
let configured: Promise<{ enabled: boolean; opus: boolean }> | null = null;
function dictationConfigured(): Promise<{ enabled: boolean; opus: boolean }> {
  if (!configured) {
    configured = workspaceApi.getVoiceConfig().then((c) => ({ enabled: !!c.enabled, opus: c.audio === 'opus' }))
      .catch(() => { configured = null; return { enabled: false, opus: false }; });
  }
  return configured;
}

/**
 * Dictation for a message box, as a switch: `toggle` starts recording and the
 * next `toggle` ends it; the recording goes to the speech server and what it
 * heard is handed to `onText`. Nothing is carried out or sent. A long recording
 * goes in pieces while the person is still speaking, so its text starts to
 * arrive before they stop; pieces and recordings are written out in the order
 * spoken. Pieces overlap, and a piece's text is written once the next piece's
 * text shows where the two join. The microphone is asked for at the first start, never before.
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
  // Recording for a few seconds with no sound coming in (a muted or wrong microphone).
  const [noSound, setNoSound] = useState(false);

  const contextRef = useRef(context); contextRef.current = context;
  const textRef = useRef(onText); textRef.current = onText;
  const problemRef = useRef(onProblem); problemRef.current = onProblem;
  const captureRef = useRef<VoiceCapture | null>(null);
  const readyRef = useRef(false);            // the microphone is open
  const onRef = useRef(false);               // the switch is on
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const opusRef = useRef(false);             // the server takes Opus
  // The language the current recording's first piece was heard in: its later pieces lean the same way.
  const leanRef = useRef<Promise<'en' | 'zh' | undefined>>(Promise.resolve(undefined));
  // Text of the current recording that waits for the next piece before it is written (see pieces.ts).
  const heldRef = useRef('');
  const saidRef = useRef('');                // the last text this recording wrote, for the result line
  const idleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    dictationConfigured().then((c) => { if (!cancelled) { opusRef.current = c.opus; setAvailable(c.enabled); } });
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

  const handle = useCallback((audio: Promise<Blob>, seconds: number, at: { first: boolean; last: boolean; overlap: number; sound: boolean }) => {
    const first = at.first;
    setPending((n) => n + 1);
    // Every piece is sent as soon as it exists; only the writing out waits its turn. A later piece of the same
    // recording waits for the first one's answer (long since there, as pieces are seconds apart) to learn the language.
    const earlier = leanRef.current;
    const answer = (async () => {
      const lean = first ? undefined : await earlier;
      const screen = contextRef.current();
      return workspaceApi.voiceCommand(await audio, lean ? { ...screen, ui_language: lean } : screen, AbortSignal.timeout(DICTATION_ANSWER_MS));
    })();
    if (first) leanRef.current = answer.then((r) => (r.language === 'Chinese' ? 'zh' : r.language === 'English' ? 'en' : undefined), () => undefined);
    answer.catch(() => {});                    // reported below, in its turn
    chainRef.current = chainRef.current.then(async () => {
      if (first) { heldRef.current = ''; saidRef.current = ''; }
      let write = '';
      try {
        const result = await answer;
        const said = (result.transcript || '').trim();
        const joinedUp = joinPieces(heldRef.current, said, seconds > 0 ? at.overlap / seconds : 0);
        write = joinedUp.write;
        heldRef.current = joinedUp.hold;
      } catch {
        write = heldRef.current; heldRef.current = '';   // what was heard before the failure is not lost
        problemRef.current('server');
      } finally {
        if (at.last) { write = glue(write, heldRef.current); heldRef.current = ''; }
        if (write) { textRef.current(write); saidRef.current = write; }
        // The result line speaks for the whole recording: a silent last piece does not make it "nothing was heard".
        if (write || at.last) setHeard({ transcript: write || saidRef.current, at: Date.now(), noSound: !write && !saidRef.current && !at.sound });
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
      onClip: (audio, seconds, at) => { keepOpen(); if (at.last) setClosing(false); handle(audio, seconds, at); },
      onTooShort: () => { setClosing(false); problemRef.current('short'); },
      onCutOff: () => { onRef.current = false; setRecording(false); problemRef.current('long'); },
    }, { opus: opusRef.current });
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

  // While recording, look twice a second whether any sound is coming in.
  useEffect(() => {
    if (!recording) { setNoSound(false); return; }
    const timer = setInterval(() => setNoSound(!!captureRef.current?.noSound), 500);
    return () => clearInterval(timer);
  }, [recording]);

  /** One click or key press: starts recording, or ends it and has it written out. */
  const toggle = useCallback(() => { if (onRef.current) stop(); else void start(); }, [start, stop]);

  // The microphone is released when the message box goes away.
  useEffect(() => letGo, [letGo]);

  /** The microphone's loudness right now, 0 to 1. Read each frame by the level display; it is not React state. */
  const level = useCallback(() => captureRef.current?.level ?? 0, []);

  const phase: DictationPhase = recording ? 'hearing' : starting ? 'starting' : pending > 0 || closing ? 'working' : 'idle';
  return { available, phase, heard, noSound, toggle, level };
}
