'use client';

import { cn } from '@/lib/utils';
import { useFormatters, useT } from '@/lib/i18n';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import {
  Activity,
  Brain,
  CheckCircle2,
  Pencil,
  RefreshCw,
  Search,
  Star,
  Terminal,
  User,
  Wrench,
  Eye,
} from 'lucide-react';
import { Kbd } from '@/components/ui/kbd';
import { Spinner } from '@/components/ui/spinner';
import type { WorkspaceAgent, WorkspaceMessage, WorkspaceSession } from '@/lib/types';
import type { TileData } from './use-monitor-tiles';

interface MonitorTileProps {
  session: WorkspaceSession;
  tileData: TileData | undefined;
  isActive: boolean;
  isCompleted: boolean;
  agents: WorkspaceAgent[];
  onClick: () => void;
  /** Keyboard shortcut number (1-6) shown as a badge on the tile. */
  shortcutKey?: number;
}

// ── Parsing (mirrors intermediate-steps.tsx patterns) ──

interface ParsedStep {
  type: 'thinking' | 'tool_call' | 'status' | 'compacting';
  label: string;
}

function parseStep(msg: WorkspaceMessage): ParsedStep {
  const content = msg.content;

  if (msg.messageType === 'thinking' || content === 'thinking...' || content.toLowerCase() === 'thinking') {
    // Extract actual thinking text if present
    const thinkMatch = content.match(/^\*\*Thinking:\*\*\n([\s\S]+)$/);
    if (thinkMatch) {
      return { type: 'thinking', label: thinkMatch[1].trim().slice(0, 80) };
    }
    if (content !== 'thinking...' && content.toLowerCase() !== 'thinking' && msg.messageType === 'thinking') {
      return { type: 'thinking', label: content.slice(0, 80) };
    }
    return { type: 'thinking', label: 'thinking...' };
  }

  // Tool call: **Using tool:** `ToolName`
  const toolMatch = content.match(/\*\*Using tool:\*\*\s*`([^`]+)`/);
  if (toolMatch) {
    const raw = toolMatch[1];
    const clean = raw.replace(/^mcp__[^_]+__/, '');
    // Extract summary (file path, command, etc.)
    const fileMatch = content.match(/'file_path':\s*'([^']+)'/);
    const cmdMatch = content.match(/'command':\s*'([^']+)'/);
    const summary = fileMatch?.[1] || cmdMatch?.[1]?.slice(0, 60) || '';
    return { type: 'tool_call', label: summary ? `${clean} › ${summary}` : clean };
  }

  // Codex: **Running:** `command`
  const runMatch = content.match(/\*\*Running:\*\*\s*`([^`]+)`/);
  if (runMatch) {
    return { type: 'tool_call', label: `Bash › ${runMatch[1].slice(0, 60)}` };
  }

  // Codex: **Editing:** `filename`
  const editMatch = content.match(/\*\*Editing:\*\*\s*`([^`]+)`/);
  if (editMatch) {
    return { type: 'tool_call', label: `Edit › ${editMatch[1]}` };
  }

  // Compacting
  if (/compact/i.test(content)) {
    return { type: 'compacting', label: 'Vibing...' };
  }

  // General status
  return { type: 'status', label: content.replace(/\n+/g, ' ').trim().slice(0, 80) };
}

const STEP_ICONS: Record<string, typeof Wrench> = {
  thinking: Brain,
  tool_call: Wrench,
  status: Activity,
  compacting: RefreshCw,
};

// Map common tool names to specific icons
function getToolIcon(label: string): typeof Wrench {
  if (/^(Read|Edit|Write|Pencil)\b/.test(label)) return label.startsWith('Read') ? Eye : Pencil;
  if (/^Bash\b/.test(label)) return Terminal;
  if (/^(Glob|Grep|Search)\b/.test(label)) return Search;
  return Wrench;
}

// ── Helpers ──

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + '...';
}

function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*/g, '')
    .replace(/`{1,3}/g, '')
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/\n+/g, ' ')
    .trim();
}

// ── Tile Component ──

