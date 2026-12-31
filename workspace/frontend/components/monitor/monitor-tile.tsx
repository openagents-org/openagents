'use client';

import { cn } from '@/lib/utils';
import { useFormatters, useT } from '@/lib/i18n';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { CheckCircle2, Eye, Globe, Pencil, Search, Star, Terminal, User, Wrench } from 'lucide-react';
import { Kbd } from '@/components/ui/kbd';
import { Spinner } from '@/components/ui/spinner';
import { elapsedShort, parseTileStep, tileReplyParagraphs, type TileStep } from '@/lib/monitor-tile-text';
import type { WorkspaceAgent, WorkspaceSession } from '@/lib/types';
import type { TileData } from './use-monitor-tiles';

interface MonitorTileProps {
  session: WorkspaceSession;
  tileData: TileData | undefined;
  isActive: boolean;
  isCompleted: boolean;
  agents: WorkspaceAgent[];
  onClick: () => void;
  /** Keyboard shortcut number (1-9) shown as a badge on the tile. */
  shortcutKey?: number;
}

function toolIcon(tool: string): typeof Wrench {
  if (/^(Read|Glob|NotebookRead)$/.test(tool)) return Eye;
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return Pencil;
  if (/^(Bash|Shell)$/.test(tool)) return Terminal;
  if (/^(Grep|Search|ToolSearch)$/.test(tool)) return Search;
  if (/^Web/.test(tool)) return Globe;
  return Wrench;
}

/** Fades the last lines out instead of cutting text mid-line or mid-word. */
const FADE_BOTTOM = '[mask-image:linear-gradient(to_bottom,black_calc(100%-1.75rem),transparent)]';
const FADE_TOP = '[mask-image:linear-gradient(to_top,black_calc(100%-1.25rem),transparent)]';

