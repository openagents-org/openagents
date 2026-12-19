import { describe, expect, it } from 'vitest';
import { PhraseDetector, encodeWav } from './voice-capture';

const RATE = 48_000;
const FRAME = 1024;

function tone(ms: number, level: number) {
  const out = new Float32Array(Math.round((ms / 1000) * RATE));
  for (let i = 0; i < out.length; i++) out[i] = level * Math.sin((2 * Math.PI * 220 * i) / RATE);
  return out;
}

function run(parts: Float32Array[]) {
  const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  const phrases: Float32Array[] = [];
  const speaking: boolean[] = [];
  const detector = new PhraseDetector(RATE, { onPhrase: (s) => phrases.push(s), onSpeaking: (s) => speaking.push(s) });
  for (let i = 0; i + FRAME <= all.length; i += FRAME) detector.push(all.slice(i, i + FRAME));
  return { phrases, speaking };
}

describe('PhraseDetector', () => {
  it('cuts one phrase out of the quiet around it, keeping its start', () => {
    const { phrases, speaking } = run([tone(1000, 0.001), tone(900, 0.2), tone(1200, 0.001)]);
    expect(phrases).toHaveLength(1);
    const seconds = phrases[0].length / RATE;
    // 0.9 s of speech, some audio from before it, and the quiet that ended it
    expect(seconds).toBeGreaterThan(1.3);
    expect(seconds).toBeLessThan(2.1);
    expect(speaking).toEqual([true, false]);
  });

  it('keeps a short pause inside one phrase and splits on a long one', () => {
    expect(run([tone(500, 0.001), tone(600, 0.2), tone(300, 0.001), tone(600, 0.2), tone(1000, 0.001)]).phrases).toHaveLength(1);
    expect(run([tone(500, 0.001), tone(600, 0.2), tone(1000, 0.001), tone(600, 0.2), tone(1000, 0.001)]).phrases).toHaveLength(2);
  });

  it('drops a click and ignores steady room noise', () => {
    expect(run([tone(500, 0.001), tone(60, 0.5), tone(1500, 0.001)]).phrases).toHaveLength(0);
    expect(run([tone(4000, 0.008)]).phrases).toHaveLength(0);
  });

  it('ends a phrase that never goes quiet', () => {
    expect(run([tone(500, 0.001), tone(27_000, 0.2)]).phrases).toHaveLength(1);
  });
});

describe('encodeWav', () => {
  it('writes 16 kHz mono 16-bit audio of the same length', async () => {
    const wav = encodeWav(tone(1000, 0.5), RATE);
    const view = new DataView(await wav.arrayBuffer());
    expect(wav.type).toBe('audio/wav');
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(16_000 * 2);
    expect(view.byteLength).toBe(44 + 16_000 * 2);
  });
});
