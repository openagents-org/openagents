'use client';

import { useCallback } from 'react';
import { useAgentHealth } from '@/lib/agent-health-store';
import { agentAvailability, type AgentAvailability, type AvailabilityInput } from '@/lib/collab';
import { useWorkspace } from '@/lib/workspace-context';

/**
 * One availability per agent for every place that shows it — sidebar, rail,
 * thread roster, mention picker, profile: connection, pending approvals and
 * the device health check, read from the same sources so they never disagree.
 */
export function useAgentAvailability(): (agent: AvailabilityInput & { agentName: string }) => AgentAvailability {
  const { pendingApprovalsByAgent } = useWorkspace();
  const health = useAgentHealth();
  return useCallback(
    (agent) => agentAvailability(agent, pendingApprovalsByAgent?.[agent.agentName] ?? 0, health.get(agent.agentName)),
    [pendingApprovalsByAgent, health],
  );
}
