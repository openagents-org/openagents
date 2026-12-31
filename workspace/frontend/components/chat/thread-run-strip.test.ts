// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const running = vi.hoisted(() => ({ agents: new Set<string>() }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key, useFormatters: () => ({ timeAgo: () => 'now' }) }));
vi.mock('@/lib/api', () => ({ workspaceApi: { currentWorkspaceId: () => 'test', sendAgentControl: async () => {} } }));
vi.mock('@/components/agents/agent-avatar', () => ({ AgentAvatar: () => null }));
vi.mock('@/components/ui/with-tooltip', () => ({ WithTooltip: ({ children }: { children: unknown }) => children }));
vi.mock('./use-queued-messages', () => ({ agentRunningInThread: (agent: { agentName: string }) => running.agents.has(agent.agentName) }));

import { stopAgentInThread } from '@/lib/agent-stop-store';
import type { WorkspaceAgent } from '@/lib/types';
import { ThreadRunStrip, runRowState } from './thread-run-strip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const agents = ['alpha', 'beta', 'gamma'].map((agentName) => ({ agentName }) as WorkspaceAgent);
let root: ReturnType<typeof createRoot> | null = null;

function rowsFor(working: string[], channel = 'thread-1') {
  running.agents = new Set(working);
  const host = document.createElement('div');
  root = createRoot(host);
  act(() => root!.render(createElement(ThreadRunStrip, { channel, isDM: false, agents, messages: [], participants: agents.map((a) => a.agentName) })));
  return [...host.querySelectorAll('[data-run-agent]')].map((row) => row.getAttribute('data-run-agent'));
}

afterEach(() => { act(() => root?.unmount()); root = null; });

it('stays hidden while nobody or a single agent is working', () => {
  expect(rowsFor([])).toEqual([]);
  expect(rowsFor(['alpha'])).toEqual([]);
});

it('lists each working agent once two or more are working', () => {
  expect(rowsFor(['alpha', 'gamma'])).toEqual(['alpha', 'gamma']);
});

it('keeps an agent that is being stopped beside the one still working', async () => {
  await act(async () => { await stopAgentInThread('thread-stop', 'beta'); });
  expect(rowsFor(['alpha'], 'thread-stop')).toEqual(['alpha', 'beta']);
});

it('gives a row to a working agent and around a stop, and drops outdated stops', () => {
  const now = 1_000_000;
  expect(runRowState(true, undefined, null, now).visible).toBe(true);
  expect(runRowState(false, undefined, null, now).visible).toBe(false);
  expect(runRowState(false, { at: now - 1000, phase: 'stopping' }, null, now).visible).toBe(true);
  expect(runRowState(false, { at: now - 5000, phase: 'stopped' }, null, now).visible).toBe(true);
  expect(runRowState(false, { at: now - 60_000, phase: 'stopped' }, null, now).visible).toBe(false);
  // New work after a stop that took: the old stop no longer shows.
  expect(runRowState(true, { at: now - 60_000, phase: 'stopped' }, new Date(now - 10_000).toISOString(), now).stop).toBeUndefined();
  expect(runRowState(false, { at: now - 60_000, phase: 'failed' }, null, now).visible).toBe(false);
  expect(runRowState(true, { at: now - 60_000, phase: 'failed' }, null, now).stop?.phase).toBe('failed');
});
