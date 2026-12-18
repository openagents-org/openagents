/**
 * A jam's notes in the reader's language (hosted).
 *
 * Notes are written in the language of the session they came from. When the reader's browser asks
 * for another one, the page offers a machine translation (`…/notes/translation?lang=`), marks it as
 * one and keeps the original a tap away. Kept free of React so it can be unit tested.
 */
import type { JamTopicSummary } from '@/lib/guest-thread';

/** What the server can translate into: the primary language of a browser, and its own name. */
export const NOTE_LANGUAGES: Record<string, string> = {
  en: 'English', zh: '中文', es: 'Español', hi: 'हिन्दी', ja: '日本語', ko: '한국어', fr: 'Français', de: 'Deutsch',
  pt: 'Português', ru: 'Русский', ar: 'العربية', id: 'Bahasa Indonesia', vi: 'Tiếng Việt', tr: 'Türkçe', it: 'Italiano', th: 'ไทย',
};

export interface NoteTranslation {
  lang: string;
  /** `partial`: some notes weren't ready in time and stay in the original; asking again finishes them. */
  status: 'done' | 'partial' | 'not_configured' | 'unsupported';
  notes: { id: string; title: string; summary: string; translated: boolean }[];
}

/** The API's answer, with anything malformed dropped. */
export function toNoteTranslation(raw: unknown): NoteTranslation {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const status = data.status === 'done' || data.status === 'partial' || data.status === 'not_configured' ? data.status : 'unsupported';
  const notes = (Array.isArray(data.notes) ? data.notes : []).flatMap((n) => {
    const note = (n && typeof n === 'object' ? n : {}) as Record<string, unknown>;
    return typeof note.id === 'string' && typeof note.title === 'string' && typeof note.summary === 'string'
      ? [{ id: note.id, title: note.title, summary: note.summary, translated: note.translated === true }] : [];
  });
  return { lang: typeof data.lang === 'string' ? data.lang : '', status, notes };
}

/** The reader's language: the first one their browser lists that the server translates into. */
export function readerLanguage(preferred: readonly string[] | undefined | null): string | null {
  for (const tag of preferred ?? []) {
    const primary = (tag || '').toLowerCase().split('-')[0];
    if (primary in NOTE_LANGUAGES) return primary;
  }
  return null;
}

/**
 * A cheap guess at what the notes are written in: `zh`, `ja`, `ko`, or `latin` (some language in
 * Latin script, which one it can't tell). Null when there is too little text to tell.
 */
export function notesLanguage(topics: Pick<JamTopicSummary, 'title' | 'summary'>[]): 'zh' | 'ja' | 'ko' | 'latin' | null {
  // Embedded files, links and code say nothing about the language of the note.
  const text = topics.map((topic) => `${topic.title}\n${topic.summary}`).join('\n')
    .replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/\]\([^)]*\)/g, '] ').replace(/https?:\/\/\S+/g, ' ');
  const letters = (text.match(/\p{L}/gu) || []).length;
  if (letters < 20) return null;
  const share = (pattern: RegExp) => (text.match(pattern) || []).length / letters;
  if (share(/[가-힯]/g) > 0.2) return 'ko';
  if (share(/[぀-ヿ]/g) > 0.05) return 'ja';
  const cjk = share(/[一-鿿]/g);
  if (cjk > 0.3) return 'zh';
  return cjk < 0.05 ? 'latin' : null;
}

/**
 * Whether to offer the notes in `reader`'s language. Only when they are plainly in another one:
 * Chinese, Japanese or Korean notes for a reader of something else, or notes in Latin script for a
 * reader of one of those three. Between two Latin-script languages the guess can't tell, so nothing
 * is offered (a Spanish reader of English notes is not asked).
 */
export function offersTranslation(topics: Pick<JamTopicSummary, 'title' | 'summary'>[], reader: string | null): boolean {
  if (!reader || !topics.length) return false;
  const written = notesLanguage(topics);
  if (!written || written === reader) return false;
  if (written === 'latin') return reader === 'zh' || reader === 'ja' || reader === 'ko';
  return true;
}

/** The notes with the translated title and text laid over the ones that have one; the rest stay as written. */
export function inReaderLanguage(topics: JamTopicSummary[], translation: NoteTranslation | null): JamTopicSummary[] {
  if (!translation) return topics;
  const by = new Map(translation.notes.filter((n) => n.translated).map((n) => [n.id, n]));
  if (!by.size) return topics;
  return topics.map((topic) => {
    const done = by.get(topic.id);
    return done ? { ...topic, title: done.title, summary: done.summary } : topic;
  });
}

/** How many of the notes on the page the translation covers. */
export function translatedCount(topics: JamTopicSummary[], translation: NoteTranslation | null): number {
  if (!translation) return 0;
  const done = new Set(translation.notes.filter((n) => n.translated).map((n) => n.id));
  return topics.filter((topic) => done.has(topic.id)).length;
}

const CHOICE_KEY = 'oa.jam.notes.language';

/** What the reader chose last: `translated`, `original`, or nothing yet (then the page translates on its own). */
export function savedChoice(storage: Pick<Storage, 'getItem'> | null | undefined): 'translated' | 'original' | null {
  try {
    const value = storage?.getItem(CHOICE_KEY);
    return value === 'translated' || value === 'original' ? value : null;
  } catch { return null; }
}

export function saveChoice(storage: Pick<Storage, 'setItem'> | null | undefined, choice: 'translated' | 'original'): void {
  try { storage?.setItem(CHOICE_KEY, choice); } catch { /* private mode: the choice lasts for this visit */ }
}
