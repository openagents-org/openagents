/**
 * Microphone capture for dictation. Speech is recorded only while the switch is
 * on: from a moment before it went on to a moment after it went off. A long
 * recording is handed over in pieces while the person is still speaking, each
 * cut in a pause, so that only the last few seconds are left to write out when
 * they stop. A piece after the first begins a few seconds before its cut, so
 * the recogniser hears the words across the cut together (see pieces.ts for
 * how the two texts are joined). Each piece is 16 kHz mono: Opus where the browser can encode it
 * and the server takes it, WAV otherwise.
 */
import { encodeOpus } from './opus';

const TARGET_RATE = 16_000;
const FRAME = 1024;                 // samples per frame at the microphone's rate
const PRE_ROLL_MS = 250;            // audio kept from before the key went down: people start speaking as they press
const POST_ROLL_MS = 250;           // and stop pressing as they finish the last word
export const MIN_HOLD_MS = 300;     // a shorter press is a slip, not speech
export const MAX_HOLD_MS = 300_000; // five minutes; the server takes a few seconds more
// Pieces. Measured on six recordings of 84 to 293 s (speech server: Qwen3-ASR 1.7B): cutting in the first pause after
// 8 s left 0.2 to 0.7 s of recognising to do after the person stopped, against 5 to 10 s for the whole recording at once,
// and word errors went from 9.4% to 10.1%. Pieces of 10 to 20 s cut without waiting for a pause: 9.6%, 0.7 to 1.4 s.
export const PIECE_MIN_MS = 8_000;  // no cut before this much of a piece: the recogniser does better with a sentence or two
export const PIECE_MAX_MS = 20_000; // nobody paused: cut anyway, at the quietest moment since PIECE_MIN_MS
const PAUSE_MS = 300;               // a pause is this long ...
const PAUSE_LEVEL = 0.08;           // ... at under this share of the piece's average loudness
// A pause is no sign of a sentence ending: of 51 cuts in real dictations, the recogniser put a full stop at 50 and
// only 9 were there when the two pieces were recognised as one ("limit to 30. Two GPUs"). So the next piece starts
// again this far before the cut, at the quietest moment in that stretch. With it, 75 differences from the two
// recognised as one instead of 165; 2 s back gave 114. It costs the last piece about 0.2 s more recognising.
const OVERLAP_MIN_MS = 3_500;
const OVERLAP_MAX_MS = 5_000;

// No sound. A muted or wrong microphone gives a recording of nothing, and the person waits for text that never comes
// (one account's only try: 54 s at the level of a silent room). Measured on 120 real pieces of 5 s or more: asking for
// a fifth of a second of sound within the first five seconds wrongly flags 1 of 99 pieces with speech and catches 20
// of 21 silent ones; at 3 s it wrongly flags 9. The flag clears the moment enough sound has come in.
const SOUND_LEVEL = 0.3;            // on the level display's scale: about -42 dB, well under quiet speech
const SOUND_MS = 200;               // this much of it, in all, counts as sound coming in
const NO_SOUND_AFTER_MS = 5_000;    // people start speaking as they click; this long with nothing is a microphone problem

/** Watches one recording for sound. Kept free of browser audio objects so it can be tested. */
export class SoundWatch {
  private on = false;
  private ms = 0;                   // how long the recording has run
  private loudMs = 0;               // how much of that was sound

  begin() { this.on = true; this.ms = 0; this.loudMs = 0; }
  end() { this.on = false; }
  /** One frame of `frameMs` at `level` (0 to 1, the level display's scale). */
  hear(level: number, frameMs: number) {
    if (!this.on) return;
    this.ms += frameMs;
    if (level >= SOUND_LEVEL) this.loudMs += frameMs;
  }
  /** Sound has come in during this recording (or the last one, once it has ended). */
  get heard() { return this.loudMs >= SOUND_MS; }
  /** Recording for a while now and still no sound. */
  get noSound() { return this.on && this.ms >= NO_SOUND_AFTER_MS && !this.heard; }
}

export interface VoiceCaptureEvents {
  /** One piece of a recording, in the order spoken. `audio` may still be encoding; `first` and `last` say where the piece
   *  sits in its recording (a short recording is one piece that is both), `overlap` how many of its seconds repeat the
   *  end of the piece before, `sound` whether any sound has come in during the recording so far. */
  onClip: (audio: Promise<Blob>, seconds: number, at: { first: boolean; last: boolean; overlap: number; sound: boolean }) => void;
  /** The press was too short to be speech. */
  onTooShort?: () => void;
  /** The recording reached its longest length and was cut there, with the key still down. */
  onCutOff?: () => void;
}

