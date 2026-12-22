'use client';
/**
 * The thread a message sits in, for the per-agent delivery state under it
 * (see lib/delivery-status.ts). ChatMessages provides it; a message rendered
 * anywhere else simply shows no state.
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { agentBusyInThread } from './use-queued-messages';
import { deliveryState, isSettled, observeServerClock, type DeliveryState, type ServerClock } from '@/lib/delivery-status';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';

interface ThreadDelivery {
  messages: WorkspaceMessage[];
  agents: WorkspaceAgent[];
  /** The server's time, as near as the thread tells: message times are the server's. */
  now: number;
  /** Each message's position in `messages`. */
  indexOf: Map<string, number>;
  /** States already worked out for these messages at this tick, by `messageId\nagent`. */
  cache: Map<string, DeliveryState>;
  /** Each agent's busy-here verdict for this tick. */
  busy: Map<string, boolean>;
}

const ThreadDeliveryContext = createContext<ThreadDelivery | null>(null);

/** Time moves the "no response" verdict, so the states are re-read this often. */
const TICK_MS = 30_000;

/**
 * `messages` must include the assignment events a sender's later picks
 * posted: each such agent is timed from its own assignment.
 */
export function ThreadDeliveryProvider({ messages, agents, children }: { messages: WorkspaceMessage[]; agents: WorkspaceAgent[]; children: ReactNode }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);
  // The browser's clock may be minutes off the server's, which stamps the
  // messages; each message that arrives here says by how much.
  const [clock, setClock] = useState<ServerClock | null>(null);
  useEffect(() => {
    setClock((prev) => observeServerClock(prev, messages, Date.now()));
  }, [messages]);
  const serverNow = now + (clock?.offset ?? 0);
  // One index and one cache per thread state, so a row that re-renders reads
  // its answer rather than scanning the thread again.
  const value = useMemo<ThreadDelivery>(() => ({
    messages, agents, now: serverNow,
    indexOf: new Map(messages.map((m, i) => [m.messageId, i])),
    cache: new Map(), busy: new Map(),
  }), [messages, agents, serverNow]);
  return <ThreadDeliveryContext.Provider value={value}>{children}</ThreadDeliveryContext.Provider>;
}

/** The event that handed `message` to `agent` after it was sent, if one did. */
function assignmentIdFor(message: WorkspaceMessage, agent: string): string | null {
  const choice = message.metadata?.routing_choice as
    { agent?: string; assignment_event_id?: string; assignment_event_ids?: Record<string, string> } | undefined;
  if (!choice) return null;
  const id = choice.assignment_event_ids?.[agent] ?? (choice.agent === agent ? choice.assignment_event_id : undefined);
  return typeof id === 'string' ? id : null;
}

/** Each named agent's state for this message; null outside a thread. */
export function useDeliveryStates(message: WorkspaceMessage, names: string[]): Record<string, DeliveryState> | null {
  const thread = useContext(ThreadDeliveryContext);
  if (!thread || message.messageId.startsWith('optimistic-')) return null;
  const sentTo = message.targetAgents || [];
  const states: Record<string, DeliveryState> = {};
  for (const name of names) {
    const key = `${message.messageId}\n${name}`;
    const cached = thread.cache.get(key);
    if (cached) { states[name] = cached; continue; }
    let state: DeliveryState;
    const assignment = sentTo.includes(name) ? null : assignmentIdFor(message, name);
    const anchorIndex = assignment ? thread.indexOf.get(assignment) : thread.indexOf.get(message.messageId);
    if (assignment && anchorIndex === undefined) {
      // Handed over just now: its assignment is not in the thread yet.
      state = 'waiting';
    } else {
      let busyHere = thread.busy.get(name);
      if (busyHere === undefined) {
        const agent = thread.agents.find((a) => a.agentName === name);
        busyHere = !!agent && ((agent.busyChannels ?? []).includes(message.sessionId)
          || agentBusyInThread(agent, message.sessionId, thread.messages, thread.now));
        thread.busy.set(name, busyHere);
      }
      const anchor = anchorIndex !== undefined ? thread.messages[anchorIndex] : message;
      state = deliveryState(thread.messages, message, name, { busyHere, now: thread.now, anchor, index: anchorIndex ?? -1 });
    }
    thread.cache.set(key, state);
    states[name] = state;
  }
  return states;
}

export { isSettled };
