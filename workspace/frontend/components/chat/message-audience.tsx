'use client';

import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
import { ConversationBadge, RoutedAgentBadge, RoutingPendingBadge } from './routing-badge';
import { RoutingChoiceCard } from './routing-choice-card';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { DeliveryBadges } from './delivery-badges';
import { useDeliveryStates } from './thread-delivery';
import { AssignAgentsPicker } from './assign-agents-picker';
import { useRoutingOverride, type RoutingOverride } from '@/lib/routing-overrides';

export function messageAudience(message: WorkspaceMessage): 'human' | 'agent' | 'pending' | 'routing' | null {
  if (message.sessionId.startsWith('dm:') || message.metadata.recalled
      || message.metadata.approval_id || message.metadata.approval || message.messageType !== 'chat') return null;
  if (message.messageId.startsWith('optimistic-')) return message.metadata._routingPending === true ? 'routing' : null;
  const choice = message.metadata.routing_choice as { status?: string } | undefined;
  if (choice?.status === 'assigned') return 'agent';
  if (choice?.status === 'pending') return 'pending';
  if (message.targetAgents?.some(name => name !== '__no_response__')) return 'agent';
  return message.targetAgents?.length === 1 && message.targetAgents[0] === '__no_response__' ? 'human' : null;
}

/** The agents a message went to: its routing targets, or the one it was assigned to afterwards. */
function recipientsOf(message: WorkspaceMessage): string[] {
  const choice = message.metadata.routing_choice as { agent?: string; agents?: string[] } | undefined;
  const names = message.targetAgents?.filter(name => !name.startsWith('__')) || [];
  for (const name of [...(choice?.agents || []), ...(choice?.agent ? [choice.agent] : [])]) {
    if (typeof name === 'string' && !names.includes(name)) names.push(name);
  }
  return names;
}

/** The stored routing choice plus what was dispatched here since: agents from both, never fewer. */
function withOverride(message: WorkspaceMessage, override: RoutingOverride): WorkspaceMessage {
  const stored = (message.metadata.routing_choice || {}) as { status?: string; agent?: string; agents?: string[]; assignment_event_ids?: Record<string, string> };
  const agents = [...new Set([...(stored.agents || (stored.agent ? [stored.agent] : [])), ...(override.agents || [])])];
  return { ...message, metadata: { ...message.metadata, routing_choice: {
    ...stored, status: 'assigned', agent: stored.agent || override.agent || agents[0], agents,
    assignment_event_ids: { ...(override.assignment_event_ids || {}), ...(stored.assignment_event_ids || {}) },
  } } };
}

/** Sent without an @, so the sender may still hand it to more agents. */
function sentWithoutMention(message: WorkspaceMessage): boolean {
  return message.targetAgents?.length === 1 && message.targetAgents[0] === '__no_response__'
    && !message.metadata.routing_assignment && !message.metadata.approval_id && !message.metadata.approval;
}

export function MessageAudience({ message: stored, isSender, agents = [] }: { message: WorkspaceMessage; isSender: boolean; agents?: WorkspaceAgent[] }) {
  // A choice the sender just made here, ahead of the next read of the thread.
  const override = useRoutingOverride(stored.messageId);
  const message = override ? withOverride(stored, override) : stored;
  const audience = messageAudience(message);
  const names = audience === 'agent' ? recipientsOf(message) : [];
  const states = useDeliveryStates(message, names);
  if (!audience) return null;
  if (audience === 'routing') return <div className="mt-2"><RoutingPendingBadge /></div>;
  if (audience === 'pending') return <RoutingChoiceCard message={message} agents={agents} />;
  if (audience === 'agent') {
    return <div className="mt-2 flex flex-wrap items-center gap-2">{states && names.length
      ? <DeliveryBadges names={names} states={states} agents={agents} />
      : <RoutedAgentBadge names={names} agents={agents} />}
      {isSender && sentWithoutMention(message) && <AssignAgentsPicker message={message} assigned={names} addMore />}</div>;
  }
  return isSender
    ? <RoutingChoiceCard message={message} agents={agents} conversation />
    : <div className="mt-2"><ConversationBadge /></div>;
}

/** Completion routing can pause for a person or finish without an agent handoff. */
export function CompletionAudience({ message, agents = [] }: { message: WorkspaceMessage; agents?: WorkspaceAgent[] }) {
  const continuation = message.metadata.orchestration as { action?: string; agent?: string; reason?: string } | undefined;
  const choice = message.metadata.routing_choice as { continuation?: boolean; task?: string; reason?: string } | undefined;
  // Older completion failures persisted an empty assignment prompt. They
  // describe no remaining work and must not invite an arbitrary handoff.
  const legacyUnavailable = choice?.continuation === true && !choice.task?.trim()
    && choice.reason === 'Could not confidently choose the next agent.';
  if (continuation?.action === 'wait' || continuation?.action === 'stop' || legacyUnavailable) {
    return <div className="mt-2"><WithTooltip label={continuation?.reason || choice?.reason}><span className="inline-flex"><ConversationBadge /></span></WithTooltip></div>;
  }
  if (continuation?.action === 'next' && typeof continuation.agent === 'string') {
    return <div className="mt-2"><RoutedAgentBadge names={[continuation.agent]} agents={agents} /></div>;
  }
  return <RoutingChoiceCard message={message} agents={agents} />;
}
