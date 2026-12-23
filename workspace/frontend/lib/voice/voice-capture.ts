/**
 * Microphone capture for voice control. Speech is recorded only while the talk
 * key is held: from a moment before it went down to a moment after it came up,
 * handed over as one 16 kHz WAV. Nothing leaves the browser until then.
 */

const TARGET_RATE = 16_000;
const FRAME = 1024;                 // samples per frame at the microphone's rate
const PRE_ROLL_MS = 250;            // audio kept from before the key went down: people start speaking as they press
const POST_ROLL_MS = 250;           // and stop pressing as they finish the last word
export const MIN_HOLD_MS = 300;     // a shorter press is a slip, not speech
export const MAX_HOLD_MS = 300_000; // five minutes; the server takes a few seconds more

export interface VoiceCaptureEvents {
  /** One finished recording. */
  onClip: (wav: Blob, seconds: number) => void;
  /** The press was too short to be speech. */
  onTooShort?: () => void;
  /** The recording reached its longest length and was cut there, with the key still down. */
  onCutOff?: () => void;
}

/** Collects the frames of one held press. Kept free of browser audio objects so it can be tested. */
export class HoldRecorder {
  private preRoll: Float32Array[] = [];
  private clip: Float32Array[] | null = null;
  private heldMs = 0;
  private tailMs: number | null = null;       // counts down after the key came up
  private readonly frameMs: number;

  constructor(private readonly rate: number, private readonly events: { onClip: (samples: Float32Array) => void; onTooShort?: () => void; onCutOff?: () => void }) {
    this.frameMs = (FRAME / rate) * 1000;
  }

  get recording() { return this.clip !== null && this.tailMs === null; }

  /** The talk key went down. */
  begin() {
    if (this.clip && this.tailMs === null) return;
    if (this.clip) this.finish();              // a new press during the last one's tail: hand that one over first
    this.clip = this.preRoll; this.preRoll = []; this.heldMs = 0; this.tailMs = null;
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
    if (this.tailMs !== null) {
      this.tailMs -= this.frameMs;
      if (this.tailMs <= 0) this.finish();
      return;
    }
    this.heldMs += this.frameMs;
    if (this.heldMs >= MAX_HOLD_MS) { this.finish(); this.events.onCutOff?.(); }
  }

  private finish() {
    const frames = this.clip;
    this.clip = null; this.tailMs = null; this.heldMs = 0;
    if (!frames?.length) return;
    const samples = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const f of frames) { samples.set(f, at); at += f.length; }
    this.events.onClip(samples);
  }
}

/** Mono samples at any rate → 16 kHz, 16-bit WAV. */
export function encodeWav(samples: Float32Array, rate: number): Blob {
  const ratio = rate / TARGET_RATE;
  const length = Math.floor(samples.length / ratio);
  const view = new DataView(new ArrayBuffer(44 + length * 2));
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_RATE, true); view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i++) {
    // Average the source samples that fall into this output sample: a plain low-pass, enough for speech.
    const from = Math.floor(i * ratio), to = Math.max(from + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = from; j < to; j++) sum += samples[j] || 0;
    const v = Math.max(-1, Math.min(1, sum / (to - from)));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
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

  constructor(private readonly events: VoiceCaptureEvents) {}

  /** How loud the microphone is right now, 0 to 1, for a level display. Ordinary speech sits around the middle. */
  get level() { return this.loudness; }

  private hear(frame: Float32Array) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    // Loudness on a decibel scale: -55 dB and below reads 0, -12 dB and above reads 1.
    const db = 10 * Math.log10(sum / frame.length + 1e-10);
    this.loudness = Math.max(0, Math.min(1, (db + 55) / 43));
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
    const recorder = new HoldRecorder(rate, {
      onClip: (samples) => this.events.onClip(encodeWav(samples, rate), samples.length / rate),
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

  /** The talk key went down: record from here (and a moment before). */
  begin() { this.recorder?.begin(); }
  /** The talk key came up: the recording is handed over a moment later. */
  end() { this.recorder?.end(); }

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
