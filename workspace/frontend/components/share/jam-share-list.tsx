'use client';

import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** One thing the jam can share: a topic the agent wrote up, or a file it made. */
export interface ShareRow {
  kind: 'topic' | 'file';
  /** Its place in the draft's topics or files. */
  index: number;
  title: string;
  /** Under the title: what the topic says, or the file's size and where it is. */
  detail: string;
  kept: boolean;
  /** The checkbox's name ("Share …"). */
  keepLabel: string;
  /** The owner rewrote this topic. */
  edited?: boolean;
  /** What the safety check found in it ("1 secret"), when it found something. */
  flag?: string;
  /** Shown but not changeable (the demo's topics). */
  locked?: boolean;
}

export const VIEW_LINK = 'shrink-0 rounded-sm text-[13px] text-violet-700 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-violet-600/40 dark:text-violet-300';

/**
 * Everything the owner can share, as one list: topics first, then files. A tick keeps a row in
 * the jam; "View" opens it beside the list, ticked or not.
 */
export function JamShareList({ rows, labels, active, toggle, view, viewFile, hasTopics }: {
  rows: ShareRow[];
  labels: { topic: string; file: string; view: string; edited: string };
  /** The row open beside the list. */
  active?: { kind: 'topic' | 'file'; index: number } | null;
  toggle: (row: ShareRow) => void;
  view: (row: ShareRow) => void;
  /** Where a file opens in its own dialog (a phone): the "View" control for that file. */
  viewFile?: (row: ShareRow, className: string) => ReactNode;
  hasTopics: boolean;
}) {
  if (!rows.length) return null;
  return (
    <ul className="divide-y" data-jam-share-list="" {...(hasTopics ? { 'data-jam-topics': '' } : {})}>
      {rows.map((row) => {
        const topic = row.kind === 'topic';
        const on = active?.kind === row.kind && active.index === row.index;
        const marks = topic
          ? { 'data-jam-topic': row.index, 'data-jam-topic-kept': row.kept ? 'yes' : 'no' }
          : { 'data-jam-file': row.title, 'data-jam-file-kept': row.kept ? 'yes' : 'no' };
        return (
          <li key={`${row.kind}:${row.index}`} className="flex items-start gap-2.5 py-2.5" {...marks}>
            <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
              <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-violet-700" checked={row.kept} disabled={row.locked} onChange={() => toggle(row)}
                aria-label={row.keepLabel} {...(topic ? { 'data-jam-topic-keep': row.index } : { 'data-jam-file-keep': row.index })} />
              <span className="min-w-0 flex-1">
                <span className={cn('block break-words text-sm leading-snug', topic ? 'font-medium' : 'break-all font-mono text-[13px]', !row.kept && 'text-muted-foreground line-through')}>{row.title}</span>
                <span className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                  <span className="mr-1.5 rounded-sm border px-1 font-mono text-[10px] tracking-wider uppercase">{topic ? labels.topic : labels.file}</span>
                  {row.detail}
                </span>
              </span>
            </label>
            {row.edited && <span className="shrink-0 text-xs text-muted-foreground" data-jam-topic-edited="">{labels.edited}</span>}
            {row.flag && <span className="shrink-0 rounded-sm border border-destructive/45 px-1.5 font-mono text-[11px] leading-5 tracking-wide text-destructive uppercase" data-jam-row-flag="">{row.flag}</span>}
            {!topic && viewFile
              ? viewFile(row, VIEW_LINK)
              : <button type="button" className={VIEW_LINK} aria-pressed={on} aria-label={`${labels.view}: ${row.title}`} onClick={() => view(row)} data-jam-view={`${row.kind}:${row.index}`}>{labels.view}</button>}
          </li>
        );
      })}
    </ul>
  );
}