/** Collects the frames of one held press. Kept free of browser audio objects so it can be tested. */
export class HoldRecorder {
  private preRoll: Float32Array[] = [];
  private clip: Float32Array[] | null = null;
  private levels: number[] = [];              // loudness of each frame in `clip`
  private pieces = 0;                         // pieces already handed over from this press
  private lead = 0;                           // frames at the start of `clip` that repeat the end of the piece before
  private heldMs = 0;
  private tailMs: number | null = null;       // counts down after the key came up
  private readonly frameMs: number;

  constructor(private readonly rate: number, private readonly events: {
    /** The end of a press: everything since the last piece, or the whole press when there was none. */
    onClip: (samples: Float32Array, first: boolean, overlapSeconds: number) => void;
    /** A piece cut off while the key is still down. Without this the press is never cut. */
    onPiece?: (samples: Float32Array, first: boolean, overlapSeconds: number) => void;
    onTooShort?: () => void; onCutOff?: () => void;
  }) {
    this.frameMs = (FRAME / rate) * 1000;
  }

  get recording() { return this.clip !== null && this.tailMs === null; }

  /** The talk key went down. */
  begin() {
    if (this.clip && this.tailMs === null) return;
    if (this.clip) this.finish();              // a new press during the last one's tail: hand that one over first
    this.clip = this.preRoll; this.preRoll = []; this.heldMs = 0; this.tailMs = null;
    this.levels = this.clip.map(loudness); this.pieces = 0; this.lead = 0;
  }

  /** The talk key came up. */
  end() {
    if (!this.clip || this.tailMs !== null) return;
    if (this.heldMs < MIN_HOLD_MS) { this.clip = null; this.events.onTooShort?.(); return; }
    this.tailMs = POST_ROLL_MS;
  }

  push(frame: Float32Array) {
    if (!this.clip) {
      this.preRoll.push(frame);
      if (this.preRoll.length > Math.ceil(PRE_ROLL_MS / this.frameMs)) this.preRoll.shift();
      return;
    }
    this.clip.push(frame);
    this.levels.push(loudness(frame));
    if (this.tailMs !== null) {
      this.tailMs -= this.frameMs;
      if (this.tailMs <= 0) this.finish();
      return;
    }
    this.heldMs += this.frameMs;
    if (this.heldMs >= MAX_HOLD_MS) { this.finish(); this.events.onCutOff?.(); return; }
    if (this.events.onPiece) this.cutIfDue();
  }

  /** Hands over the piece so far when the speaker has just paused, or when the piece has reached its longest length. */
  private cutIfDue() {
    const levels = this.levels, n = levels.length, lead = this.lead;
    // Lengths count what is new in this piece, not what it repeats of the last one.
    const least = lead + Math.ceil(PIECE_MIN_MS / this.frameMs), win = Math.max(1, Math.round(PAUSE_MS / this.frameMs));
    if (n < least || n < win) return;
    const mean = (from: number, to: number) => { let sum = 0; for (let i = from; i < to; i++) sum += levels[i]; return sum / (to - from); };
    let cut = -1;
    if (mean(n - win, n) < PAUSE_LEVEL * mean(0, n)) cut = n - (win >> 1);         // in the middle of the pause just heard
    else if (n >= lead + Math.ceil(PIECE_MAX_MS / this.frameMs)) {
      let quietest = Infinity;
      for (let i = least; i + win <= n; i++) { const m = mean(i, i + win); if (m < quietest) { quietest = m; cut = i + (win >> 1); } }
    }
    if (cut <= 0 || !this.clip) return;
    const piece = this.clip.slice(0, cut);
    // The next piece begins before the cut, at the quietest moment 3.5 to 5 s back (never in what this piece repeats).
    const far = Math.max(lead, cut - Math.round(OVERLAP_MAX_MS / this.frameMs)), near = Math.max(far, cut - Math.round(OVERLAP_MIN_MS / this.frameMs));
    let from = far, quietest = Infinity;
    for (let i = far; i <= near && i + win <= cut; i++) { const m = mean(i, i + win); if (m < quietest) { quietest = m; from = i + (win >> 1); } }
    this.clip = this.clip.slice(from); this.levels = levels.slice(from); this.lead = cut - from;
    this.events.onPiece!(joined(piece), this.pieces++ === 0, lead * this.frameMs / 1000);
  }

  private finish() {
    const frames = this.clip, first = this.pieces === 0, lead = this.lead;
    this.clip = null; this.levels = []; this.pieces = 0; this.lead = 0; this.tailMs = null; this.heldMs = 0;
    if (!frames?.length) return;
    this.events.onClip(joined(frames), first, lead * this.frameMs / 1000);
  }
}

/** A frame's loudness: its mean absolute sample. */
function loudness(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += Math.abs(frame[i]);
  return frame.length ? sum / frame.length : 0;
}

function joined(frames: Float32Array[]): Float32Array {
  const samples = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) { samples.set(f, at); at += f.length; }
  return samples;
}