export function MonitorTile({ session, tileData, isActive, isCompleted, agents, onClick, shortcutKey }: MonitorTileProps) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const participants = session.participants || [];
  const sessionAgents = agents.filter((a) => participants.includes(a.agentName));

  const activityMs = session.lastEventAt;
  const displayTime = activityMs
    ? timeAgo(new Date(activityMs).toISOString())
    : session.createdAt ? timeAgo(session.createdAt) : '';

  const lastUser = tileData?.lastUserMessage;
  const lastAgent = tileData?.lastAgentMessage;
  const recentSteps = tileData?.recentSteps || [];
  const agentIsWorking = lastAgent && (lastAgent.messageType === 'status' || lastAgent.messageType === 'thinking');

  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group/tile flex cursor-pointer flex-col overflow-hidden rounded-xl bg-card p-3.5 text-left text-card-foreground ring-1 ring-foreground/10 transition-[background-color,box-shadow] outline-none hover:bg-muted/50 hover:ring-foreground/25 focus-visible:ring-3 focus-visible:ring-ring/50',
        isActive && 'thread-wip',
        // Finished and not yet opened: glow green, as the thread list does, so
        // a wall of tiles shows at a glance which ones are done. Opening the
        // tile acknowledges it and the glow stops.
        isCompleted && !isActive && 'monitor-tile-done',
      )}
    >
      {/* Header: avatars + title + time */}
      <div className="mb-2.5 flex shrink-0 items-center gap-2 border-b border-border/60 pb-2.5">
        <div className="flex *:not-first:-ml-1.5 shrink-0">
          {sessionAgents.slice(0, 3).map((agent) => (
            <div key={agent.agentName} className="border-2 border-background rounded-full">
              <AgentAvatar name={agent.agentName} size={18} />
            </div>
          ))}
        </div>
        {session.starred && <Star className="size-3 text-warning fill-warning shrink-0" />}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {session.title || t('monitor.untitled')}
        </span>
        {isCompleted ? (
          <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-label={t('threads.finished')} />
        ) : (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{displayTime}</span>
        )}
        {shortcutKey && (
          <Kbd className="shrink-0 opacity-60 transition-opacity group-hover/tile:opacity-100">{shortcutKey}</Kbd>
        )}
      </div>

      {/* Content area */}
      <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
        {/* Last user message (fall back to session title if not found in recent events) */}
        {lastUser || session.title ? (
          <div className="flex gap-1.5 items-start shrink-0 mb-1.5">
            <User className="size-3 shrink-0 text-muted-foreground mt-0.5" />
            <p className="text-xs text-muted-foreground line-clamp-2">
              {lastUser
                ? truncate(stripMarkdown(lastUser.content), 150)
                : truncate(session.title!, 150)}
            </p>
          </div>
        ) : !lastAgent && recentSteps.length === 0 ? (
          <p className="text-xs text-muted-foreground/50">{t('monitor.noMessages')}</p>
        ) : null}

        {/* Agent section: intermediate steps (working) or final response (done) */}
        {agentIsWorking && recentSteps.length > 0 ? (
          <div className="flex-1 min-h-0 overflow-hidden flex flex-col justify-end">
            {/* Show steps from bottom up, newest at bottom — reversed to fill from bottom */}
            <div className="overflow-hidden flex flex-col gap-0.5">
              {[...recentSteps].reverse().map((step) => {
                const parsed = parseStep(step);
                const Icon = parsed.type === 'tool_call' ? getToolIcon(parsed.label) : STEP_ICONS[parsed.type];
                return (
                  <div key={step.messageId} className="flex items-center gap-1.5 min-w-0">
                    <Icon className={cn(
                      'size-3 shrink-0',
                      parsed.type === 'thinking' && 'text-warning',
                      parsed.type === 'tool_call' && 'text-foreground/80',
                      parsed.type === 'status' && 'text-success',
                      parsed.type === 'compacting' && 'animate-spin text-info',
                    )} />
                    <span className={cn(
                      'text-xs truncate min-w-0 text-muted-foreground',
                      parsed.type === 'thinking' && 'italic',
                      parsed.type === 'compacting' && 'text-info/80 italic',
                    )}>
                      {parsed.type === 'compacting' ? t('monitor.compacting')
                        : parsed.type === 'thinking' && parsed.label === 'thinking...' ? t('monitor.thinking')
                        : parsed.label}
                    </span>
                  </div>
                );
              })}
            </div>
            {/* Activity dots */}
            <div className="shrink-0 mt-0.5">
              <Spinner className="size-3 text-muted-foreground/50" />
            </div>
          </div>
        ) : lastAgent ? (
          <div className="flex gap-1.5 items-start flex-1 min-h-0">
            <AgentAvatar name={lastAgent.senderName} size={14} className="mt-0.5" />
            <p className="min-w-0 text-xs leading-relaxed text-foreground line-clamp-4">
              {truncate(stripMarkdown(lastAgent.content), 320)}
            </p>
          </div>
        ) : null}
      </div>
    </button>
  );
}
