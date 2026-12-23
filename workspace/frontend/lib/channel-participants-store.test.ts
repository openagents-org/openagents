// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { resetChannelParticipants, useChannelParticipants } from './channel-participants-store';
import { THREAD_PARTICIPANTS_CHANGED } from './thread-participants';
import { workspaceApi } from './api';
import type { ChannelParticipants } from './types';

vi.mock('./api', () => ({ workspaceApi: {
  getChannelParticipants: vi.fn(),
  currentWorkspaceId: () => 'ws',
  isConfigured: () => true,
} }));
vi.mock('./openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ idToken: 'token' }) }));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const roster = (agents: string[]) => ({ agents: agents.map((agent_name) => ({ agent_name })), humans: [] }) as unknown as ChannelParticipants;

function Names() {
  const data = useChannelParticipants('thread');
  return React.createElement('p', null, data ? data.agents.map((a) => a.agent_name).join(',') : 'none');
}

afterEach(() => { resetChannelParticipants(); vi.clearAllMocks(); document.body.innerHTML = ''; });

it('does not let a read sent before a removal put the removed agent back', async () => {
  let answerStale!: (value: ChannelParticipants) => void;
  vi.mocked(workspaceApi.getChannelParticipants)
    .mockImplementationOnce(() => new Promise((resolve) => { answerStale = resolve; }))
    .mockResolvedValueOnce(roster(['kept']));
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  // Mounting reads the roster; that read is still out when the agent is removed.
  await act(async () => root.render(React.createElement(Names)));
  await act(async () => { window.dispatchEvent(new CustomEvent(THREAD_PARTICIPANTS_CHANGED, { detail: 'thread' })); });
  expect(host.textContent).toBe('kept');
  // The first read answers last, with the roster from before the removal.
  await act(async () => answerStale(roster(['kept', 'removed'])));
  expect(host.textContent).toBe('kept');
  await act(async () => root.unmount());
});
