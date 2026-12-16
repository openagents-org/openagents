'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { List, Maximize2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { JamPaper } from './jam-work';

/** A stretch of a note: its text, or one of the jam's artifacts placed in it. */
export type NotePart = { kind: 'text'; text: string } | { kind: 'embed'; name: string; caption: string };

const EMBED_LINE = /^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/;

/**
 * Split a note's Markdown where it places an artifact: a line that is only
 * `![caption](file name)` naming one of the jam's files. Everything else,
 * including pictures that point elsewhere, stays text.
 */
export function splitNote(text: string, fileNames: string[]): NotePart[] {
  const known = new Map(fileNames.map((name) => [name.toLowerCase(), name]));
  const parts: NotePart[] = [];
  let buffer: string[] = [];
  let fenced = false;
  const flush = () => {
    const joined = buffer.join('\n').trim();
    if (joined) parts.push({ kind: 'text', text: joined });
    buffer = [];
  };
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : EMBED_LINE.exec(line);
    const target = match ? decodeURIComponent(match[2]).replace(/^\.?\//, '').toLowerCase() : '';
    const name = target ? known.get(target) : undefined;
    if (match && name) { flush(); parts.push({ kind: 'embed', name, caption: match[1].trim() }); } else buffer.push(line);
  }
  flush();
  return parts;
}

/** How tall an artifact sits inside a note, by what it is. */
export function embedHeight(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (/^(png|jpe?g|gif|webp|svg|avif)$/.test(ext)) return 'h-[380px]';
  if (/^(mp4|webm|mov|m4v)$/.test(ext)) return 'h-[400px]';
  if (/^(mp3|wav|m4a|ogg)$/.test(ext)) return 'h-[150px]';
  if (/^(html?|pdf)$/.test(ext)) return 'h-[520px]';
  return 'h-[320px]';
}

/** One artifact placed in a note: the thing itself, with its name and a way to open it large. */
export function JamNoteEmbed({ name, caption, onOpen, openLabel, children }: {
  name: string; caption?: string; onOpen?: () => void; openLabel: string; children: ReactNode;
}) {
  return (
    <figure className="clear-both my-6 -mx-1 overflow-hidden rounded-md border bg-background sm:-mx-4" data-jam-note-embed={name}>
      <div className={cn('relative w-full overflow-hidden', embedHeight(name))}>{children}</div>
      <figcaption className="flex items-center gap-3 border-t px-3 py-1.5 text-[12.5px] text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{caption || name}</span>
        <span className="hidden shrink-0 truncate font-mono text-[11px] sm:inline">{caption ? name : ''}</span>
        {onOpen && (
          <button type="button" onClick={onOpen} className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground" data-jam-note-embed-open="">
            <Maximize2 className="size-3" aria-hidden="true" />{openLabel}
          </button>
        )}
      </figcaption>
    </figure>
  );
}

/** The jam's notes as one page to read: each note a section, one under the other. */
/** The note being read: the last one whose heading has passed the top of the page (`line`); at the end of the page, the last note. */
export function noteInView(tops: { id: string; top: number }[], line: number, atEnd = false): string | null {
  if (!tops.length) return null;
  if (atEnd) return tops[tops.length - 1].id;
  let at = tops[0].id;
  for (const section of tops) if (section.top <= line) at = section.id;
  return at;
}

