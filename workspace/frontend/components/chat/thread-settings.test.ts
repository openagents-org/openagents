// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workspaceApi } from '@/lib/api';
import type { WorkspaceSession } from '@/lib/types';
import { ThreadSettings } from './thread-settings';

const state = vi.hoisted(() => ({
  access: { can_manage: true, is_participant: true, can_add_people: true, can_add_agents: true },
  workspace: { refreshAgents: vi.fn(), setSessionIcon: vi.fn(), currentUser: { id: 'alice@example.com' } },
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

const session = { sessionId: 'thread-1', title: 'Thread', icon: 'oa:rocket:blue', ownerEmail: 'alice@example.com' } as unknown as WorkspaceSession;
let root: Root;
const show = (next: WorkspaceSession) => root.render(React.createElement(ThreadSettings, { session: next }));
beforeEach(async () => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  // The reload of the whole workspace never finishes: nothing may wait for it.
  state.workspace.refreshAgents.mockReturnValue(new Promise(() => {}));
  state.workspace.setSessionIcon.mockImplementation(async (sessionId: string, icon: string | null) => show({ ...session, sessionId, icon: icon || '' }));
  vi.mocked(workspaceApi.getChannelParticipants).mockResolvedValue({
    owner_email: 'alice@example.com', agent_sharing_mode: 'no', participants_can_invite: false, members_can_add_agents: true,
    humans: [{ email: 'alice@example.com' }, { email: 'bob@example.com', display_name: 'Bob' }], agents: [{ agent_name: 'helper' }],
  } as Awaited<ReturnType<typeof workspaceApi.getChannelParticipants>>);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => show(session));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="threadSettings.title"]')!.click());
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; vi.unstubAllGlobals(); });

// The icon picker opens from the icon beside the thread title.
const openIconPicker = () => act(async () => document.querySelector<HTMLButtonElement>('[data-testid="thread-icon-button"]')!.click());
const glyph = (name: string) => document.querySelector<HTMLButtonElement>(`[data-testid="thread-icon-${name}"]`)!;

it('shows a saved icon at once and stays usable while the workspace reloads', async () => {
  await openIconPicker();
  expect(glyph('rocket').getAttribute('aria-checked')).toBe('true');
  await act(async () => glyph('idea').click());
  expect(state.workspace.setSessionIcon).toHaveBeenCalledWith('thread-1', 'oa:idea:blue');
  expect(state.workspace.refreshAgents).toHaveBeenCalledTimes(1);
  expect(glyph('idea').getAttribute('aria-checked')).toBe('true');
  expect(glyph('rocket').disabled).toBe(false);
});

it('does not carry a just-saved icon over to the next thread', async () => {
  await openIconPicker();
  await act(async () => glyph('idea').click());
  await act(async () => show({ ...session, sessionId: 'thread-2' }));
  expect(glyph('idea').getAttribute('aria-checked')).toBe('false');
  expect(glyph('rocket').getAttribute('aria-checked')).toBe('true');
});

it('keeps the old icon when saving fails', async () => {
  state.workspace.setSessionIcon.mockRejectedValueOnce(new Error('Forbidden'));
  await openIconPicker();
  await act(async () => glyph('idea').click());
  expect(glyph('rocket').getAttribute('aria-checked')).toBe('true');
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

/** Every read of the lists from here on waits for its answer: answers[0] is the first one. */
function holdReads() {
  type Lists = Awaited<ReturnType<typeof workspaceApi.getChannelParticipants>>;
  const answers: ((lists: object) => Promise<void>)[] = [];
  vi.mocked(workspaceApi.getChannelParticipants).mockImplementation(() => new Promise((resolve) => {
    answers.push((lists) => act(async () => resolve({ owner_email: 'alice@example.com', humans: [], agents: [], ...lists } as unknown as Lists)));
  }));
  return answers;
}

it('keeps the last switch when an earlier read answers late', async () => {
  const answers = holdReads();
  for (const id of ['thread-participants-can-invite', 'thread-members-can-add-agents']) {
    const toggle = document.querySelector<HTMLButtonElement>(`#${id}`)!;
    const before = toggle.getAttribute('aria-checked') === 'true';
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    const [first, second] = answers.splice(0);
    await second({ participants_can_invite: before, members_can_add_agents: before });
    await first({ participants_can_invite: !before, members_can_add_agents: !before });
    expect(toggle.getAttribute('aria-checked')).toBe(String(before));
  }
});

it('does not bring back the second of two people removed in a row', async () => {
  const answers = holdReads();
  const remove = () => document.querySelector<HTMLButtonElement>('button[aria-label="threadSettings.remove"]');
  await act(async () => remove()!.click());
  await act(async () => remove()!.click());
  expect(remove()).toBeNull();
  await answers[0]({ agents: [{ agent_name: 'helper' }] }); // Read before the agent was removed.
  expect(remove()).toBeNull();
  await answers[1]({ agents: [{ agent_name: 'joined-since' }] });
  expect(document.body.textContent).toContain('joined-since');
});

it('keeps the lists when a later read of them fails, and offers a retry when there are none', async () => {
  vi.mocked(workspaceApi.getChannelParticipants).mockRejectedValue(new Error('Offline'));
  await act(async () => document.querySelector<HTMLButtonElement>('#thread-participants-can-invite')!.click());
  expect(document.body.textContent).toContain('Bob');
  await act(async () => show({ ...session, sessionId: 'thread-2' }));
  expect(document.body.textContent).toContain('collab.participantsLoadFailed');
});
