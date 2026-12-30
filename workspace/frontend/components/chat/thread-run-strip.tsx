'use client';
/**
 * Who is working in this thread right now, above the composer: each agent's
 * current step (when its adapter reports steps) or just that it is running,
 * how long since it last did something, and a Stop for that agent alone —
 * the others keep going. The header's Stop still stops everyone.
 *
 * Shown only while two or more agents have a row: with a single agent the
 * thread already shows its step and the header's Stop stops it, so the strip
 * would repeat both.
 */
import { useEffect, useState } from 'react';
import { Check, RotateCw, Square, TriangleAlert } from 'lucide-react';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { STOP_CONFIRM_MS, recordStopOutcome, settleStop, stopAgentInThread, stopRequestFor, useStopRequest, useStopRequestsVersion, type StopRequest } from '@/lib/agent-stop-store';
import { agentLabel } from '@/lib/helpers';
import { useFormatters, useT } from '@/lib/i18n';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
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

/** The fewest rows the strip is worth showing for. */
export const MIN_RUN_ROWS = 2;

/**
 * Whether an agent has a row, and the stop that row shows. A row is there
 * while the agent works, and around a stop: while it is stopping, briefly
 * after it took, and until a failed or unconfirmed one stops mattering.
 */
export function runRowState(working: boolean, request: StopRequest | undefined, stepAt: string | null, now: number): { stop: StopRequest | undefined; visible: boolean } {
  // New work after a stop that took starts a fresh run: the old outcome no longer applies.
  const at = stepAt ? Date.parse(stepAt) : NaN;
  // A stop that failed or was never confirmed stops mattering once the agent
  // is idle again: whatever it was running has ended one way or another.
  const stale = !!request && (
    (request.phase === 'stopped' && Number.isFinite(at) && at > request.at + 1000)
    || ((request.phase === 'failed' || request.phase === 'unconfirmed') && !working && now - request.at > STOP_CONFIRM_MS));
  const stop = stale ? undefined : request;
  const showStopped = stop?.phase === 'stopped' && now - stop.at < STOPPED_VISIBLE_MS;
  const visible = !!(working || showStopped || stop?.phase === 'stopping' || stop?.phase === 'failed' || stop?.phase === 'unconfirmed');
  return { stop, visible };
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

  const { stop, visible } = runRowState(working, request, step?.at ?? null, Date.now());
  if (!visible) return null;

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

export function ThreadRunStrip({ channel, participants, agents, messages, isDM }: {
  channel: string;
  participants: string[];
  agents: WorkspaceAgent[];
  messages: WorkspaceMessage[];
  /** A DM's stop is addressed differently; the header's Stop handles it. */
  isDM: boolean;
}) {
  const members = agents.filter((a) => participants.includes(a.agentName));
  // "Updated 2 minutes ago" and the brief "Stopped" move with time, not only with new messages.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, []);
  // Re-render when any agent's stop changes: the row count below depends on them.
  useStopRequestsVersion();
  const now = Date.now();
  const rows = members.filter((agent) => runRowState(
    agentRunningInThread(agent, channel, messages),
    stopRequestFor(channel, agent.agentName),
    latestStep(agent.agentName, messages)?.at ?? null,
    now,
  ).visible).length;
  if (rows < MIN_RUN_ROWS) return null;
  return (
    <ul className="flex flex-col gap-1 px-1 pb-1" aria-live="polite">
      {members.map((agent) => (
        <RunRow key={agent.agentName} agent={agent} channel={channel} messages={messages} canStop={!isDM} />
      ))}
    </ul>
  );
}
