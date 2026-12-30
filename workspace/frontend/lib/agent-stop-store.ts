'use client';
/**
 * Stopping one agent in a thread, while the others keep going.
 *
 * The stop goes to that agent alone (a `stop` control naming the thread), so
 * other agents' runs in the same thread are untouched. It is "stopping" until
 * the agent's own notice arrives — "Execution stopped by user." or "Stopping
 * failed …" — and "unconfirmed" if none comes, so the user can try again.
 */
import { useSyncExternalStore } from 'react';
import { workspaceApi } from './api';
import type { WorkspaceMessage } from './types';
import { stopNoticeOutcome } from './delivery-status';

export type StopPhase = 'stopping' | 'stopped' | 'failed' | 'unconfirmed';

export interface StopRequest {
  /** When the stop was sent (ms). Only messages after it can confirm it. */
  at: number;
  phase: StopPhase;
  /** The agent's own words when the stop failed. */
  reason?: string;
}

/** No notice by then: the stop is shown as unconfirmed, with Retry. */
export const STOP_CONFIRM_MS = 30_000;
/** Messages stamped this much before the request still count (clock skew). */
const SKEW_MS = 5_000;

const requests = new Map<string, StopRequest>();
const listeners = new Set<() => void>();
const keyOf = (channel: string, agent: string) => `${workspaceApi.currentWorkspaceId?.() ?? ''}\n${channel}\n${agent}`;
let version = 0;
const emit = () => { version += 1; for (const listener of listeners) listener(); };

function set(key: string, request: StopRequest) {
  requests.set(key, request);
  emit();
}

/** Ask one agent to stop its work in one thread. A second click while stopping sends nothing. */
export async function stopAgentInThread(channel: string, agent: string) {
  const key = keyOf(channel, agent);
  if (requests.get(key)?.phase === 'stopping') return;
  const at = Date.now();
  set(key, { at, phase: 'stopping' });
  try {
    await workspaceApi.sendAgentControl(agent, 'stop', { channel });
  } catch (err) {
    set(key, { at, phase: 'unconfirmed', reason: err instanceof Error ? err.message : String(err) });
    return;
  }
  setTimeout(() => {
    const current = requests.get(key);
    if (current?.at === at && current.phase === 'stopping') set(key, { ...current, phase: 'unconfirmed' });
  }, STOP_CONFIRM_MS);
}

/**
 * Settle a pending stop from the thread: the agent's notice after the request
 * says stopped or failed. Pure; returns the request unchanged when nothing
 * in `messages` answers it.
 */
export function settleStop(request: StopRequest, agent: string, messages: WorkspaceMessage[]): StopRequest {
  if (request.phase !== 'stopping' && request.phase !== 'unconfirmed') return request;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.senderType !== 'agent' || m.senderName !== agent) continue;
    const at = m.createdAt ? Date.parse(m.createdAt) : NaN;
    if (Number.isFinite(at) && at < request.at - SKEW_MS) break;
    const outcome = stopNoticeOutcome(m);
    if (!outcome) continue;
    return outcome === 'failed'
      ? { ...request, phase: 'failed', reason: m.content }
      : { ...request, phase: 'stopped' };
  }
  return request;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The stop asked for on this agent in this thread, if any. */
export function useStopRequest(channel: string, agent: string): StopRequest | undefined {
  return useSyncExternalStore(subscribe, () => requests.get(keyOf(channel, agent)), () => undefined);
}

/** The stop asked for on this agent in this thread, read outside a hook. Pair
 *  it with useStopRequestsVersion so the reader re-renders when a stop changes. */
export function stopRequestFor(channel: string, agent: string): StopRequest | undefined {
  return requests.get(keyOf(channel, agent));
}

/** Changes whenever any stop request does: for a component that reads several
 *  agents' requests with stopRequestFor. */
export function useStopRequestsVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => 0);
}

/** Record what the thread said about a pending stop (see settleStop). */
export function recordStopOutcome(channel: string, agent: string, outcome: StopRequest) {
  const key = keyOf(channel, agent);
  const current = requests.get(key);
  if (current && current.at === outcome.at && current.phase !== outcome.phase) set(key, outcome);
}

/** Forget a settled stop, e.g. once its agent starts new work. */
export function clearStopRequest(channel: string, agent: string) {
  if (requests.delete(keyOf(channel, agent))) emit();
}