export function MonitorTile({ session, tileData, isActive, isCompleted, agents, onClick, shortcutKey }: MonitorTileProps) {
  const t = useT();
  const { timeAgoShort } = useFormatters();
  const participants = session.participants || [];
  const sessionAgents = agents.filter((a) => participants.includes(a.agentName));

  const activityMs = session.lastEventAt;
  const displayTime = activityMs
    ? timeAgoShort(new Date(activityMs).toISOString())
    : session.createdAt ? timeAgoShort(session.createdAt) : '';

  const lastUser = tileData?.lastUserMessage;
  const lastAgent = tileData?.lastAgentMessage;
  const recentSteps = tileData?.recentSteps || [];
  const stepsShowWork = !!lastAgent && (lastAgent.messageType === 'status' || lastAgent.messageType === 'thinking');
  // The tile's own messages are a few seconds fresher than the workspace's
  // list of working threads, and the two must not disagree on one tile.
  const working = isActive || stepsShowWork;
  const finished = isCompleted && !working;

  // Newest first. The agent's own words lead the tile; its tool calls follow
  // as a short log, so a row of shell commands is not all there is to read.
  const steps: TileStep[] = recentSteps.map((m) => parseTileStep(m.content, m.messageType));
  const note = steps.find((s) => s.kind === 'note');
  const toolSteps = steps.filter((s) => s.kind === 'tool');
  const latestIsTool = steps[0]?.kind === 'tool';

  const since = lastUser?.createdAt ? Date.parse(lastUser.createdAt) : NaN;
  const elapsed = Number.isFinite(since) ? elapsedShort(Date.now() - since) : '';
  const reply = !working && lastAgent ? tileReplyParagraphs(lastAgent.content) : [];

  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group/tile relative flex cursor-pointer flex-col overflow-hidden rounded-xl bg-card p-3.5 text-left text-card-foreground ring-1 ring-foreground/10 transition-[background-color,box-shadow] outline-none hover:bg-muted/50 hover:ring-foreground/25 focus-visible:ring-3 focus-visible:ring-ring/50',
        // At work: a soft blue halo, so the busy tiles stand out on the wall.
        working && 'monitor-tile-working',
        // Finished and not yet opened: glow green, as the thread list does, so
        // a wall of tiles shows at a glance which ones are done. Opening the
        // tile acknowledges it and the glow stops.
        finished && 'monitor-tile-done',
      )}
    >
      {/* Header: who, which thread, and its state in words */}
      <div className="relative mb-2.5 flex shrink-0 items-center gap-2 border-b border-border/60 pb-2.5">
        <div className="flex shrink-0 *:not-first:-ml-1.5">
          {sessionAgents.slice(0, 3).map((agent) => (
            <div key={agent.agentName} className="rounded-full border-2 border-background">
              <AgentAvatar name={agent.agentName} size={18} />
            </div>
          ))}
        </div>
        {session.starred && <Star className="size-3 shrink-0 fill-warning text-warning" />}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {session.title || t('monitor.untitled')}
        </span>
        {working ? (
          <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium tabular-nums text-foreground">
            <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-info" />
            {elapsed ? t('monitor.workingFor', { time: elapsed }) : t('monitor.workingNow')}
          </span>
        ) : finished ? (
          <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-success">
            <CheckCircle2 className="size-3.5" aria-hidden />
            {t('monitor.finishedAgo', { time: displayTime })}
          </span>
        ) : (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{displayTime}</span>
        )}
        {shortcutKey && (
          <Kbd className="shrink-0 opacity-60 transition-opacity group-hover/tile:opacity-100">{shortcutKey}</Kbd>
        )}
        {/* A line that keeps moving under the header: work is under way. */}
        {working && <span aria-hidden className="monitor-tile-progress absolute inset-x-0 -bottom-px h-px" />}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* What was asked (falls back to the title when it is out of reach) */}
        {lastUser || session.title ? (
          <div className="mb-2 flex shrink-0 items-start gap-1.5">
            <User className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
            <p className="line-clamp-2 text-xs text-muted-foreground">
              {tileReplyParagraphs(lastUser ? lastUser.content : session.title!, 240).join(' ')}
            </p>
          </div>
        ) : !lastAgent && recentSteps.length === 0 ? (
          <p className="text-xs text-muted-foreground/50">{t('monitor.noMessages')}</p>
        ) : null}

        {working ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {note && (
              <p className="mb-2 line-clamp-3 shrink-0 text-xs leading-relaxed text-foreground">{note.label}</p>
            )}
            <div className={cn('flex min-h-0 flex-1 flex-col justify-end overflow-hidden', FADE_TOP)}>
              <div className="flex flex-col gap-1">
                {[...toolSteps].reverse().map((step, i, all) => {
                  const current = latestIsTool && i === all.length - 1;
                  const Icon = toolIcon(step.tool);
                  return (
                    <div key={`${all.length - i}`} className={cn('flex min-w-0 items-center gap-1.5 text-xs', current ? 'text-foreground' : 'text-muted-foreground/80')}>
                      {current ? <Spinner className="size-3 shrink-0" /> : <Icon className="size-3 shrink-0 opacity-70" />}
                      <span className="shrink-0">{step.tool}</span>
                      <span className="min-w-0 truncate font-mono text-[11px] opacity-80">{step.label}</span>
                    </div>
                  );
                })}
                {!latestIsTool && (
                  <div className="flex items-center gap-1.5 text-xs text-foreground">
                    <Spinner className="size-3 shrink-0" />
                    <span>{steps[0]?.kind === 'compacting' ? t('monitor.compacting') : t('monitor.thinking')}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : reply.length > 0 && lastAgent ? (
          <div className="flex min-h-0 flex-1 items-start gap-1.5">
            <AgentAvatar name={lastAgent.senderName} size={14} className="mt-0.5" />
            <div className={cn('h-full min-w-0 flex-1 overflow-hidden text-xs leading-relaxed', FADE_BOTTOM)}>
              {reply.map((paragraph, i) => (
                <div key={i} className={cn(i === 0 ? 'text-foreground' : 'mt-1.5 text-foreground/65')}>
                  {paragraph.split('\n').map((line, j) => (
                    // A list item that wraps continues under its own text, not under the bullet.
                    <p key={j} className={cn(/^(•|\d+[.)])\s/.test(line) && 'pl-3 -indent-3')}>{line}</p>
                  ))}
                </div>
              ))}
            </div>
          </div>
        ) : lastUser ? (
          <p className="text-xs text-muted-foreground/60">{t('monitor.noReplyYet')}</p>
        ) : null}
      </div>
    </button>
  );
}
