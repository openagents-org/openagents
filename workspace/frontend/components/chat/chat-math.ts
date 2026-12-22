import { fromMarkdown } from 'mdast-util-from-markdown';
import { SKIP, visit } from 'unist-util-visit';
import type { Root } from 'mdast';

// What counts as math in a chat message. When in doubt it stays plain text:
// people writing real math can always use \( … \) or $$ … $$.
//
//   $…$     on one line; the opening $ is not glued to a letter or digit before
//           it and is followed by a non-space; the closing $ is the next $,
//           follows a non-space, and is not followed by a letter, digit, _, (
//           or { (so it cannot itself start a price, $VAR, $(cmd) or ${var}).
//   \(…\)   when the content has a TeX-like character: a \command, ^ _ = or {.
//   \[…\]   when \[ starts a line and \] ends one, and the content is more
//           than words and numbers.
//   $$      on a line of its own opens a display block only once a closing $$
//           line exists; $$…$$ within a line is a display equation.
//
// The Markdown parser never treats a single $ as math (see remarkMathOptions):
// the spans accepted here are rewritten to $$$…$$$, which it reads as inline
// math, and every other $ reaches it untouched.

/** Longer spans stay as source text: typesetting them costs more than it helps. */
export const MAX_MATH_LENGTH = 2000;

export const remarkMathOptions = { singleDollarTextMath: false };

