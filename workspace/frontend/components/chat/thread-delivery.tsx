'use client';
/**
 * The thread a message sits in, for the per-agent delivery state under it
 * (see lib/delivery-status.ts). ChatMessages provides it; a message rendered
 * anywhere else simply shows no state.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { agentBusyInThread } from './use-queued-messages';
import { deliveryState, isSettled, type DeliveryState } from '@/lib/delivery-status';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';

interface ThreadDelivery {
  messages: WorkspaceMessage[];
  agents: WorkspaceAgent[];
  now: number;
}

const ThreadDeliveryContext = createContext<ThreadDelivery | null>(null);

/** Time moves the "no response" verdict, so the states are re-read this often. */
const TICK_MS = 30_000;

export function ThreadDeliveryProvider({ messages, agents, children }: { messages: WorkspaceMessage[]; agents: WorkspaceAgent[]; children: ReactNode }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);
  return <ThreadDeliveryContext.Provider value={{ messages, agents, now }}>{children}</ThreadDeliveryContext.Provider>;
}

/** Each named agent's state for this message; null outside a thread. */
export function useDeliveryStates(message: WorkspaceMessage, names: string[]): Record<string, DeliveryState> | null {
  const thread = useContext(ThreadDeliveryContext);
  if (!thread || message.messageId.startsWith('optimistic-')) return null;
  const states: Record<string, DeliveryState> = {};
  for (const name of names) {
    const agent = thread.agents.find((a) => a.agentName === name);
    const busyHere = !!agent && ((agent.busyChannels ?? []).includes(message.sessionId)
      || agentBusyInThread(agent, message.sessionId, thread.messages, thread.now));
    states[name] = deliveryState(thread.messages, message, name, { busyHere, now: thread.now });
  }
  return states;
}

export { isSettled };
