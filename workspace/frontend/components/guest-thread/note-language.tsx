'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Languages } from 'lucide-react';

import { Spinner } from '@/components/ui/spinner';
import { useT } from '@/lib/i18n';
import type { JamTopicSummary } from '@/lib/guest-thread';
import {
  NOTE_LANGUAGES, inReaderLanguage, offersTranslation, readerLanguage, saveChoice, savedChoice, translatedCount,
  type NoteTranslation,
} from '@/lib/jam-note-language';
import type { ShareResourceSource } from '@/lib/share-resources';

const RETRIES = 3;          // a long jam's notes can take more than one request to finish
const RETRY_AFTER_MS = 4000;

type State = 'original' | 'loading' | 'translated' | 'failed';

/**
 * The jam's notes in the reader's language (hosted). Returns the notes to show and the slim line
 * that says what the reader is looking at: a machine translation, with the original a tap away.
 * Null line: nothing to offer (same language, a self-hosted server, no notes).
 */
export function useNoteLanguage(source: ShareResourceSource | null | undefined, written: JamTopicSummary[]): { topics: JamTopicSummary[]; line: ReactNode } {
  const t = useT();
  // The browser's language is read after the first render, so the server's page and the browser's agree.
  const [reader, setReader] = useState<string | null>(null);
  const [choice, setChoice] = useState<'translated' | 'original' | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReader(readerLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]));
    setChoice(savedChoice(window.localStorage));
    setReady(true);
  }, []);
  const fetchIn = source?.fetchNoteTranslation;
  const offered = ready && !!fetchIn && offersTranslation(written, reader);
  // What the notes say now: an edited or added note asks for the translation again.
  const text = useMemo(() => written.map((n) => `${n.id}\u0000${n.title}\u0000${n.summary}`).join('\u0001'), [written]);
  const [translation, setTranslation] = useState<NoteTranslation | null>(null);
  const [state, setState] = useState<State>('original');
  const [off, setOff] = useState(false);
  const want = offered && !off && choice !== 'original';
  const [attempt, setAttempt] = useState(0);
  const tries = useRef(0);
  const sourceKey = source?.key;
  useEffect(() => { tries.current = 0; }, [text, reader, sourceKey]);
  useEffect(() => {
    if (!want || !fetchIn || !reader) return;
    let live = true, again: ReturnType<typeof setTimeout> | undefined;
    setState((now) => (now === 'translated' ? now : 'loading'));
    fetchIn(reader).then((got) => {
      if (!live) return;
      if (got.status === 'not_configured' || got.status === 'unsupported') { setOff(true); setState('original'); return; }
      setTranslation(got);
      setState(got.notes.some((n) => n.translated) || got.status === 'done' ? 'translated' : 'failed');
      if (got.status === 'partial' && tries.current < RETRIES) {
        tries.current += 1;
        again = setTimeout(() => setAttempt((n) => n + 1), RETRY_AFTER_MS);
      }
    }).catch(() => { if (live) setState((now) => (now === 'translated' ? now : 'failed')); });
    return () => { live = false; if (again) clearTimeout(again); };
  }, [want, reader, text, attempt, sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = useCallback((next: 'translated' | 'original') => {
    setChoice(next);
    saveChoice(window.localStorage, next);
    if (next === 'original') setState('original');
    else { tries.current = 0; setAttempt((n) => n + 1); }
  }, []);

  const showing = want && state === 'translated';
  const topics = useMemo(() => (showing ? inReaderLanguage(written, translation) : written), [showing, written, translation]);
  const done = showing ? translatedCount(written, translation) : 0;
  const language = reader ? NOTE_LANGUAGES[reader] : '';
  const action = 'rounded-sm font-medium text-violet-800 underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring dark:text-violet-200';
  const line = !offered || off ? null : (
    <div className="mx-auto mb-2 flex w-full max-w-[1200px] flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-dashed px-3 py-1.5 text-[12.5px] text-muted-foreground" role="status" data-jam-note-language={want ? state : 'original'}>
      {want && state === 'loading' ? <Spinner className="size-3.5" /> : <Languages className="size-3.5 shrink-0" aria-hidden="true" />}
      {want && state === 'loading' && <span>{t('jamNote.translating', { language })}</span>}
      {showing && <span>{done < written.length ? t('jamNote.translatedSome', { language, done: String(done), total: String(written.length) }) : t('jamNote.translated', { language })}</span>}
      {showing && <button type="button" className={action} onClick={() => choose('original')} data-jam-note-original="">{t('jamNote.showOriginal')}</button>}
      {want && state === 'failed' && <span>{t('jamNote.translateFailed')}</span>}
      {want && state === 'failed' && <button type="button" className={action} onClick={() => choose('translated')}>{t('jamNote.tryAgain')}</button>}
      {!want && <button type="button" className={action} onClick={() => choose('translated')} data-jam-note-translate="">{t('jamNote.readIn', { language })}</button>}
    </div>
  );
  return { topics, line };
}
