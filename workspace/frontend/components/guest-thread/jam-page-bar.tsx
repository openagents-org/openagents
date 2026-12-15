'use client';
/* The jam page as a page: when the open file last changed and which version it is, the page's own
   actions in the header (comment, share, continue in your agent, the rest under More), and the bar
   under the work for someone who is only reading. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, MessageSquare, MoreHorizontal, PanelRight, Share2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useFormatters, useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/** "Updated 2 minutes ago · version 3", for the file that is open (or the newest one). */
export function JamVersionLine({ updatedAt, version }: { updatedAt: string | null; version: number | null }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  // Re-read the clock every minute so "2 minutes ago" doesn't go stale on an open page.
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!updatedAt) return null;
  return (
    <span className="hidden shrink-0 whitespace-nowrap text-[13px] text-muted-foreground lg:inline" data-jam-version={version ?? ''}>
      {t('jamPage.updated', { ago: timeAgo(updatedAt) })}
      {version ? ` · ${t('jamPage.version', { n: version })}` : ''}
    </span>
  );
}

export interface JamPageActionsProps {
  /** Open comments on the open file; the button shows only where the page has a Comments tab. */
  comments: number;
  onComment?: () => void;
  /** The owner's Share opens the guest link and who may use it; without it, Share copies `url`. */
  onShare?: () => void;
  url: string;
  /** The owner's way to carry on from any agent (the private line for it). */
  onContinue?: () => void;
  /** One button that stays in view: claim or move for the owner, fork for a reader. */
  primary?: ReactNode;
  /** Everything else the header used to hold. */
  more?: ReactNode;
  panelOpen: boolean;
  onTogglePanel?: () => void;
}

export function JamPageActions({ comments, onComment, onShare, url, onContinue, primary, more, panelOpen, onTogglePanel }: JamPageActionsProps) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    // A dialog opened from the menu (publish, fork) lives outside this box: leave the menu alone while it is up.
    const away = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (box.current?.contains(target) || target?.closest('[role="dialog"], [data-radix-popper-content-wrapper]')) return;
      setMoreOpen(false);
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [moreOpen]);
  const share = () => {
    if (onShare) { onShare(); return; }
    void navigator.clipboard?.writeText(url).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  const plain = 'h-8 rounded-md px-[11px] max-sm:px-2';
  return (
    <div ref={box} className="relative ml-auto flex shrink-0 items-center gap-1.5 [&_[data-slot=button]]:h-8 [&_[data-slot=button]]:rounded-md" data-jam-page-actions="">
      {onComment && (
        <Button variant="outline" size="sm" className={plain} onClick={onComment} data-jam-page-comment="">
          <MessageSquare data-icon="inline-start" />{t('jamPage.comment')}
          {comments > 0 && <span className="rounded-lg bg-muted px-[5px] font-mono text-[11px] font-normal text-muted-foreground tabular-nums">{comments}</span>}
        </Button>
      )}
      <Button variant="outline" size="sm" className={plain} onClick={share} aria-label={t('jamPage.share')} data-jam-page-share="" data-owner-link-button={onShare ? '' : undefined}>
        {copied ? <Check data-icon="inline-start" /> : <Share2 data-icon="inline-start" />}
        <span className="max-sm:hidden">{copied ? t('jamPage.linkCopied') : t('jamPage.share')}</span>
      </Button>
      {onContinue && (
        <Button size="sm" className="h-8 rounded-md bg-violet-700 px-[11px] text-white hover:bg-violet-800 max-md:hidden dark:bg-violet-400 dark:text-violet-950 dark:hover:bg-violet-300" onClick={onContinue} title={t('jamAgentUpdate.openHint')} data-jam-page-continue="">
          {t('jamPage.continue')}
        </Button>
      )}
      {primary}
      {more && (
        <Button variant="ghost" size="icon-sm" className="size-8 text-muted-foreground" aria-label={t('jamPage.more')} title={t('jamPage.more')} aria-haspopup="menu" aria-expanded={moreOpen}
          onClick={() => setMoreOpen((now) => !now)} data-jam-page-more="">
          <MoreHorizontal />
        </Button>
      )}
      {/* Stays mounted while closed: a button in it may own a dialog that is open. */}
      {more && (
        <div className={cn('absolute right-0 top-[calc(100%+8px)] z-40 flex min-w-44 flex-col items-stretch gap-2 rounded-md border bg-popover p-3 text-popover-foreground shadow-lg [&_[data-slot=button]]:justify-start [&_[data-slot=button]]:px-[11px] [&_[data-slot=button]]:!inline-flex', !moreOpen && 'hidden')}
          role="menu" aria-label={t('jamPage.more')} data-jam-page-more-menu="">
          {onContinue && (
            // In a wrapper: the menu forces its buttons to show, which would beat a hidden class on the button itself.
            <div className="flex flex-col md:hidden">
              <Button variant="outline" size="sm" onClick={() => { setMoreOpen(false); onContinue(); }} data-jam-page-continue="menu">{t('jamPage.continue')}</Button>
            </div>
          )}
          {more}
        </div>
      )}
      {onTogglePanel && (
        <Button variant="ghost" size="icon-sm" className={cn('size-8', panelOpen ? 'text-foreground' : 'text-muted-foreground')} aria-pressed={panelOpen}
          aria-label={t(panelOpen ? 'jamPage.closePanel' : 'jamPage.openPanel')} title={t(panelOpen ? 'jamPage.closePanel' : 'jamPage.openPanel')} onClick={onTogglePanel} data-jam-panel-toggle="">
          <PanelRight />
        </Button>
      )}
    </div>
  );
}

/** Under the work: ask about it (opens the conversation), and for a reader, where the page came from. */
export function JamPageFoot({ agent, showAsk, onAsk, visitor }: { agent: string | null; showAsk: boolean; onAsk: () => void; visitor: boolean }) {
  const t = useT();
  if (!showAsk && !visitor) return null;
  return (
    <div className="flex h-[54px] shrink-0 items-center gap-4 border-t bg-background px-4" data-jam-page-foot="">
      {visitor && (
        <p className="shrink-0 text-[13px] text-muted-foreground">
          {t('jamPage.madeWith')}{' '}
          <a href="https://openagents.org/jam" target="_blank" rel="noreferrer" className="font-medium text-violet-700 underline-offset-4 hover:underline dark:text-violet-300" data-jam-page-made-with="">
            {t('jamPage.showYours')} <span aria-hidden="true">→</span>
          </a>
        </p>
      )}
      {showAsk && (
        <button type="button" onClick={onAsk} data-jam-page-ask=""
          className="ml-auto flex h-[38px] w-[min(100%,520px)] min-w-0 items-center gap-2 rounded-md border bg-card pr-1 pl-3 text-left text-sm text-muted-foreground outline-none hover:border-foreground/40 focus-visible:ring-2 focus-visible:ring-violet-600/40">
          <span className="min-w-0 flex-1 truncate">{agent ? t('jamPage.askPage', { agent }) : t('jamPage.askPageNoAgent')}</span>
          <span className="shrink-0 rounded bg-foreground px-3 py-1.5 text-[13px] font-semibold text-background">{t('jamPage.ask')}</span>
        </button>
      )}
    </div>
  );
}
