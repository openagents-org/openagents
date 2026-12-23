/**
 * Opus for dictation: 16 kHz mono speech → an Ogg Opus file of about 3 KB a
 * second, a tenth of the WAV. The browser's own encoder (WebCodecs) does the
 * encoding; this file only wraps its packets in Ogg pages, which is the part
 * browsers do not offer. Where the encoder is missing the caller sends WAV.
 */

const RATE = 16_000;
const BITRATE = 24_000;            // measured against WAV on 270 dictated messages: see the pull request
const PACKETS_PER_PAGE = 50;       // one second of 20 ms packets

export interface OpusPacket {
  data: Uint8Array;
  /** Length in samples at 48 kHz, the clock Ogg Opus counts in whatever the input rate. */
  samples: number;
}

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    table[i] = r >>> 0;
  }
  return table;
})();

function page(packets: Uint8Array[], granule: number, sequence: number, serial: number, flags: number): Uint8Array {
  const lacing: number[] = [];
  for (const p of packets) {
    let left = p.length;
    while (left >= 255) { lacing.push(255); left -= 255; }
    lacing.push(left);
  }
  const body = packets.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + body);
  const view = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]);                     // "OggS", version 0
  view.setUint32(6, granule >>> 0, true); view.setUint32(10, Math.floor(granule / 0x100000000), true);
  view.setUint32(14, serial, true); view.setUint32(18, sequence, true);
  out[26] = lacing.length; out.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const p of packets) { out.set(p, at); at += p.length; }
  let crc = 0;
  for (let i = 0; i < out.length; i++) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ out[i]) & 0xff]) >>> 0;
  view.setUint32(22, crc, true);
  return out;
}

/** Opus packets → the bytes of an Ogg Opus file. `preSkip` and `total` (the real length of the speech) are in 48 kHz samples. */
export function oggOpus(packets: OpusPacket[], preSkip: number, total: number, serial = 0x6f61): Uint8Array {
  const text = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
  const head = new Uint8Array(19);
  head.set([...text('OpusHead'), 1, 1]);                             // version 1, one channel
  new DataView(head.buffer).setUint16(10, preSkip, true);
  new DataView(head.buffer).setUint32(12, RATE, true);               // the rate recorded at; gain 0 and channel mapping 0 follow as zeros
  const vendor = text('openagents');
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  tags.set(text('OpusTags')); new DataView(tags.buffer).setUint32(8, vendor.length, true); tags.set(vendor, 12);

  const pages = [page([head], 0, 0, serial, 0x02), page([tags], 0, 1, serial, 0)];
  let done = preSkip;                                                // the granule counts what the decoder throws away at the start too
  for (let at = 0, sequence = 2; at < packets.length; sequence++) {
    const group: Uint8Array[] = [];
    let segments = 0;
    while (at < packets.length && group.length < PACKETS_PER_PAGE) {
      const need = Math.floor(packets[at].data.length / 255) + 1;
      if (group.length && segments + need > 255) break;
      group.push(packets[at].data); segments += need; done += packets[at].samples; at++;
    }
    const last = at >= packets.length;
    // The last page ends where the speech ended, so the padding of the final packet is not played.
    pages.push(page(group, last ? Math.min(done, preSkip + total) : done, sequence, serial, last ? 0x04 : 0));
  }
  const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pages) { out.set(p, at); at += p.length; }
  return out;
}

/** 16 kHz mono samples → an Ogg Opus file, or null where this browser has no Opus encoder. */
export async function encodeOpus(samples: Float32Array): Promise<Blob | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined' || !samples.length) return null;
  const config: AudioEncoderConfig = { codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: BITRATE };
  if (!(await AudioEncoder.isConfigSupported(config)).supported) return null;

  const packets: OpusPacket[] = [];
  let preSkip = 312;                                                 // libopus' usual figure, used when the encoder does not say
  let failed: unknown = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push({ data, samples: Math.round(((chunk.duration ?? 20_000) * 48) / 1000) });
      const described = meta?.decoderConfig?.description;            // an OpusHead: its bytes 10 and 11 are the pre-skip
      if (described) {
        const bytes = ArrayBuffer.isView(described) ? new Uint8Array(described.buffer, described.byteOffset, described.byteLength) : new Uint8Array(described);
        if (bytes.length >= 12) preSkip = bytes[10] | (bytes[11] << 8);
      }
    },
    error: (e) => { failed = e; },
  });
  try {
    encoder.configure(config);
    for (let at = 0; at < samples.length; at += RATE) {              // a second at a time
      const part = samples.subarray(at, Math.min(samples.length, at + RATE));
      const audio = new AudioData({ format: 'f32', sampleRate: RATE, numberOfFrames: part.length, numberOfChannels: 1, timestamp: Math.round((at / RATE) * 1e6), data: part as Float32Array<ArrayBuffer> });
      encoder.encode(audio);
      audio.close();
    }
    await encoder.flush();
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
  if (failed || !packets.length) return null;
  return new Blob([oggOpus(packets, preSkip, samples.length * 3) as Uint8Array<ArrayBuffer>], { type: 'audio/ogg' });
}
