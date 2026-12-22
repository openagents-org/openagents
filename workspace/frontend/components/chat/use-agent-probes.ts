'use client';

import { useCallback, useMemo, useState } from 'react';
import { retestAgentHealth, useAgentHealth } from '@/lib/agent-health-store';
import type { NodeProbe } from '@/lib/types';

export type AgentProbeEntry = { probe: NodeProbe; nodeId: string };

/**
 * Per-agent smoke-test results for the thread banners. A failing probe means
 * a participant will likely never answer even though it shows online —
 * surface it in the thread BEFORE the user invests in a message. The results
 * come from the shared health store, so the banner, the sidebar and the
 * mention picker always agree.
 */
export function useAgentProbes() {
  const health = useAgentHealth();
  const agentProbes = useMemo(() => {
    const m = new Map<string, AgentProbeEntry>();
    for (const [name, entry] of health) if (entry.probe) m.set(name, { probe: entry.probe, nodeId: entry.nodeId });
    return m;
  }, [health]);
  const retesting = useMemo(() => new Set([...health].filter(([, entry]) => entry.checking).map(([name]) => name)), [health]);
  // Dismiss only this result in this thread; a new health check can warn again.
  const [dismissedProbes, setDismissedProbes] = useState<Set<string>>(new Set());

  const retestAgent = useCallback((name: string, nodeId: string, prevAt: string) => retestAgentHealth(name, nodeId, prevAt), []);

  const dismissProbe = useCallback((key: string) => {
    setDismissedProbes((previous) => new Set(previous).add(key));
  }, []);

  return { agentProbes, dismissedProbes, dismissProbe, retesting, retestAgent };
}
