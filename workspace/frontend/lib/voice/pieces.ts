/**
 * Joining the texts of a dictation's pieces. Each piece after the first begins
 * a few seconds before its cut, so the end of one text and the start of the
 * next say the same words. They are joined inside those shared words: up to
 * there the earlier text, from there the later one, which heard the cut with
 * speech on both sides and so punctuates it as a whole recording would.
 */

const CJK = '\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af';
/** A word, or one Chinese, Japanese or Korean character. */
const WORD = new RegExp(`[${CJK}]|(?:(?![${CJK}])[\\p{L}\\p{N}'])+`, 'gu');
/** How far from the seam the shared words are looked for, in words. Five seconds of fast speech is about 25. */
const REACH = 40;

interface Word { text: string; end: number }

function words(text: string): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(WORD)) out.push({ text: m[0].toLowerCase(), end: m.index! + m[0].length });
  return out;
}

/** Two phrases as one text: a space between, except where either side is Chinese, Japanese or Korean text. */
export function glue(before: string, said: string): string {
  if (!before.trim()) return said;
  if (!said) return before;
  const cjk = /[\u3000-\u9fff\uff00-\uffef]/;
  return before.replace(/\s+$/, '') + (cjk.test(before.slice(-1)) || cjk.test(said[0]) ? '' : ' ') + said;
}

/**
 * `held` is the text of the dictation so far that has not been written out; `next` the text of the piece after it,
 * which repeats the end of `held`. Returns what can be written now (`held` up to the join) and the rest (`next` from
 * the join), which waits for the piece after that. `share` is how much of the next piece's audio is the repeat, 0 to 1:
 * when no shared words are found (the two hearings differ), that share of `next`'s words is dropped instead.
 */
export function joinPieces(held: string, next: string, share: number): { write: string; hold: string } {
  if (!held.trim() || !next.trim()) return { write: held.trim(), hold: next.trim() };
  const a = words(held), b = words(next);
  const from = Math.max(0, a.length - REACH), to = Math.min(b.length, REACH);
  let run = 0, ai = 0, bi = 0;
  for (let i = from; i < a.length; i++) {
    for (let j = 0; j < to; j++) {
      let n = 0;
      while (i + n < a.length && j + n < to && a[i + n].text === b[j + n].text) n++;
      if (n > run) { run = n; ai = i; bi = j; }
    }
  }
  if (run < 2) {
    const drop = Math.min(b.length, Math.round(b.length * Math.max(0, Math.min(1, share))));
    return { write: held.trim(), hold: tail(next, drop ? b[drop - 1].end : 0) };
  }
  const half = (run - 1) >> 1;                 // the middle of the shared words: both hearings agree on either side of it
  const rest = next.slice(b[bi + half].end);
  const marks = rest.match(/^[^\s\p{L}\p{N}]*/u)![0];   // a comma or full stop right after the join belongs to what is written now
  return { write: held.slice(0, a[ai + half].end) + marks, hold: rest.slice(marks.length).trim() };
}

function tail(text: string, from: number): string {
  return text.slice(from).replace(/^[\s.,;:!?。，；：！？、]+/, '');
}