/** The notes of the page, listed like the contents of a book: each by its number and title. */
function NoteIndex({ sections, active, onPick, label, className }: {
  sections: { id: string; title: string }[]; active?: string | null; onPick: (id: string) => void; label: string; className?: string;
}) {
  return (
    <nav aria-label={label} className={className} data-jam-note-index="">
      <p className="mb-1.5 font-mono text-[10.5px] tracking-[0.08em] text-muted-foreground uppercase">{label}</p>
      <ol className="flex flex-col">
        {sections.map((section, at) => {
          const on = active === section.id;
          return (
            <li key={section.id}>
              <button type="button" aria-current={on ? 'true' : undefined} title={section.title} onClick={() => onPick(section.id)} data-jam-note-index-item={section.id}
                className={cn('flex w-full items-baseline gap-2 rounded-[3px] py-[3px] pr-1 text-left text-[13px] leading-snug outline-none hover:text-violet-800 focus-visible:ring-2 focus-visible:ring-violet-600/60 dark:hover:text-violet-200',
                  on ? 'font-medium text-violet-800 dark:text-violet-200' : 'text-foreground/80')}>
                <span className={cn('w-4 shrink-0 text-right font-mono text-[11px]', on ? 'text-violet-700 dark:text-violet-300' : 'text-muted-foreground')} aria-hidden="true">{at + 1}</span>
                <span className="line-clamp-2 min-w-0 break-words">{section.title}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function JamNotePage({ sections, className, onReading, active, onPick, indexLabel }: {
  sections: { id: string; title: string; byline?: ReactNode; body: ReactNode; actions?: ReactNode }[];
  className?: string;
  /** Told which note is at the top of the page as the reader scrolls. */
  onReading?: (id: string) => void;
  /** The note being read, marked in the index. */
  active?: string | null;
  /** A note picked in the index. With it (and more than one note) the page carries the index at its top right. */
  onPick?: (id: string) => void;
  indexLabel?: string;
}) {
  const reading = useRef(onReading);
  reading.current = onReading;
  const ids = sections.map((s) => s.id).join(' ');
  const indexed = !!onPick && sections.length > 1;
  // Once the index at the top has scrolled away, a small button in the corner keeps it at hand.
  const [away, setAway] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const desk = document.querySelector('[data-jam-note-page]')?.closest<HTMLElement>('[data-jam-desk]');
    if (!desk) return;
    let frame = 0;
    const look = () => {
      frame = 0;
      const edge = desk.getBoundingClientRect().top;
      const tops = [...desk.querySelectorAll<HTMLElement>('[data-jam-note-section]')].map((el) => ({ id: el.id.replace(/^jam-note-/, ''), top: el.getBoundingClientRect().top - edge }));
      const at = noteInView(tops, 80, desk.scrollTop > 0 && desk.scrollTop + desk.clientHeight >= desk.scrollHeight - 4);
      if (at) reading.current?.(at);
      const gone = desk.scrollTop > 200;
      setAway(gone);
      if (!gone) setOpen(false);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(look); };
    desk.addEventListener('scroll', onScroll, { passive: true });
    return () => { desk.removeEventListener('scroll', onScroll); if (frame) cancelAnimationFrame(frame); };
  }, [ids]);
  const at = sections.findIndex((s) => s.id === active);
  return (
    // Where the contents go depends on the room. With empty space beside a full-width page (1164px and up) they
    // stand in it, at the page's top right, and stay while it is read. With less, the page keeps its full width
    // and the contents lie over its top right corner, staying there as it scrolls under them (840px and up: beside
    // the text column, which is narrower than the page). Narrower still (a phone's sheet), they open the page,
    // and a button in the corner keeps them at hand once they have scrolled away.
    <div className="@container relative mx-auto w-full max-w-[1200px]" data-jam-note-layout="">
      {indexed && (
        <div className="pointer-events-none sticky top-0 z-10 hidden h-0 @[840px]:block @[1164px]:hidden">
          <div className="pointer-events-auto absolute top-3 right-3 w-[200px] rounded-md border bg-[var(--jam-paper,var(--card))]/95 px-3.5 py-3 shadow-[0_6px_22px_-12px_rgba(0,0,0,0.45)] backdrop-blur-sm" data-jam-note-index="over">
            <NoteIndex sections={sections} active={active} onPick={onPick!} label={indexLabel || ''} />
          </div>
        </div>
      )}
      {indexed && away && (
        <div className="pointer-events-none sticky top-0 z-10 hidden h-0 sm:block @[840px]:hidden" data-jam-note-index-corner="">
          <div className="pointer-events-auto absolute top-2 right-2 flex flex-col items-end gap-1.5">
            <button type="button" aria-expanded={open} title={indexLabel} onClick={() => setOpen((now) => !now)} data-jam-note-index-button=""
              className="inline-flex items-center gap-1.5 rounded-full border bg-[var(--jam-paper,var(--card))] px-2.5 py-1 font-mono text-[11.5px] text-muted-foreground shadow-sm outline-none hover:border-violet-700 hover:text-foreground focus-visible:ring-2 focus-visible:ring-violet-600/60 dark:hover:border-violet-400">
              <List className="size-3.5" aria-hidden="true" />{at >= 0 ? `${at + 1} / ${sections.length}` : sections.length}
            </button>
            {open && (
              <div className="w-[240px] rounded-md border bg-[var(--jam-paper,var(--card))] p-3 shadow-lg">
                <NoteIndex sections={sections} active={active} onPick={(id) => { setOpen(false); onPick!(id); }} label={indexLabel || ''} />
              </div>
            )}
          </div>
        </div>
      )}
      <div className="flex items-start justify-center gap-6">
      <JamPaper data-jam-note-page="" className={cn('mx-0 min-w-0 max-w-[940px] flex-1', className)}>
        {indexed && (
          <div className="mb-5 border-b pb-4 sm:float-right sm:mb-4 sm:ml-7 sm:w-[220px] sm:border-b-0 sm:border-l sm:pb-0 sm:pl-4 @[840px]:hidden" data-jam-note-index="top">
            <NoteIndex sections={sections} active={active} onPick={onPick!} label={indexLabel || ''} />
          </div>
        )}
        {sections.map((section, at) => (
          <section key={section.id} id={`jam-note-${section.id}`} className={cn('scroll-mt-6', at > 0 && 'clear-both mt-10 border-t pt-9')} data-jam-note-section="">
            {/* (The first title keeps clear of the contents lying on the page's corner.) */}
            <h2 className={cn('font-serif text-[29px] leading-[1.15] font-medium tracking-[-0.01em] break-words', indexed && at === 0 && '@[840px]:pr-[190px] @[1164px]:pr-0')}>{section.title}</h2>
            {section.byline && <p className="mt-1.5 text-[13px] text-muted-foreground">{section.byline}</p>}
            <div className="mt-4 break-words text-[15.5px] leading-[1.6] [&_.markdown-content]:max-w-[38em] [&_.markdown-content]:text-[length:inherit] [&_.markdown-content]:leading-[inherit]" data-jam-topic-text="">{section.body}</div>
            {section.actions && <div className="mt-5">{section.actions}</div>}
          </section>
        ))}
      </JamPaper>
      {indexed && (
        <aside className="sticky top-0 hidden max-h-[calc(100dvh-220px)] w-[200px] shrink-0 overflow-y-auto border-l py-1 pl-4 @[1164px]:block" data-jam-note-index="side">
          <NoteIndex sections={sections} active={active} onPick={onPick!} label={indexLabel || ''} />
        </aside>
      )}
      </div>
    </div>
  );
}
