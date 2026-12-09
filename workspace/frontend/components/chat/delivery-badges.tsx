'use client';
/**
 * Who a message went to and where it stands with each of them: waiting to be
 * picked up, queued, working, done, failed, stopped or gone quiet. Replies
 * arrive in whatever order the agents finish; these badges say who is still
 * being waited on.
 */
import { ArrowRight, Check, CircleSlash, CircleX, Clock, ListOrdered, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { useAgentAvailability } from '@/hooks/use-agent-availability';
import { availabilityLabel, isAvailable } from '@/lib/collab';
import type { DeliveryState } from '@/lib/delivery-status';
import { externalAppLabel, externalAppOf } from '@/lib/external-agents';
import { agentLabel } from '@/lib/helpers';
import { useT } from '@/lib/i18n';
import type { WorkspaceAgent } from '@/lib/types';

const STATE_ICON: Record<DeliveryState, ReactNode> = {
  waiting: <Clock aria-hidden="true" />,
  queued: <ListOrdered aria-hidden="true" />,
  working: <Spinner aria-hidden="true" />,
  done: <Check aria-hidden="true" />,
  failed: <CircleX aria-hidden="true" />,
  stopped: <CircleSlash aria-hidden="true" />,
  no_response: <TriangleAlert aria-hidden="true" />,
};

const STATE_VARIANT: Record<DeliveryState, 'outline' | 'info' | 'success' | 'destructive' | 'warning' | 'secondary'> = {
  waiting: 'outline',
  queued: 'secondary',
  working: 'info',
  done: 'outline',
  failed: 'destructive',
  stopped: 'secondary',
  no_response: 'warning',
};

export function DeliveryBadges({ names, states, agents }: { names: string[]; states: Record<string, DeliveryState>; agents: WorkspaceAgent[] }) {
  const t = useT();
  const availabilityOf = useAgentAvailability();
  return (
    <span className="inline-flex max-w-full flex-wrap gap-1" role="status" aria-label={t('routing.toAgent')}>
      {names.map((name) => {
        const agent = agents.find((a) => a.agentName === name);
        const label = agent ? agentLabel(agent) : name;
        const state = states[name] ?? 'waiting';
        const availability = agent ? availabilityOf(agent) : null;
        // Not picked up yet by an agent that cannot take it: say why, not just "waiting".
        const blocked = (state === 'waiting' || state === 'no_response') && availability && !isAvailable(availability) && availability !== 'waiting';
        // An agent in another app answers when that app is woken or next checks in:
        // a slow pickup is expected there, not a fault.
        const externalApp = externalAppOf(agent?.agentType);
        const elsewhere = !!externalApp && !blocked && (state === 'waiting' || state === 'no_response');
        const app = externalApp ? externalAppLabel(externalApp) ?? t('connect.externalOtherApp') : '';
        const stateLabel = elsewhere ? t('delivery.external', { app }) : blocked ? availabilityLabel(t, availability) : t(`delivery.${state}`);
        const hint = elsewhere ? t('delivery.externalHint', { app }) : blocked ? t('delivery.blockedHint') : t(`delivery.${state}Hint`);
        return (
          <WithTooltip key={name} label={`${label} · ${stateLabel} — ${hint}`}>
            <Badge variant={elsewhere ? 'outline' : blocked ? 'warning' : STATE_VARIANT[state]} className="max-w-full" data-delivery-state={state}>
              <ArrowRight aria-hidden="true" className="opacity-60" strokeWidth={1.6} />
              <AgentAvatar name={name} size={14} />
              <span className="max-w-40 truncate">{label}</span>
              <span className="inline-flex items-center gap-1 opacity-80">
                {elsewhere ? STATE_ICON.waiting : blocked ? <TriangleAlert aria-hidden="true" /> : STATE_ICON[state]}
                {/* Done is the usual end: a tick, the word only in the tooltip. */}
                {(blocked || state !== 'done') && stateLabel}
              </span>
            </Badge>
          </WithTooltip>
        );
      })}
    </span>
  );
}
