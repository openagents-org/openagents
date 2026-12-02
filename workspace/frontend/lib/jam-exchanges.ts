export interface JamMessage {
  author: 'owner' | 'agent';
  text: string;
  time?: string;
}

export interface Exchange {
  start: number;
  indices: number[];
  day: string;
}

/** A new question starts an exchange. Leading agent messages belong to their own exchange. */
export function groupExchanges(messages: JamMessage[]): Exchange[] {
  const groups: Exchange[] = [];
  for (const [index, message] of messages.entries()) {
    if (!groups.length || message.author === 'owner') {
      groups.push({ start: index, indices: [], day: message.time?.split(' · ')[0] ?? '' });
    }
    groups[groups.length - 1].indices.push(index);
  }
  return groups;
}

export function matchExchanges(groups: Exchange[], messages: JamMessage[], selected: boolean[],
                               query: string, scope: string, day: string) {
  const needle = query.trim().toLowerCase();
  return groups.filter(group => (!day || group.day === day) && group.indices.some(i =>
    (scope === 'all' || (scope === 'selected' ? selected[i] : messages[i].author === scope)) &&
    messages[i].text.toLowerCase().includes(needle)));
}

/** One line of readable text from Markdown, for previews: no fences, backticks, list or heading marks, emphasis or link targets. */
export function plainPreview(text: string) {
  let fenced = false;
  const lines = text.split('\n').map((line) => {
    if (/^[ \t]*(```|~~~)/.test(line)) { fenced = !fenced; return ''; }
    if (fenced) return line;   // code keeps its # and * as written
    return line
      .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(\[[ xX]\][ \t]+)?|\d{1,3}[.)][ \t]+)/, '')
      .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
      .replace(/`([^`\n]*)`/g, '$1')
      .replace(/(?<![\w*])\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*(?![\w*])/g, '$1')
      // __bold__ only across words: a single __word__ is usually Python (__init__).
      .replace(/(?<![\w_])__(?=\S)([^_\n]*?\s[^_\n]*?)(?<=\S)__(?![\w_])/g, '$1');
  });
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

/** Show the words around a match when it falls beyond the start of a long reply (as plain text,
 * or as written when the match is only in the Markdown, such as a link target). */
export function excerptAround(raw: string, query: string, limit = 150) {
  const needle = query.trim().toLowerCase();
  const plain = plainPreview(raw);
  const text = needle && !plain.toLowerCase().includes(needle) && raw.toLowerCase().includes(needle) ? raw.replace(/\s+/g, ' ').trim() : plain;
  const hit = needle ? text.toLowerCase().indexOf(needle) : -1;
  const start = Math.max(0, hit - 38);
  const end = start + Math.max(limit, needle.length + 50);
  return (start ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
}

/** Match a complete basename in prose, Markdown or a path, including sentence-final punctuation. */
export function fileReference(name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}._-])${escaped}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'u');
}