const TEX_LIKE = /\\[A-Za-z]|[\^_={]/;
const WORDS_ONLY = /^[\p{L}\p{N}\s.,]*$/u;
const CLOSING_FENCE = /^[ \t]*\$\$+[ \t]*$/gm;
const URL = /https?:\/\/\S+/y;

/** Cheap and never wrong in the "no" direction: can this text contain math to rewrite? */
function mayNeedRewrite(source: string): boolean {
  if (source.includes('\\(')) return true;
  if (!source.includes('$') && !source.includes('\\[')) return false;
  return /^[ \t]*(?:\\\[|\$\$)/m.test(source) || /\S\$(?![A-Za-z0-9_({$])/.test(source);
}

/** Code, raw HTML and link destinations: never rewritten. */
function protectedRanges(source: string): [number, number][] {
  const ranges: [number, number][] = [];
  visit(fromMarkdown(source), node => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html'
      || node.type === 'image' || node.type === 'definition') {
      ranges.push([start, end]);
      return SKIP;
    }
    if (node.type === 'link') {
      // [label](destination): the label may hold math, the destination may not.
      const label = node.children[node.children.length - 1]?.position?.end.offset;
      if (source[start] === '<' || label === undefined) {
        ranges.push([start, end]);
        return SKIP;
      }
      ranges.push([label, end]);
    }
  });
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** Index of the unescaped `\` + close before `limit`, or -1. A `$`, a blank line or a nested opener ends the search. */
function findBackslashClose(source: string, from: number, limit: number, close: string, multiline: boolean): number {
  for (let j = from; j < limit - 1; j++) {
    const c = source[j];
    if (c === '$') return -1;
    if (c === '\n' && (!multiline || source[j + 1] === '\n')) return -1;
    if (c !== '\\') continue;
    const next = source[j + 1];
    if (next === close) return j;
    if (next === '(' || next === '[') return -1;
    j++;
  }
  return -1;
}

function rewriteMath(source: string, ranges: [number, number][]): string {
  const n = source.length;
  let lastFence = -1;
  CLOSING_FENCE.lastIndex = 0;
  for (let m = CLOSING_FENCE.exec(source); m; m = CLOSING_FENCE.exec(source)) {
    lastFence = m.index;
    if (m[0] === '') CLOSING_FENCE.lastIndex++;
  }

  let out = '';
  let last = 0;
  const replace = (from: number, to: number, text: string) => {
    out += source.slice(last, from) + text;
    last = to;
  };
  // Only whitespace between the start of the line and `i`.
  const startsLine = (i: number) => {
    let j = i - 1;
    while (j >= 0 && i - j < 64 && (source[j] === ' ' || source[j] === '\t')) j--;
    return j < 0 || source[j] === '\n';
  };

  let r = 0;
  let i = 0;
  while (i < n) {
    while (r < ranges.length && ranges[r][1] <= i) r++;
    if (r < ranges.length && ranges[r][0] <= i) {
      i = ranges[r][1];
      continue;
    }
    // A span never reaches into code or a link destination, nor past the cap.
    const limit = Math.min(n, r < ranges.length ? ranges[r][0] : n, i + MAX_MATH_LENGTH + 8);
    const c = source[i];

    if (c === '\\') {
      const next = source[i + 1];
      if (next === '(') {
        const j = findBackslashClose(source, i + 2, limit, ')', true);
        const body = j < 0 ? '' : source.slice(i + 2, j).trim();
        if (body && body.length <= MAX_MATH_LENGTH && TEX_LIKE.test(body)) {
          replace(i, j + 2, '$$$' + body + '$$$');
          i = j + 2;
          continue;
        }
      } else if (next === '[' && startsLine(i)) {
        const j = findBackslashClose(source, i + 2, limit, ']', true);
        const body = j < 0 ? '' : source.slice(i + 2, j).trim();
        const lineEnd = j < 0 ? -1 : source.indexOf('\n', j);
        const endsLine = j >= 0 && source.slice(j + 2, lineEnd < 0 ? n : lineEnd).trim() === '';
        if (endsLine && body && body.length <= MAX_MATH_LENGTH && !WORDS_ONLY.test(body)) {
          const indent = source.slice(source.lastIndexOf('\n', i) + 1, i);
          replace(i, j + 2, '$$\n' + body + '\n' + indent + '$$');
          i = j + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (c === 'h' && source.startsWith('http', i)) {
      URL.lastIndex = i;
      const m = URL.exec(source);
      i = m ? Math.min(i + m[0].length, limit) : i + 1;
      continue;
    }

    if (c !== '$') {
      i++;
      continue;
    }

    let run = 1;
    while (source[i + run] === '$') run++;
    let lineEnd = source.indexOf('\n', i);
    if (lineEnd < 0) lineEnd = n;

    if (run > 1) {
      const rest = source.indexOf('$', i + run);
      if (startsLine(i) && (rest < 0 || rest > lineEnd)) {
        // A display block. Until its closing line arrives (a streaming reply)
        // the parser would swallow the rest of the message, so keep it as text.
        if (lastFence > i) {
          // The parser drops what follows $$ on the opening line; move it into the block.
          if (source.slice(i + run, lineEnd).trim()) replace(i + run, i + run, '\n');
          CLOSING_FENCE.lastIndex = lineEnd;
          const m = CLOSING_FENCE.exec(source);
          i = m ? m.index + m[0].length : n;
        } else {
          replace(i, i + run, '\\$'.repeat(run));
          i = lineEnd;
        }
        continue;
      }
      // $$…$$ within a line is the parser's; step over it so its inside is not rescanned.
      let j = i + run;
      while (j < lineEnd && !(source[j] === '$' && source.startsWith('$'.repeat(run), j))) j++;
      i = j < lineEnd ? j + run : i + run;
      continue;
    }

    const before = source[i - 1] ?? ' ';
    const after = source[i + 1] ?? ' ';
    if (/[A-Za-z0-9]/.test(before) || /\s/.test(after)) {
      i++;
      continue;
    }
    let j = i + 1;
    const stop = Math.min(lineEnd, limit);
    while (j < stop && source[j] !== '$') j += source[j] === '\\' ? 2 : 1;
    if (j >= stop || source[j] !== '$') {
      i++;
      continue;
    }
    if (/\s/.test(source[j - 1]) || /[A-Za-z0-9_({$]/.test(source[j + 1] ?? '')) {
      i = j; // not a closing $; it may still open the next span
      continue;
    }
    replace(i, j + 1, '$$$' + source.slice(i + 1, j) + '$$$');
    i = j + 1;
  }
  return last === 0 ? source : out + source.slice(last);
}

const cache = new Map<string, string>();
const CACHE_ENTRIES = 100;
const CACHE_TEXT_LENGTH = 20000;

/**
 * Rewrite the math spans of a message into the form the parser reads (see the
 * rule above), leaving code, link destinations and all other text unchanged.
 * Results are remembered, so a message that renders again is not parsed twice.
 */
export function normalizeChatMath(source: string): string {
  if (!mayNeedRewrite(source)) return source;
  const cached = cache.get(source);
  if (cached !== undefined) return cached;
  const result = rewriteMath(source, protectedRanges(source));
  // Small on purpose: the component also remembers its own message, and a
  // streaming reply adds one entry per chunk.
  if (source.length <= CACHE_TEXT_LENGTH) {
    if (cache.size >= CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(source, result);
  }
  return result;
}

/** Display class for $$…$$ written within a line; over-long spans back to source text. */
export function chatMathLayout() {
  return (tree: Root, file: { toString(): string }) => {
    const source = String(file);
    visit(tree, (node, index, parent) => {
      if (node.type !== 'inlineMath' && node.type !== 'math') return;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      if (node.value.length > MAX_MATH_LENGTH && parent && index !== undefined) {
        const text = { type: 'text' as const, value: source.slice(start, end) };
        parent.children[index] = node.type === 'math' ? { type: 'paragraph', children: [text] } : text;
        return SKIP;
      }
      if (node.type === 'inlineMath' && source.startsWith('$$', start) && !source.startsWith('$$$', start) && node.data) {
        node.data.hProperties = { className: ['language-math', 'math-display'] };
      }
    });
  };
}
