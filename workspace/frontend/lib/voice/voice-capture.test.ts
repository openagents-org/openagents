import { describe, expect, it } from 'vitest';
import { HoldRecorder, MAX_HOLD_MS, PIECE_MAX_MS, SoundWatch, encodeWav } from './voice-capture';
import { oggOpus } from './opus';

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

describe('HoldRecorder in pieces', () => {
  function pieces() {
    const out: { seconds: number; first: boolean; last: boolean; overlap: number }[] = [];
    let total = 0;
    // `total` counts what is new in each piece: its length less what it repeats of the piece before.
    const note = (last: boolean) => (s: Float32Array, first: boolean, overlap: number) => { out.push({ seconds: s.length / RATE, first, last, overlap }); total += s.length - overlap * RATE; };
    const recorder = new HoldRecorder(RATE, { onClip: note(true), onPiece: note(false) });
    const feed = (ms: number, value = 0.1) => { for (let t = 0; t < ms; t += FRAME_MS) recorder.push(new Float32Array(FRAME).fill(value)); };
    return { out, recorder, feed, total: () => total / RATE };
  }

  it('leaves a short recording whole', () => {
    const { out, recorder, feed } = pieces();
    recorder.begin(); feed(3000, 0.2); feed(500, 0); feed(3000, 0.2); recorder.end(); feed(400);
    expect(out).toEqual([{ seconds: expect.any(Number), first: true, last: true, overlap: 0 }]);
  });

  it('hands over a piece at the first pause after eight seconds, while still recording', () => {
    const { out, recorder, feed, total } = pieces();
    recorder.begin();
    feed(4000, 0.2); feed(500, 0);            // a pause too early to cut at
    feed(6000, 0.2);
    expect(out).toHaveLength(0);
    feed(400, 0.001);                         // the pause
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ first: true, last: false, overlap: 0 });
    expect(out[0].seconds).toBeGreaterThan(10.4);
    expect(out[0].seconds).toBeLessThan(10.9);    // cut inside the pause, not after it
    feed(3000, 0.2); recorder.end(); feed(400);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ first: false, last: true });
    expect(total()).toBeGreaterThan(13.8);    // nothing is lost between the pieces
    expect(total()).toBeLessThan(14.3);
  });

  it('cuts at the quietest moment when nobody pauses', () => {
    const { out, recorder, feed } = pieces();
    recorder.begin();
    feed(12_000, 0.2); feed(350, 0.1); feed(PIECE_MAX_MS - 12_350 + 200, 0.2);   // only a dip, never a pause
    expect(out).toHaveLength(1);
    expect(out[0].seconds).toBeGreaterThan(12);
    expect(out[0].seconds).toBeLessThan(12.5);
    recorder.end(); feed(400);
    expect(out).toHaveLength(2);
    expect(out[1].seconds - out[1].overlap).toBeGreaterThan(7.5);  // the audio after the cut is kept for the next piece
  });

  it('begins the next piece a few seconds before the cut, at the quietest moment there', () => {
    const { out, recorder, feed } = pieces();
    recorder.begin();
    feed(6000, 0.2); feed(350, 0.05); feed(4000, 0.2);   // a dip 4 s before the pause
    feed(400, 0.001);                                    // the pause: cut
    feed(2000, 0.2); recorder.end(); feed(400);
    expect(out).toHaveLength(2);
    expect(out[1].overlap).toBeGreaterThan(3.9);         // back to the dip, not a fixed distance
    expect(out[1].overlap).toBeLessThan(4.4);
    expect(out[1].seconds).toBeGreaterThan(out[1].overlap + 2.3);
  });

  it('counts a piece\'s length from its cut, not from where it begins', () => {
    const { out, recorder, feed } = pieces();
    recorder.begin();
    feed(9000, 0.2); feed(400, 0.001);                   // first cut at about 9.4 s
    feed(5000, 0.2); feed(400, 0.001);                   // 5.4 s new + about 4 s repeated: over 8 s long, but too early to cut
    expect(out).toHaveLength(1);
    feed(4000, 0.2); feed(400, 0.001);
    expect(out).toHaveLength(2);
    expect(out[1].seconds - out[1].overlap).toBeGreaterThan(9.5);
  });

  it('starts a new recording with a first piece again', () => {
    const { out, recorder, feed } = pieces();
    recorder.begin(); feed(9000, 0.2); feed(400, 0); feed(1000, 0.2); recorder.end(); feed(400);
    recorder.begin(); feed(1000, 0.2); recorder.end(); feed(400);
    expect(out.map((p) => [p.first, p.last])).toEqual([[true, false], [false, true], [true, true]]);
  });
});

