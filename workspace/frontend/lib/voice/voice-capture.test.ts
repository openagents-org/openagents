import { describe, expect, it } from 'vitest';
import { HoldRecorder, MAX_HOLD_MS, encodeWav } from './voice-capture';

const RATE = 48_000;
const FRAME = 1024;
const FRAME_MS = (FRAME / RATE) * 1000;

function setup() {
  const clips: Float32Array[] = [];
  const notes: string[] = [];
  const recorder = new HoldRecorder(RATE, { onClip: (s) => clips.push(s), onTooShort: () => notes.push('short'), onCutOff: () => notes.push('cut') });
  const feed = (ms: number, value = 0.1) => { for (let t = 0; t < ms; t += FRAME_MS) recorder.push(new Float32Array(FRAME).fill(value)); };
  return { clips, notes, recorder, feed };
}

describe('HoldRecorder', () => {
  it('records nothing while the key is up', () => {
    const { clips, feed } = setup();
    feed(3000);
    expect(clips).toHaveLength(0);
  });

  it('hands over one clip per press, with a moment before and after it', () => {
    const { clips, recorder, feed } = setup();
    feed(1000, 0.5);                 // before the press
    recorder.begin(); feed(2000, 0.1); recorder.end();
    expect(clips).toHaveLength(0);   // the tail is still being recorded
    feed(600, 0.9);
    expect(clips).toHaveLength(1);
    const seconds = clips[0].length / RATE;
    expect(seconds).toBeGreaterThan(2.4);
    expect(seconds).toBeLessThan(2.7);
    expect(clips[0][0]).toBeCloseTo(0.5);                       // starts before the key went down
    expect(clips[0][clips[0].length - 1]).toBeCloseTo(0.9);     // ends after it came up
  });

  it('keeps a long sentence with pauses in one piece', () => {
    const { clips, recorder, feed } = setup();
    recorder.begin(); feed(1500, 0.2); feed(3000, 0); feed(1500, 0.2); recorder.end(); feed(400);
    expect(clips).toHaveLength(1);
    expect(clips[0].length / RATE).toBeGreaterThan(6);
  });

  it('drops a press too short to be speech', () => {
    const { clips, notes, recorder, feed } = setup();
    recorder.begin(); feed(150); recorder.end(); feed(600);
    expect(clips).toHaveLength(0);
    expect(notes).toEqual(['short']);
  });

  it('cuts a press that is held too long, and says so', () => {
    const { clips, notes, recorder, feed } = setup();
    recorder.begin(); feed(MAX_HOLD_MS + 1000); recorder.end();
    expect(clips).toHaveLength(1);
    expect(clips[0].length / RATE).toBeLessThan(MAX_HOLD_MS / 1000 + 0.5);
    expect(notes).toEqual(['cut']);
  });

  it('a second press right after the first gives two clips', () => {
    const { clips, recorder, feed } = setup();
    recorder.begin(); feed(1000); recorder.end(); feed(100);
    recorder.begin(); feed(1000); recorder.end(); feed(400);
    expect(clips).toHaveLength(2);
  });
});

describe('encodeWav', () => {
  it('writes 16 kHz mono 16-bit audio of the right length', async () => {
    const wav = encodeWav(new Float32Array(RATE).fill(0.25), RATE);
    const view = new DataView(await wav.arrayBuffer());
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(40, true)).toBe(16_000 * 2);
    expect(view.getInt16(44, true)).toBeGreaterThan(8000);
  });
});
