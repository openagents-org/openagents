/**
 * Microphone capture for voice commands: listens continuously, finds where one
 * spoken phrase starts and ends, and hands each phrase over as a 16 kHz WAV.
 * Nothing leaves the browser until a phrase has ended.
 */

const TARGET_RATE = 16_000;
const FRAME = 1024;                 // samples per analysis frame at the microphone's rate
const PRE_ROLL_MS = 300;            // audio kept from before speech was detected, so the first sound is not cut
const END_SILENCE_MS = 650;         // this much quiet ends a phrase
const MIN_SPEECH_MS = 180;          // shorter bursts (a click, a cough) are dropped
const MAX_PHRASE_MS = 25_000;
const MIN_THRESHOLD = 0.012;        // RMS floor for "someone is speaking"

export interface VoiceCaptureEvents {
  onPhrase: (wav: Blob, seconds: number) => void;
  onSpeaking?: (speaking: boolean) => void;
}

/** Decides, frame by frame, where a phrase starts and ends. Kept free of browser audio objects so it can be tested. */
export class PhraseDetector {
  private noise = 0.004;
  private preRoll: Float32Array[] = [];
  private phrase: Float32Array[] = [];
  private speaking = false;
  private loudRun = 0;
  private quietMs = 0;
  private voicedMs = 0;
  private readonly frameMs: number;

  constructor(private readonly rate: number, private readonly events: { onPhrase: (samples: Float32Array) => void; onSpeaking?: (speaking: boolean) => void }) {
    this.frameMs = (FRAME / rate) * 1000;
  }

  push(frame: Float32Array) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    const loud = rms > Math.max(MIN_THRESHOLD, this.noise * 3);

    if (!this.speaking) {
      // The quiet level follows the room slowly, so a fan or a hum does not count as speech.
      if (!loud) this.noise = this.noise * 0.95 + rms * 0.05;
      this.preRoll.push(frame);
      const keep = Math.ceil(PRE_ROLL_MS / this.frameMs);
      if (this.preRoll.length > keep) this.preRoll.shift();
      this.loudRun = loud ? this.loudRun + 1 : 0;
      if (this.loudRun >= 2) {
        this.speaking = true;
        this.phrase = this.preRoll;
        this.preRoll = [];
        this.quietMs = 0;
        this.voicedMs = this.frameMs * 2;
        this.events.onSpeaking?.(true);
      }
      return;
    }

    this.phrase.push(frame);
    if (loud) { this.quietMs = 0; this.voicedMs += this.frameMs; }
    else this.quietMs += this.frameMs;
    if (this.quietMs >= END_SILENCE_MS || this.phrase.length * this.frameMs >= MAX_PHRASE_MS) this.finish();
  }

  private finish() {
    const frames = this.phrase;
    const voiced = this.voicedMs;
    this.speaking = false; this.phrase = []; this.loudRun = 0; this.quietMs = 0; this.voicedMs = 0;
    this.events.onSpeaking?.(false);
    if (voiced < MIN_SPEECH_MS) return;
    const samples = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const f of frames) { samples.set(f, at); at += f.length; }
    this.events.onPhrase(samples);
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

export class VoiceCapture {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private stopped = false;

  constructor(private readonly events: VoiceCaptureEvents) {}

  /** Asks for the microphone and starts listening. Rejects when the microphone is refused or missing. */
  async start(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (this.stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
    this.stream = stream;
    const context = new AudioContext();
    this.context = context;
    const rate = context.sampleRate;
    const detector = new PhraseDetector(rate, {
      onSpeaking: this.events.onSpeaking,
      onPhrase: (samples) => this.events.onPhrase(encodeWav(samples, rate), samples.length / rate),
    });
    const source = context.createMediaStreamSource(stream);
    // Nothing is played back: the graph ends in a silent gain, which keeps the nodes running.
    const sink = context.createGain();
    sink.gain.value = 0;
    sink.connect(context.destination);
    try {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      const node = new AudioWorkletNode(context, 'oa-voice-frames');
      node.port.onmessage = (e) => { if (!this.stopped) detector.push(e.data as Float32Array); };
      source.connect(node).connect(sink);
    } catch {
      // Worklets from a blob can be refused by a page's content rules; the older node does the same job.
      const node = context.createScriptProcessor(FRAME, 1, 1);
      node.onaudioprocess = (e) => { if (!this.stopped) detector.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
      source.connect(node).connect(sink);
    }
    if (context.state === 'suspended') await context.resume();
  }

  stop() {
    this.stopped = true;
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.context?.close().catch(() => {});
    this.stream = null;
    this.context = null;
  }
}
