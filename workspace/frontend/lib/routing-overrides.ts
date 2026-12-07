'use client';
/**
 * The agents a sender just handed a message to. The poll only brings new
 * messages, so the message's own metadata keeps its old routing_choice; this
 * keeps the badges and the picker in step with what was dispatched, across a
 * scroll that unmounts the row. Readers merge it with the stored choice
 * (message-audience.tsx), so a newer stored choice is never hidden by it.
 */
import { useSyncExternalStore } from 'react';

export interface RoutingOverride {
  status: string;
  agent?: string;
  agents?: string[];
  /** Each agent's assignment event, so its state is timed from there. */
  assignment_event_ids?: Record<string, string>;
}

const overrides = new Map<string, RoutingOverride>();
const listeners = new Set<() => void>();

export function setRoutingOverride(messageId: string, choice: RoutingOverride) {
  overrides.set(messageId, choice);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRoutingOverride(messageId: string): RoutingOverride | undefined {
  return useSyncExternalStore(subscribe, () => overrides.get(messageId), () => undefined);
}
