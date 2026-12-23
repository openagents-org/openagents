'use client';
/**
 * Who is working in this thread right now, above the composer: each agent's
 * current step (when its adapter reports steps) or just that it is running,
 * how long since it last did something, and a Stop for that agent alone —
 * the others keep going. The header's Stop still stops everyone.
 */
import { useEffect, useState } from 'react';
import { Check, RefreshCw, RotateCw, Square, TriangleAlert } from 'lucide-react';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { STOP_CONFIRM_MS, recordStopOutcome, settleStop, stopAgentInThread, useStopRequest } from '@/lib/agent-stop-store';
import { agentLabel } from '@/lib/helpers';
import { useFormatters, useT } from '@/lib/i18n';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
import { useWorkspace } from '@/lib/workspace-context';
import { agentRunningInThread } from './use-queued-messages';

const STEP_TYPES = new Set(['status', 'thinking', 'todos']);
/** A stop that took is still shown this long, so the click visibly landed. */
const STOPPED_VISIBLE_MS = 15_000;

/** The agent's newest step in the thread: what it is doing, and when it said so. */
function latestStep(agent: string, messages: WorkspaceMessage[]): { text: string; at: string | null } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.senderType !== 'agent' || m.senderName !== agent || m.messageType === 'loading') continue;
    if (!STEP_TYPES.has(m.messageType)) return null;
    const line = m.content.split('\n').map((l) => l.trim()).find(Boolean) || '';
    return { text: line, at: m.createdAt };
  }
  return null;
}

function RunRow({ agent, channel, messages, canStop }: { agent: WorkspaceAgent; channel: string; messages: WorkspaceMessage[]; canStop: boolean }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const request = useStopRequest(channel, agent.agentName);
  const working = agentRunningInThread(agent, channel, messages);
  const step = latestStep(agent.agentName, messages);

  useEffect(() => {
    if (!request) return;
    const settled = settleStop(request, agent.agentName, messages);
    if (settled !== request) recordStopOutcome(channel, agent.agentName, settled);
  }, [request, messages, agent.agentName, channel]);

  // New work after a stop that took starts a fresh run: the old outcome no longer applies.
  const stepAt = step?.at ? Date.parse(step.at) : NaN;
  // A stop that failed or was never confirmed stops mattering once the agent
  // is idle again: whatever it was running has ended one way or another.
  const stale = !!request && (
    (request.phase === 'stopped' && Number.isFinite(stepAt) && stepAt > request.at + 1000)
    || ((request.phase === 'failed' || request.phase === 'unconfirmed') && !working && Date.now() - request.at > STOP_CONFIRM_MS));
  const stop = stale ? undefined : request;
  const showStopped = stop?.phase === 'stopped' && Date.now() - stop.at < STOPPED_VISIBLE_MS;
  if (!working && !showStopped && stop?.phase !== 'stopping' && stop?.phase !== 'failed' && stop?.phase !== 'unconfirmed') return null;

  const label = agentLabel(agent);
  return (
    <li className="flex min-w-0 items-center gap-2 text-xs" data-run-agent={agent.agentName}>
      <AgentAvatar name={agent.agentName} size={16} />
      <span className="shrink-0 font-medium text-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground" title={step?.text}>
        {stop?.phase === 'stopped' ? t('runStrip.stopped')
          : step?.text || t('runStrip.running')}
        {step?.at && stop?.phase !== 'stopped' && <span className="text-muted-foreground/70"> · {t('runStrip.updated', { time: timeAgo(step.at) })}</span>}
      </span>
      {canStop && (
        stop?.phase === 'stopping' ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground" role="status"><Spinner className="size-3" />{t('runStrip.stopping')}</span>
        ) : stop?.phase === 'stopped' ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground" role="status"><Check className="size-3" />{t('runStrip.stopped')}</span>
        ) : stop?.phase === 'failed' || stop?.phase === 'unconfirmed' ? (
          <WithTooltip label={stop.reason || t('runStrip.unconfirmedHint')}>
            <Button variant="ghost" size="xs" className="shrink-0 text-destructive" onClick={() => void stopAgentInThread(channel, agent.agentName)}>
              <TriangleAlert data-icon="inline-start" />
              {t(stop.phase === 'failed' ? 'runStrip.stopFailed' : 'runStrip.unconfirmed')}
              <RotateCw data-icon="inline-end" />
            </Button>
          </WithTooltip>
        ) : (
          <WithTooltip label={t('runStrip.stopHint', { agent: label })}>
            <Button variant="ghost" size="xs" className="shrink-0 text-muted-foreground" aria-label={t('runStrip.stopHint', { agent: label })} onClick={() => void stopAgentInThread(channel, agent.agentName)}>
              <Square data-icon="inline-start" className="fill-current" />{t('runStrip.stop')}
            </Button>
          </WithTooltip>
        )
      )}
    </li>
  );
}

/**
 * Fetch the thread and the agents again, without sending anything — for a
 * "working" that looks like it should have ended. It shows when it last
 * succeeded, and says so when it could not reach the server.
 */
function RefreshStatus({ channel, onRefresh }: { channel: string; onRefresh: () => Promise<boolean> }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const [state, setState] = useState<{ channel: string; phase: 'idle' | 'refreshing' | 'failed'; at?: number }>({ channel, phase: 'idle' });
  // A result belongs to the thread it was asked for; another thread starts clean.
  const current = state.channel === channel ? state : { channel, phase: 'idle' as const };
  const refresh = async () => {
    if (current.phase === 'refreshing') return;
    setState({ ...current, phase: 'refreshing' });
    const ok = await onRefresh().catch(() => false);
    setState((prev) => prev.channel !== channel ? prev : ok ? { channel, phase: 'idle', at: Date.now() } : { ...prev, phase: 'failed' });
  };
  return (
    <WithTooltip label={t('runStrip.refreshHint')}>
      <Button variant="ghost" size="xs" className={current.phase === 'failed' ? 'text-destructive' : 'text-muted-foreground'}
        disabled={current.phase === 'refreshing'} onClick={() => void refresh()}>
        {current.phase === 'refreshing' ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}
        {current.phase === 'failed' ? t('runStrip.refreshFailed')
          : current.at ? t('runStrip.refreshedAt', { time: timeAgo(new Date(current.at).toISOString()) })
          : t('runStrip.refresh')}
      </Button>
    </WithTooltip>
  );
}

export function ThreadRunStrip({ channel, participants, agents, messages, isDM, onRefresh }: {
  channel: string;
  participants: string[];
  agents: WorkspaceAgent[];
  messages: WorkspaceMessage[];
  /** A DM's stop is addressed differently; the header's Stop handles it. */
  isDM: boolean;
  /** Re-read the thread and agents; false when the server was unreachable. */
  onRefresh?: () => Promise<boolean>;
}) {
  const { activeSessionIds } = useWorkspace();
  const members = agents.filter((a) => participants.includes(a.agentName));
  // "Updated 2 minutes ago" and the brief "Stopped" move with time, not only with new messages.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, []);
  if (members.length === 0) return null;
  const working = activeSessionIds.has(channel) || members.some((a) => agentRunningInThread(a, channel, messages));
  return (
    <ul className="flex flex-col gap-1 px-1 pb-1" aria-live="polite">
      {members.map((agent) => (
        <RunRow key={agent.agentName} agent={agent} channel={channel} messages={messages} canStop={!isDM} />
      ))}
      {working && onRefresh && <li className="flex justify-end"><RefreshStatus channel={channel} onRefresh={onRefresh} /></li>}
    </ul>
  );
}