/** Mono samples at any rate → 16 kHz, each sample within -1..1. */
export function to16k(samples: Float32Array, rate: number): Float32Array {
  const ratio = rate / TARGET_RATE;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    // Average the source samples that fall into this output sample: a plain low-pass, enough for speech.
    const from = Math.floor(i * ratio), to = Math.max(from + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = from; j < to; j++) sum += samples[j] || 0;
    out[i] = Math.max(-1, Math.min(1, sum / (to - from)));
  }
  return out;
}

/** Mono samples at any rate → 16 kHz, 16-bit WAV. */
export function encodeWav(samples: Float32Array, rate: number): Blob {
  const mono = to16k(samples, rate);
  const length = mono.length;
  const view = new DataView(new ArrayBuffer(44 + length * 2));
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_RATE, true); view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i++) {
    const v = mono[i];
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

/** Mono samples at any rate → Opus when asked for and the browser can, WAV otherwise (32 KB a second against about 3). */
export async function encodeClip(samples: Float32Array, rate: number, opus: boolean): Promise<Blob> {
  if (opus) {
    try {
      const small = await encodeOpus(to16k(samples, rate));
      if (small) return small;
    } catch { /* this browser's encoder failed: WAV always works */ }
  }
  return encodeWav(samples, rate);
}

const WORKLET = `
class Frames extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(${FRAME}); this.at = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.at++] = ch[i];
      if (this.at === ${FRAME}) { this.port.postMessage(this.buf.slice(0)); this.at = 0; }
    }
    return true;
  }
}
registerProcessor('oa-voice-frames', Frames);`;

/** The open microphone. It stays open between presses so the next one starts at once; `stop` releases it. */
export class VoiceCapture {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private recorder: HoldRecorder | null = null;
  private stopped = false;
  private loudness = 0;
  private frameMs = 21;
  private readonly sound = new SoundWatch();

  /** `opus`: the server takes Opus, so send that where this browser can encode it. */
  constructor(private readonly events: VoiceCaptureEvents, private readonly options: { opus?: boolean } = {}) {}

  /** How loud the microphone is right now, 0 to 1, for a level display. Ordinary speech sits around the middle. */
  get level() { return this.loudness; }
  /** The recording has run for a few seconds and no sound has come in: the microphone is muted, or not the right one. */
  get noSound() { return this.sound.noSound; }

  private hear(frame: Float32Array) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    // Loudness on a decibel scale: -55 dB and below reads 0, -12 dB and above reads 1.
    const db = 10 * Math.log10(sum / frame.length + 1e-10);
    this.loudness = Math.max(0, Math.min(1, (db + 55) / 43));
    this.sound.hear(this.loudness, this.frameMs);
    this.recorder?.push(frame);
  }

  /** Asks for the microphone and opens it. Rejects when the microphone is refused or missing. */
  async start(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (this.stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
    this.stream = stream;
    const context = new AudioContext();
    this.context = context;
    const rate = context.sampleRate;
    this.frameMs = (FRAME / rate) * 1000;
    const hand = (samples: Float32Array, first: boolean, last: boolean, overlap: number) =>
      this.events.onClip(encodeClip(samples, rate, !!this.options.opus), samples.length / rate, { first, last, overlap, sound: this.sound.heard });
    const recorder = new HoldRecorder(rate, {
      onClip: (samples, first, overlap) => hand(samples, first, true, overlap),
      onPiece: (samples, first, overlap) => hand(samples, first, false, overlap),
      onTooShort: () => this.events.onTooShort?.(),
      onCutOff: () => this.events.onCutOff?.(),
    });
    this.recorder = recorder;
    const source = context.createMediaStreamSource(stream);
    // Nothing is played back: the graph ends in a silent gain, which keeps the nodes running.
    const sink = context.createGain();
    sink.gain.value = 0;
    sink.connect(context.destination);
    try {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      const node = new AudioWorkletNode(context, 'oa-voice-frames');
      node.port.onmessage = (e) => { if (!this.stopped) this.hear(e.data as Float32Array); };
      source.connect(node).connect(sink);
    } catch {
      // Worklets from a blob can be refused by a page's content rules; the older node does the same job.
      const node = context.createScriptProcessor(FRAME, 1, 1);
      node.onaudioprocess = (e) => { if (!this.stopped) this.hear(new Float32Array(e.inputBuffer.getChannelData(0))); };
      source.connect(node).connect(sink);
    }
    if (context.state === 'suspended') await context.resume();
  }

  /** The switch went on: record from here (and a moment before). */
  begin() { this.recorder?.begin(); this.sound.begin(); }   // the recorder first: it hands over a recording still in its tail
  /** The switch went off: the rest of the recording is handed over a moment later. */
  end() { this.recorder?.end(); this.sound.end(); }

  stop() {
    this.stopped = true;
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.context?.close().catch(() => {});
    this.stream = null;
    this.context = null;
    this.recorder = null;
    this.loudness = 0;
  }
}
