'use client';

import type { ReactNode } from 'react';
import { Maximize2 } from 'lucide-react';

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
    <figure className="my-6 -mx-1 overflow-hidden rounded-md border bg-background sm:-mx-4" data-jam-note-embed={name}>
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
export function JamNotePage({ sections, className }: {
  sections: { id: string; title: string; byline?: ReactNode; body: ReactNode; actions?: ReactNode }[];
  className?: string;
}) {
  return (
    <JamPaper data-jam-note-page="" className={cn('max-w-[820px]', className)}>
      {sections.map((section, at) => (
        <section key={section.id} id={`jam-note-${section.id}`} className={cn('scroll-mt-6', at > 0 && 'mt-10 border-t pt-9')} data-jam-note-section="">
          <h2 className="font-serif text-[29px] leading-[1.15] font-medium tracking-[-0.01em] break-words">{section.title}</h2>
          {section.byline && <p className="mt-1.5 text-[13px] text-muted-foreground">{section.byline}</p>}
          <div className="mt-4 break-words text-[15.5px] leading-[1.6] [&_.markdown-content]:max-w-[38em] [&_.markdown-content]:text-[length:inherit] [&_.markdown-content]:leading-[inherit]" data-jam-topic-text="">{section.body}</div>
          {section.actions && <div className="mt-5">{section.actions}</div>}
        </section>
      ))}
    </JamPaper>
  );
}