describe('oggOpus', () => {
  const packet = (n: number, fill: number) => ({ data: new Uint8Array(n).fill(fill), samples: 960 });
  /** The pages of an Ogg file, with each checksum verified the way a reader does. */
  function read(file: Uint8Array) {
    const table = new Uint32Array(256).map((_, i) => { let r = i << 24; for (let k = 0; k < 8; k++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1); return r >>> 0; });
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength), out = [];
    for (let at = 0; at < file.length;) {
      expect(String.fromCharCode(...file.subarray(at, at + 4))).toBe('OggS');
      const lacing = Array.from(file.subarray(at + 27, at + 27 + file[at + 26]));
      const size = 27 + lacing.length + lacing.reduce((a, b) => a + b, 0);
      const bytes = file.slice(at, at + size); bytes.fill(0, 22, 26);
      let crc = 0; for (const b of bytes) crc = ((crc << 8) ^ table[((crc >>> 24) ^ b) & 0xff]) >>> 0;
      expect(view.getUint32(at + 22, true)).toBe(crc);
      out.push({ flags: file[at + 5], granule: view.getUint32(at + 6, true), sequence: view.getUint32(at + 18, true), lacing, body: file.subarray(at + 27 + lacing.length, at + size) });
      at += size;
    }
    return out;
  }

  it('writes the two header pages, then the packets, ending where the speech ended', () => {
    const packets = Array.from({ length: 120 }, (_, i) => packet(60, i));
    const pages = read(oggOpus(packets, 312, 120 * 960 - 400));
    expect(pages.map((p) => p.sequence)).toEqual([0, 1, 2, 3, 4]);
    expect(pages.map((p) => p.flags)).toEqual([2, 0, 0, 0, 4]);
    expect(String.fromCharCode(...pages[0].body.subarray(0, 8))).toBe('OpusHead');
    expect(pages[0].body[9]).toBe(1);                                     // one channel
    expect(pages[0].body[10] | (pages[0].body[11] << 8)).toBe(312);       // pre-skip
    expect(String.fromCharCode(...pages[1].body.subarray(0, 8))).toBe('OpusTags');
    expect(pages.slice(2).map((p) => p.lacing.length)).toEqual([50, 50, 20]);
    expect(pages.slice(2).map((p) => p.granule)).toEqual([312 + 50 * 960, 312 + 100 * 960, 312 + 120 * 960 - 400]);
  });

  it('spreads a packet of 255 bytes or more over several segments', () => {
    const pages = read(oggOpus([packet(255, 1), packet(600, 2), packet(10, 3)], 312, 3 * 960));
    expect(pages[2].lacing).toEqual([255, 0, 255, 255, 90, 10]);
    expect(pages[2].body.length).toBe(865);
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

describe('SoundWatch', () => {
  const feed = (w: SoundWatch, ms: number, level: number) => { for (let t = 0; t < ms; t += 20) w.hear(level, 20); };

  it('says nothing for the first seconds, then flags a recording with no sound', () => {
    const w = new SoundWatch();
    w.begin(); feed(w, 4000, 0.05);
    expect(w.noSound).toBe(false);            // people may take a breath before they speak
    feed(w, 1500, 0.05);
    expect(w.noSound).toBe(true);
    expect(w.heard).toBe(false);
  });

  it('clears as soon as a fifth of a second of sound has come in', () => {
    const w = new SoundWatch();
    w.begin(); feed(w, 6000, 0.05);
    feed(w, 100, 0.6);                        // a click is not speech
    expect(w.noSound).toBe(true);
    feed(w, 120, 0.6);
    expect(w.noSound).toBe(false);
    expect(w.heard).toBe(true);
    feed(w, 30_000, 0.05);                    // a long pause after speaking is not a microphone problem
    expect(w.noSound).toBe(false);
  });

  it('never flags once the recording has ended, and starts afresh with the next', () => {
    const w = new SoundWatch();
    feed(w, 9000, 0);                         // not recording: nothing is counted
    expect(w.noSound).toBe(false);
    w.begin(); feed(w, 6000, 0); w.end();
    expect(w.noSound).toBe(false);
    expect(w.heard).toBe(false);              // still known after the end, for the result line
    w.begin(); feed(w, 300, 0.7);
    expect(w.heard).toBe(true);
  });
});
