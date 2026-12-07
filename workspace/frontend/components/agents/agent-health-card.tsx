'use client';
/**
 * The agent profile's health check: whether the agent can take work, when
 * that was last checked, why it failed and what to do next, with the same
 * "Re-test" the thread banner offers. Device agents only; a built-in or cloud
 * agent has no device check to show.
 */
import { CircleCheck, CircleHelp, RefreshCw, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { retestAgentHealth, useAgentHealth } from '@/lib/agent-health-store';
import { probeFailed } from '@/lib/collab';
import { useFormatters, useT } from '@/lib/i18n';
import type { WorkspaceAgent } from '@/lib/types';

export function AgentHealthCard({ agent }: { agent: WorkspaceAgent }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const entry = useAgentHealth().get(agent.agentName);
  if (!entry) return null;
  const { probe, checking } = entry;
  const failed = probeFailed(probe);
  const passed = probe?.ok === true;
  const guidance = failed ? (probe?.guidance || []).slice(0, 3) : [];

  const icon = failed ? <TriangleAlert className="size-4 text-destructive" />
    : passed ? <CircleCheck className="size-4 text-success" />
    : <CircleHelp className="size-4 text-muted-foreground" />;
  const title = failed ? t('agentHealth.failedTitle') : passed ? t('agentHealth.passedTitle') : t('agentHealth.unverifiedTitle');

  return (
    <section className="space-y-2 py-4" aria-label={t('agentHealth.section')}>
      <div className="flex items-center gap-2">
        {icon}
        <h4 className="min-w-0 flex-1 text-sm font-medium">{title}</h4>
        <Button
          variant="outline"
          size="xs"
          disabled={checking}
          onClick={() => void retestAgentHealth(agent.agentName, entry.nodeId, probe?.at ?? null)}
        >
          {checking ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}
          {checking ? t('chat.probeRetesting') : t('chat.probeRetest')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {probe?.at ? t('agentHealth.lastChecked', { time: timeAgo(probe.at) }) : t('agentHealth.neverChecked')}
        {failed && probe?.since && probe.since !== probe.at ? ` · ${t('agentHealth.failingSince', { time: timeAgo(probe.since) })}` : ''}
      </p>
      {failed && probe?.message && <p className="text-xs wrap-break-word text-destructive">{probe.message}</p>}
      {!failed && !passed && <p className="text-xs text-muted-foreground">{t('agentHealth.unverifiedHint')}</p>}
      {guidance.length > 0 && (
        <div className="space-y-0.5 text-xs text-muted-foreground">
          <p className="font-medium text-foreground/80">{t('agentHealth.nextSteps')}</p>
          {guidance.map((line, i) => <p key={i}>→ {line}</p>)}
        </div>
      )}
    </section>
  );
}
