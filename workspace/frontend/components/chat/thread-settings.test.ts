// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workspaceApi } from '@/lib/api';
import type { WorkspaceSession } from '@/lib/types';
import { ThreadSettings } from './thread-settings';

const state = vi.hoisted(() => ({
  access: { can_manage: true, is_participant: true, can_add_people: true, can_add_agents: true },
  workspace: { refreshAgents: vi.fn(), currentUser: { id: 'alice@example.com' } },
  t: (key: string) => key,
}));
vi.mock('@/hooks/use-thread-access', () => ({ useThreadAccess: () => state.access }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@/lib/i18n', () => ({ useT: () => state.t }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => state.workspace }));
vi.mock('@/lib/api', () => ({ workspaceApi: {
  getChannelParticipants: vi.fn(), updateChannelAccess: vi.fn(), setThreadAgentSharing: vi.fn(),
  removeHumanFromChannel: vi.fn(), removeChannelParticipant: vi.fn(),
} }));
vi.mock('./human-avatar', () => ({ HumanAvatar: () => null }));
vi.mock('@/components/agents/agent-avatar', () => ({ AgentAvatar: () => null }));
vi.mock('./thread-privacy-control', () => ({ ThreadPrivacyControl: () => null }));
vi.mock('./add-thread-participants', () => ({ AddThreadParticipants: () => null }));

const session = { sessionId: 'thread-1', title: 'Thread', icon: '🚀', ownerEmail: 'alice@example.com' } as unknown as WorkspaceSession;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  // The reload of the whole workspace never finishes: nothing may wait for it.
  state.workspace.refreshAgents.mockReturnValue(new Promise(() => {}));
  vi.mocked(workspaceApi.getChannelParticipants).mockResolvedValue({
    owner_email: 'alice@example.com', agent_sharing_mode: 'no', participants_can_invite: false, members_can_add_agents: true,
    humans: [{ email: 'alice@example.com' }, { email: 'bob@example.com', display_name: 'Bob' }], agents: [{ agent_name: 'helper' }],
  } as Awaited<ReturnType<typeof workspaceApi.getChannelParticipants>>);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(React.createElement(ThreadSettings, { session })));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="threadSettings.title"]')!.click());
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; vi.unstubAllGlobals(); });

const icon = (value: string) => [...document.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === value)!;

it('shows a saved icon at once and stays usable while the workspace reloads', async () => {
  expect(icon('🚀').getAttribute('data-state')).toBe('on');
  await act(async () => icon('💡').click());
  expect(workspaceApi.updateChannelAccess).toHaveBeenCalledWith('thread-1', { icon: '💡' });
  expect(state.workspace.refreshAgents).toHaveBeenCalledTimes(1);
  expect(icon('💡').getAttribute('data-state')).toBe('on');
  expect(document.querySelector<HTMLInputElement>('#thread-icon')!.value).toBe('💡');
  expect(icon('🚀').disabled).toBe(false);
});

it('does not carry a just-saved icon over to the next thread', async () => {
  await act(async () => icon('💡').click());
  await act(async () => root.render(React.createElement(ThreadSettings, { session: { ...session, sessionId: 'thread-2' } })));
  expect(icon('💡').getAttribute('data-state')).toBe('off');
  expect(icon('🚀').getAttribute('data-state')).toBe('on');
});

it('keeps the old icon when saving fails', async () => {
  vi.mocked(workspaceApi.updateChannelAccess).mockRejectedValueOnce(new Error('Forbidden'));
  await act(async () => icon('💡').click());
  expect(icon('🚀').getAttribute('data-state')).toBe('on');
  expect(state.workspace.refreshAgents).not.toHaveBeenCalled();
});

it('frees the switches and lists as soon as a change is saved', async () => {
  const invite = document.querySelector<HTMLButtonElement>('#thread-participants-can-invite')!;
  await act(async () => invite.click());
  expect(workspaceApi.updateChannelAccess).toHaveBeenCalledWith('thread-1', { participantsCanInvite: true });
  expect(invite.disabled).toBe(false);
  vi.mocked(workspaceApi.getChannelParticipants).mockReturnValue(new Promise(() => {}));
  const remove = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="threadSettings.remove"]')];
  expect(remove).toHaveLength(2); // Bob and the agent; the owner cannot be removed.
  await act(async () => remove[0].click());
  expect(workspaceApi.removeHumanFromChannel).toHaveBeenCalledWith('thread-1', 'bob@example.com');
  expect(document.body.textContent).not.toContain('Bob');
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="threadSettings.remove"]')!.disabled).toBe(false);
});
