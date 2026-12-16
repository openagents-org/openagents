'use client';

import type { ReactNode } from 'react';
import { ArrowLeft, ArrowRight, CalendarClock, FileText, Globe, MessageSquare } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * The left side of a jam page (setup, visitor, owner): what the agent knows (topics) and what
 * it made (artifacts) as two labelled rows, and under them the open topic or file.
 */

export interface WorkTopic { id: string; title: string; /** Setup: the safety check found something in it. */ flagged?: boolean }
export interface WorkArtifact { id: string; name: string; kind: 'file' | 'browser' | 'routine'; title?: string }

// Both rows' labels are one width, so the pills and the chips start on the same line.
const LABEL = 'flex shrink-0 items-center gap-[7px] whitespace-nowrap text-[12.5px] font-semibold text-foreground lg:w-[150px]';
const HINT = 'text-xs font-normal text-muted-foreground';
const CHIP = 'inline-flex max-w-64 shrink-0 items-center border bg-card outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-600/60';

export function JamWorkRows({ topics, artifacts, activeTopic, activeArtifact, onTopic, onArtifact, labels, trailing, lead, thumb, className }: {
  topics: WorkTopic[];
  artifacts: WorkArtifact[];
  activeTopic?: string | null;
  activeArtifact?: string | null;
  onTopic: (id: string) => void;
  onArtifact: (artifact: WorkArtifact) => void;
  labels: { topics: string; topicsHint: string; artifacts: string; artifactsHint: string; noArtifacts: string; flagged?: string };
  /** Before the artifacts in their row (the jam page: back to the notes). */
  lead?: ReactNode;
  /** At the end of the artifacts row (setup: "Preview as guest"). */
  trailing?: ReactNode;
  /** A small preview of the artifact. With it the artifacts are tiles (the preview over the name) instead of chips. */
  thumb?: (artifact: WorkArtifact) => ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('shrink-0 border-b bg-background', className)} data-jam-work-rows="">
      {topics.length > 0 && (
        <div className="flex min-h-10 items-center gap-1.5 border-b px-3 py-1.5" data-jam-row="topics">
          <span className={LABEL}><MessageSquare className="size-3.5 text-muted-foreground" aria-hidden="true" />{labels.topics}<span className={HINT}>{labels.topicsHint}</span></span>
          <ul className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] " aria-label={labels.topics}>
            {topics.map((topic, index) => {
              const on = activeTopic === topic.id;
              return (
                <li key={topic.id} className="flex shrink-0">
                  <button type="button" aria-pressed={on} title={topic.title} onClick={() => onTopic(topic.id)} data-share-topic={topic.id}
                    className={cn(CHIP, 'gap-[7px] rounded-full py-[3px] pr-3 pl-1 text-[13px] font-medium', on ? 'border-violet-700 bg-violet-700/[0.13] dark:border-violet-400 dark:bg-violet-400/15' : 'hover:border-violet-700 dark:hover:border-violet-400')}>
                    <span className={cn('grid size-[18px] shrink-0 place-items-center rounded-full font-mono text-[10.5px] leading-none', on ? 'bg-violet-700 text-white dark:bg-violet-400 dark:text-violet-950' : 'bg-muted text-muted-foreground')} aria-hidden="true">{index + 1}</span>
                    <span className="truncate">{topic.title}</span>
                    {topic.flagged && <span className="size-1.5 shrink-0 rounded-full bg-destructive" title={labels.flagged} data-jam-topic-flagged="" />}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div className="flex min-h-10 items-center gap-1.5 px-3 py-1.5" data-jam-row="artifacts">
        <span className={LABEL}><FileText className="size-3.5 text-muted-foreground" aria-hidden="true" />{labels.artifacts}<span className={HINT}>{labels.artifactsHint}</span></span>
        {lead}
        {artifacts.length === 0
          ? <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground" data-jam-no-artifacts="">{labels.noArtifacts}</span>
          : (
            <ul className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] " aria-label={labels.artifacts}>
              {artifacts.map((artifact) => {
                const on = activeArtifact === artifact.id;
                const Icon = artifact.kind === 'browser' ? Globe : artifact.kind === 'routine' ? CalendarClock : FileText;
                const chip = thumb
                  ? cn(CHIP, 'w-[124px] flex-col items-stretch gap-1 rounded-[5px] p-1 text-left font-mono text-[11px]', on ? 'border-foreground text-foreground shadow-[inset_0_-2px_0_var(--foreground)]' : 'text-muted-foreground hover:border-foreground hover:text-foreground')
                  : cn(CHIP, 'gap-1.5 rounded-[4px] py-1 pr-2.5 pl-[7px] font-mono text-xs', on ? 'border-foreground text-foreground shadow-[inset_0_-2px_0_var(--foreground)]' : 'text-muted-foreground hover:border-foreground');
                const inner = thumb
                  ? <><span className="block h-[50px] w-full overflow-hidden rounded-[3px] border bg-muted" data-jam-artifact-thumb="">{thumb(artifact)}</span><span className="truncate px-0.5 leading-[1.35]">{artifact.name}</span></>
                  : <><Icon className="size-[13px] shrink-0" aria-hidden="true" /><span className="truncate">{artifact.name}</span></>;
                return (
                  <li key={`${artifact.kind}:${artifact.id}`} className="flex shrink-0">
                    {artifact.kind === 'routine'
                      ? <span className={cn(chip, 'cursor-default hover:bg-background hover:text-muted-foreground')} title={artifact.title} data-routine-tile="">{inner}</span>
                      : <button type="button" aria-pressed={on} title={artifact.title || artifact.name} onClick={() => onArtifact(artifact)} className={chip} data-jam-artifact-chip={artifact.id}>{inner}</button>}
                  </li>
                );
              })}
            </ul>
          )}
        {trailing && <span className="ml-auto flex shrink-0 items-center gap-0.5 pl-3 text-[13px] text-muted-foreground">{trailing}</span>}
      </div>
    </div>
  );
}

/** The muted desk the open topic or file lies on. */
export function JamDesk({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('min-h-0 flex-1 overflow-y-auto bg-[var(--jam-desk,var(--muted))] p-3 sm:px-[22px] sm:pt-[22px] sm:pb-9', className)} data-jam-desk="">{children}</div>;
}

/** How a sheet lies on the desk: a hairline, a fine edge under it and a soft, low shadow. */
export const JAM_SHEET = 'rounded-[4px] border bg-[var(--jam-paper,var(--card))] shadow-[0_1px_0_rgba(0,0,0,0.25),0_18px_40px_-22px_rgba(0,0,0,0.55)]';

/** A small outlined label in the mono face ("PUBLIC", "GUEST", "CLOUD COPY"). */
export function JamTag({ children, className, ...rest }: { children: ReactNode; className?: string } & React.HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-[4px] border px-[7px] font-mono text-[11px] leading-[1.7] tracking-[0.03em] whitespace-nowrap text-muted-foreground uppercase', className)} {...rest}>{children}</span>;
}

/** A sheet of paper on the desk. */
export function JamPaper({ children, className, ...rest }: { children: ReactNode; className?: string } & React.HTMLAttributes<HTMLElement>) {
  return <article className={cn('mx-auto w-full max-w-[740px] px-5 py-6 sm:px-[42px] sm:pt-8 sm:pb-[38px]', JAM_SHEET, className)} {...rest}>{children}</article>;
}

/**
 * One topic, as a page: where it sits among the topics, its title, then what the agent wrote
 * about it (the caller renders the Markdown), and what to do next.
 */
export function JamTopicPage({ position, byline, title, note, children, actions, previous, next, labels, className }: {
  /** "Topic 1 of 3". */
  position: string;
  byline?: ReactNode;
  title: string;
  note?: ReactNode;
  children: ReactNode;
  /** Under the text: ask the agent about it, the files it is applied in. */
  actions?: ReactNode;
  previous?: { title: string; onOpen: () => void } | null;
  next?: { title: string; onOpen: () => void } | null;
  labels: { previous: string; next: string };
  /** For the sheet itself (inside a dialog: no card of its own). */
  className?: string;
}) {
  return (
    <JamPaper data-jam-topic-page="" className={className}>
      <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-muted-foreground">
        <span className="rounded-full bg-foreground px-[9px] py-[3px] font-mono text-[10.5px] leading-none font-semibold tracking-[0.05em] text-background uppercase">{position}</span>
        {byline}
      </p>
      <h2 className="mt-3 font-serif text-[29px] leading-[1.15] font-medium tracking-[-0.01em] break-words">{title}</h2>
      {note}
      <div className="mt-4 max-w-[38em] break-words text-[15.5px] leading-[1.6] [&_.markdown-content]:text-[length:inherit] [&_.markdown-content]:leading-[inherit] [&_.markdown-content>*:last-child]:mb-0" data-jam-topic-text="">{children}</div>
      {actions && <div className="mt-6 flex flex-col gap-4">{actions}</div>}
      {(previous || next) && (
        <nav className="mt-8 flex items-start justify-between gap-4 border-t pt-4 text-sm">
          {previous
            ? <button type="button" onClick={previous.onOpen} aria-label={`${labels.previous}: ${previous.title}`} className="flex min-w-0 items-center gap-1.5 text-left text-muted-foreground hover:text-foreground" data-jam-topic-previous=""><ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate font-medium">{previous.title}</span></button>
            : <span />}
          {next && <button type="button" onClick={next.onOpen} aria-label={`${labels.next}: ${next.title}`} className="flex min-w-0 items-center gap-1.5 text-right text-muted-foreground hover:text-foreground" data-jam-topic-next=""><span className="truncate font-medium">{next.title}</span><ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></button>}
        </nav>
      )}
    </JamPaper>
  );
}

/** A small mono heading over a group of chips or rows ("ASK @AGENT ABOUT THIS"). */
export function JamKicker({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn('font-mono text-[11px] tracking-[0.05em] text-muted-foreground uppercase', className)}>{children}</p>;
}
