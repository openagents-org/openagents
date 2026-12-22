'use client';
/**
 * One shared copy of every device agent's last health check.
 *
 * The check rides the device heartbeat (GET /v1/nodes). The sidebar, the
 * thread banners, the @-mention picker and the agent profile all read it, so
 * an agent that is connected but failing its check reads "unavailable" in
 * every one of them at once, and a re-test started in one place shows as
 * "checking" in all of them.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { workspaceApi } from './api';
import type { NodeAgent, NodeProbe } from './types';

/** A device agent's health: the device it runs on and its last check, if any. */
export interface AgentHealth {
  nodeId: string;
  probe: NodeProbe | null;
  /** Its type, how it signs in and where it calls: says whose console holds its quota. */
  type: string;
  authMode: NodeAgent['authMode'];
  baseUrlHost: string | null;
  /** A re-test asked for here has not reported back yet. */
  checking: boolean;
}

/** Probes refresh hourly on the device; a slow poll keeps up with them. */
const POLL_MS = 90_000;
/** A re-test is waited on this long (attempts × interval) before giving up. */
const RETEST_POLLS = 30;
const RETEST_INTERVAL_MS = 5_000;

type Snapshot = { workspace: string; byName: ReadonlyMap<string, AgentHealth> };

const EMPTY: Snapshot = { workspace: '', byName: new Map() };
let snapshot: Snapshot = EMPTY;
type DeviceAgent = Omit<AgentHealth, 'checking'>;
let probes = new Map<string, DeviceAgent>();
/** The workspace `probes` was read from. */
let probesWorkspace = '';
const retesting = new Set<string>();
const listeners = new Set<() => void>();
let readers = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let inflight: Promise<void> | null = null;
/** The workspace `inflight` reads; a request for another one is not shared. */
let inflightWorkspace = '';

// Optional calls: tests stand in a partial workspaceApi, and the store is read on every agent row.
const currentWorkspace = () => workspaceApi.currentWorkspaceId?.() ?? '';
const configured = () => !!workspaceApi.isConfigured?.() && typeof workspaceApi.listNodes === 'function';

function publish() {
  const workspace = probesWorkspace;
  const byName = new Map<string, AgentHealth>();
  for (const [name, entry] of probes) byName.set(name, { ...entry, checking: retesting.has(name) });
  snapshot = { workspace, byName };
  for (const listener of listeners) listener();
}

/** Read every device's agents again. Concurrent callers share one request. */
export function loadAgentHealth(): Promise<void> {
  if (!configured()) return Promise.resolve();
  const workspace = currentWorkspace();
  if (inflight && inflightWorkspace === workspace) return inflight;
  inflightWorkspace = workspace;
  const request: Promise<void> = workspaceApi.listNodes().then((nodes) => {
    if (currentWorkspace() !== workspace) return;
    const next = new Map<string, DeviceAgent>();
    for (const node of nodes) {
      for (const agent of node.agents || []) {
        next.set(agent.name, {
          nodeId: node.nodeId, probe: agent.probe ?? null, type: agent.type,
          authMode: agent.authMode ?? null, baseUrlHost: agent.baseUrlHost ?? null,
        });
      }
    }
    probes = next;
    probesWorkspace = workspace;
    publish();
  }).finally(() => { if (inflight === request) inflight = null; });
  inflight = request;
  return request;
}

/**
 * Run an agent's health check again: the device picks the command up on its
 * next poll and reports through the heartbeat, so this polls until a check
 * newer than the one on screen arrives.
 */
export async function retestAgentHealth(name: string, nodeId: string, prevAt: string | null) {
  if (retesting.has(name)) return;
  retesting.add(name);
  publish();
  try {
    await workspaceApi.enqueueNodeCommand(nodeId, 'probe_agent', { name });
    for (let i = 0; i < RETEST_POLLS; i++) {
      await new Promise((resolve) => setTimeout(resolve, RETEST_INTERVAL_MS));
      await loadAgentHealth().catch(() => {});
      const fresh = probes.get(name)?.probe;
      if (fresh && fresh.at !== prevAt) return;
    }
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  } finally {
    retesting.delete(name);
    publish();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Every device agent's health, by agent name. An agent missing from the map
 * does not run on a device (built-in, cloud) and has no check to show.
 * Polls while anything reads it.
 */
export function useAgentHealth(): ReadonlyMap<string, AgentHealth> {
  const current = useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
  const workspace = currentWorkspace();
  useEffect(() => {
    readers += 1;
    if (readers === 1) {
      loadAgentHealth().catch(() => {});
      timer = setInterval(() => { loadAgentHealth().catch(() => {}); }, POLL_MS);
    } else if (snapshot.workspace !== workspace) {
      loadAgentHealth().catch(() => {});
    }
    return () => {
      readers -= 1;
      if (readers === 0 && timer) { clearInterval(timer); timer = null; }
    };
  }, [workspace]);
  // Another workspace's answer is never shown for this one.
  return current.workspace === workspace ? current.byName : EMPTY.byName;
}

/** Test seam: forget everything. */
export function resetAgentHealth() {
  probes = new Map();
  probesWorkspace = '';
  retesting.clear();
  snapshot = EMPTY;
  for (const listener of listeners) listener();
}
