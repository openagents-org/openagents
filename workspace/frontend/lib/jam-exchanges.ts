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
  return text
    .replace(/^\s*(```|~~~).*$/gm, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Show the words around a match when it falls beyond the start of a long reply (as plain text). */
export function excerptAround(raw: string, query: string, limit = 150) {
  const text = plainPreview(raw);
  const needle = query.trim().toLowerCase();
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
