/**
 * Talking with Yumi: the rules of turn-taking that need no browser audio, kept apart so they can be tested.
 *
 * The microphone stays open. These decide what a stretch of sound was: a finished sentence or one that trails off, a
 * listening noise ("yeah") that should not stop Yumi, a bare "stop", or Yumi's own voice heard back through the
 * microphone. They also cut her streamed reply into the pieces that are sent to the voice model.
 */

/** "yeah", "嗯": the person is listening, not taking the turn. */
export const BACKCHANNEL = /^(?:(?:yeah|yes|yep|yup|ok|okay|right|sure|uh[- ]?huh|mm+|mhm+|hmm+|i see|got it|oh|ah|嗯+|好|好的|对|对的|是|是的|哦|噢|行|可以|明白|知道了)[\s,.!?，。！？、]*)+$/i;

/** Said over Yumi, these only stop her: they are not a request to answer. */
export const BARE_STOP = /^(?:(?:stop(?: it| talking)?|wait|hold on|hang on|one (?:sec|second|moment)|okay|ok|enough|that's enough|shut up|be quiet|quiet|never ?mind|thanks|thank you|got it|i know|i got it|停|停一下|停下|等一下|等等|等会儿|别说了|不用说了|不用了|好了|够了|可以了|知道了|行了|先别说了|谢谢)[\s,.!?，。！？、]*)+$/i;

// A sentence that trails off on one of these is probably not finished: wait longer before answering.
const TRAIL = /(?:\b(?:uh+|um+|er+|hmm+|and|but|so|or|because|like|the|a|an|to|of|for|with|that|which|if|then|i|we|it's|is|are|you know|i mean|i think|can you|could you|please|about|on|in|at|from|by|into|my|your|our|their|this|these|those|some|also|as|than|when|while|open|start|reply|tell|ask|(?:tell|ask|told)\s+(?:them|him|her|it)|the thing is|what i want is)|呃|嗯|额|那个|这个|然后|就是|还有|因为|所以|但是|或者|的话|我想|帮我|我觉得|跟他说|跟它说|跟她说|告诉他|告诉它|让他|让它|把|给|和|跟|对)[\s,.，。、…?？!！]*$/i;

/** Does this transcript read like a finished sentence? */
export function looksDone(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && !TRAIL.test(t);
}

/** Is there a word in it (Latin letters or Chinese characters), not only punctuation or digits? */
export const hasWord = (text: string): boolean => /[a-z㐀-鿿]/i.test(text);

export const isChinese = (text: string): boolean => /[一-鿿]/.test(text || '');

// Numbers are left out when her words are compared with what was heard: she says "88.7", the recogniser writes
// "eighty-eight point seven".
const NUMBER_WORD = /^(?:\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|point|percent|[零一二三四五六七八九十百千点两])$/;

function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9']+|[㐀-鿿]/g) || []).filter((x) => !NUMBER_WORD.test(x));
}

function grams(text: string): Set<string> {
  const joined = tokens(text).join('');
  const n = /[㐀-鿿]/.test(joined) ? 2 : 3;
  const out = new Set<string>();
  for (let i = 0; i + n <= joined.length; i++) out.add(joined.slice(i, i + n));
  return out;
}

/** Her words as the recogniser mangles them ("In Accent Adent" for "In ACENTA dev"). */
export function soundsLikeHers(heard: string, hers: string): boolean {
  const a = grams(heard);
  if (a.size < 4) return false;
  const mine = grams(hers);
  let hit = 0;
  for (const g of a) if (mine.has(g)) hit++;
  return hit / a.size >= 0.5;
}

/** Most of what was heard is in what Yumi said lately: her echo, not the person. */
export function heardOwnWords(heard: string, hers: string): boolean {
  const mine = new Set(tokens(hers));
  const a = tokens(heard);
  return (a.length >= 2 && a.filter((x) => mine.has(x)).length / a.length >= 0.75) || soundsLikeHers(heard, hers);
}

/** How many of the words heard are not hers. */
export function notHers(heard: string, hers: string): { n: number; of: number } {
  const mine = new Set(tokens(hers));
  const a = tokens(heard);
  return { n: a.filter((x) => !mine.has(x)).length, of: a.length };
}

/** Drop leading sentences that are Yumi's own words, picked up before the person's. */
export function stripOwn(heard: string, hers: string): string {
  const parts = heard.match(/[^.!?。！？]+[.!?。！？]*\s*/g) || [heard];
  while (parts.length > 1 && heardOwnWords(parts[0], hers)) parts.shift();
  return parts.join('').trim();
}

/**
 * The next piece of Yumi's reply to speak, cut from the text that has arrived and is not spoken yet; '' while there
 * is not enough. The first piece may end at a comma, so her voice starts before the first sentence is complete. A very
 * short piece on its own ("Sure.") comes out high and excited from the voice model, so a piece is never shorter than
 * a few words while more text is on the way: a short opener is spoken together with what follows.
 */
export function nextPiece(unspoken: string, first: boolean): string {
  const m = (first && unspoken.match(/^[\s\S]{14,}?(?:[,:;—](?=\s)|[，：])/))
    || unspoken.match(isChinese(unspoken) ? /^[\s\S]{6,}?(?:[.!?](?=\s)|[。！？；]|\n)/ : /^[\s\S]{20,}?(?:[.!?](?=\s)|[。！？；]|\n)/);
  return m ? m[0] : '';
}

/** Frames from the microphone → a 16 kHz mono WAV file, which is what the recogniser takes. */
export function wav16k(frames: Float32Array[], rate: number): Blob {
  const n = frames.reduce((a, f) => a + f.length, 0);
  const all = new Float32Array(n);
  let o = 0;
  for (const f of frames) { all.set(f, o); o += f.length; }
  const ratio = rate / 16000;
  const m = Math.floor(n / ratio);
  const out = new DataView(new ArrayBuffer(44 + m * 2));
  const write = (at: number, text: string) => { for (let i = 0; i < text.length; i++) out.setUint8(at + i, text.charCodeAt(i)); };
  write(0, 'RIFF'); out.setUint32(4, 36 + m * 2, true); write(8, 'WAVEfmt '); out.setUint32(16, 16, true);
  out.setUint16(20, 1, true); out.setUint16(22, 1, true); out.setUint32(24, 16000, true); out.setUint32(28, 32000, true);
  out.setUint16(32, 2, true); out.setUint16(34, 16, true); write(36, 'data'); out.setUint32(40, m * 2, true);
  for (let i = 0; i < m; i++) {                         // average each stretch of input samples: a simple low-pass before dropping to 16 kHz
    const from = Math.floor(i * ratio);
    const to = Math.max(from + 1, Math.floor((i + 1) * ratio));
    let v = 0;
    for (let j = from; j < to && j < n; j++) v += all[j];
    v = Math.max(-1, Math.min(1, v / (to - from)));
    out.setInt16(44 + i * 2, v * 32767, true);
  }
  return new Blob([out], { type: 'audio/wav' });
}
