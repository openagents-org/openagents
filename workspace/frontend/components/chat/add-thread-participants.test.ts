// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AddThreadParticipants } from './add-thread-participants';
import { workspaceApi } from '@/lib/api';

const state = vi.hoisted(() => ({ access: { can_add_people: true, can_add_agents: true }, t: (key: string) => key, refreshAgents: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/hooks/use-thread-access', () => ({ useThreadAccess: () => state.access }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@/lib/i18n', () => ({ useT: () => state.t }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({ refreshAgents: state.refreshAgents }) }));
vi.mock('@/lib/api', () => ({ workspaceApi: {
  getChannelParticipants: vi.fn(), getTeam: vi.fn(), discover: vi.fn(),
  inviteHumanToChannel: vi.fn(), addChannelParticipant: vi.fn(),
} }));
vi.stubGlobal('React', React);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  state.access = { can_add_people: true, can_add_agents: true };
  vi.mocked(workspaceApi.getChannelParticipants).mockResolvedValue({ humans: [{ email: 'joined@example.com' }], agents: [{ agent_name: 'existing-bot' }] } as Awaited<ReturnType<typeof workspaceApi.getChannelParticipants>>);
  vi.mocked(workspaceApi.getTeam).mockResolvedValue([
    { email: 'joined@example.com', displayName: 'Already Joined' },
    { email: 'sam@example.com', displayName: 'Sam' },
  ] as Awaited<ReturnType<typeof workspaceApi.getTeam>>);
  vi.mocked(workspaceApi.discover).mockResolvedValue({ agents: [
    { address: 'openagents:existing-bot', status: 'online' },
    { address: 'openagents:helper', status: 'online' },
    { address: 'openagents:yumi', status: 'online', builtin: true },
    { address: 'openagents:offline-bot', status: 'offline' },
    { address: 'openagents:unknown-bot' },
  ] } as Awaited<ReturnType<typeof workspaceApi.discover>>);
  vi.mocked(workspaceApi.inviteHumanToChannel).mockResolvedValue({ added: true, email: 'sam@example.com' });
  vi.mocked(workspaceApi.addChannelParticipant).mockResolvedValue();
});
afterEach(async () => { if (root) await act(async () => root.unmount()); document.body.innerHTML = ''; });
function button(text: string) {
  const node = [...document.querySelectorAll('button')].find((item) => (item.closest('label') ?? item).textContent?.includes(text));
  if (!node) throw new Error(`Missing ${text}`);
  return node;
}
const boxes = () => [...document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
const enabledBoxes = () => boxes().filter((box) => !box.disabled);
const row = (text: string) => [...document.querySelectorAll('label')].find((label) => label.textContent?.includes(text));
async function open() {
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(React.createElement(AddThreadParticipants, { channelName: 'thread-1' })));
  await act(async () => (document.querySelector('button[aria-label="threadAccess.addParticipants"]') as HTMLButtonElement).click());
}
it('shows the roster immediately, lists existing members greyed out, and adds selected people and agents', async () => {
  await open();
  expect(document.querySelector('input[aria-label="newThread.search"]')).not.toBeNull();
  expect(enabledBoxes()).toHaveLength(2);
  expect(row('Already Joined')?.textContent).toContain('threadAccess.alreadyInThread');
  expect(row('existing-bot')?.textContent).toContain('threadAccess.alreadyInThread');
  expect(row('Already Joined')?.querySelector('button')?.disabled).toBe(true);
  expect(row('existing-bot')?.querySelector('button')?.disabled).toBe(true);
  expect(document.body.textContent).not.toContain('offline-bot');
  expect(document.body.textContent).not.toContain('yumi');
  expect(document.body.textContent).not.toContain('unknown-bot');
  expect(button('newThread.agents').textContent).toBe('newThread.agents 2');
  await act(async () => button('Sam').click());
  await act(async () => button('helper').click());
  await act(async () => button('newThread.selected').click());
  expect(document.querySelectorAll('[role="checkbox"][aria-checked="true"]')).toHaveLength(2);
  await act(async () => button('threadAccess.addParticipantsButton').click());
  expect(workspaceApi.inviteHumanToChannel).toHaveBeenCalledWith('thread-1', 'sam@example.com');
  expect(workspaceApi.addChannelParticipant).toHaveBeenCalledWith('thread-1', 'helper');
});
it('closes as soon as people are added, without waiting for the workspace to reload', async () => {
  state.refreshAgents.mockReturnValueOnce(new Promise(() => {}));
  await open();
  await act(async () => button('Sam').click());
  await act(async () => button('threadAccess.addParticipantsButton').click());
  expect(state.refreshAgents).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it('stays open with the people who could not be added, ready to retry', async () => {
  vi.mocked(workspaceApi.inviteHumanToChannel).mockRejectedValueOnce(new Error('Forbidden'));
  await open();
  await act(async () => button('Sam').click());
  await act(async () => button('helper').click());
  await act(async () => button('threadAccess.addParticipantsButton').click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(button('newThread.selected').textContent).toBe('newThread.selected 1');
  expect(button('threadAccess.addParticipantsButton').disabled).toBe(false);
});
it('only offers agents when the member cannot add people', async () => {
  state.access.can_add_people = false;
  await open();
  expect(enabledBoxes()).toHaveLength(1);
  expect(document.body.textContent).not.toContain('Sam');
  await act(async () => button('helper').click());
  await act(async () => button('threadAccess.addParticipantsButton').click());
  expect(workspaceApi.inviteHumanToChannel).not.toHaveBeenCalled();
});
it('does not offer stale selections when the roster fails to load', async () => {
  vi.mocked(workspaceApi.getTeam).mockRejectedValueOnce(new Error('offline'));
  await open();
  expect(document.body.textContent).toContain('collab.participantsLoadFailed');
  expect(button('threadAccess.addParticipantsButton').disabled).toBe(true);
  await act(async () => button('common.retry').click());
  expect(enabledBoxes()).toHaveLength(2);
});

it.each(['human', 'agent'] as const)('limits the controlled %s picker to its participant type', async (kind) => {
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const onOpenChange = vi.fn();
  await act(async () => root.render(React.createElement(AddThreadParticipants, { channelName: 'thread-1', kind, open: true, hideTrigger: true, onOpenChange })));
  expect(enabledBoxes()).toHaveLength(1);
  expect(document.body.textContent).toContain(kind === 'human' ? 'Sam' : 'helper');
  expect(document.body.textContent).not.toContain(kind === 'human' ? 'helper' : 'Sam');
  await act(async () => button(kind === 'human' ? 'Sam' : 'helper').click());
  await act(async () => button('threadAccess.addParticipantsButton').click());
  expect(onOpenChange).toHaveBeenCalledWith(false);
  if (kind === 'human') {
    expect(workspaceApi.inviteHumanToChannel).toHaveBeenCalledWith('thread-1', 'sam@example.com');
    expect(workspaceApi.addChannelParticipant).not.toHaveBeenCalled();
  } else {
    expect(workspaceApi.addChannelParticipant).toHaveBeenCalledWith('thread-1', 'helper');
    expect(workspaceApi.inviteHumanToChannel).not.toHaveBeenCalled();
  }
});

it('explains a thread everyone has joined instead of showing an empty search result', async () => {
  // The reported case: one person, and every online agent already in the thread.
  vi.mocked(workspaceApi.getTeam).mockResolvedValue([{ email: 'alberto@example.com', displayName: 'Alberto' }] as Awaited<ReturnType<typeof workspaceApi.getTeam>>);
  vi.mocked(workspaceApi.discover).mockResolvedValue({ agents: [
    { address: 'openagents:yumi', status: 'online', builtin: true },
    { address: 'openagents:gemini', status: 'online' },
    { address: 'openagents:antigravity', status: 'online' },
  ] } as Awaited<ReturnType<typeof workspaceApi.discover>>);
  vi.mocked(workspaceApi.getChannelParticipants).mockResolvedValue({ humans: [{ email: 'alberto@example.com' }], agents: [{ agent_name: 'gemini' }, { agent_name: 'antigravity' }] } as Awaited<ReturnType<typeof workspaceApi.getChannelParticipants>>);
  await open();
  expect(document.body.textContent).not.toContain('newThread.noResults');
  expect(button('newThread.agents').textContent).toBe('newThread.agents 2');
  for (const name of ['gemini', 'antigravity', 'Alberto']) expect(row(name)?.textContent).toContain('threadAccess.alreadyInThread');
  expect(enabledBoxes()).toHaveLength(0);
  await act(async () => row('gemini')!.click());
  expect(button('newThread.selected').textContent).toBe('newThread.selected 0');
  expect(button('threadAccess.addParticipantsButton').disabled).toBe(true);
});

it('says there is nobody to add when the roster is empty, and no match only after a search', async () => {
  vi.mocked(workspaceApi.getTeam).mockResolvedValue([]);
  vi.mocked(workspaceApi.discover).mockResolvedValue({ agents: [] } as unknown as Awaited<ReturnType<typeof workspaceApi.discover>>);
  vi.mocked(workspaceApi.getChannelParticipants).mockResolvedValue({ humans: [], agents: [] } as unknown as Awaited<ReturnType<typeof workspaceApi.getChannelParticipants>>);
  await open();
  expect(document.body.textContent).toContain('newThread.nothingToPick');
  await act(async () => button('newThread.agents').click());
  expect(document.body.textContent).toContain('newThread.noAgentsToPick');
  const search = document.querySelector<HTMLInputElement>('input[aria-label="newThread.search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'zzz');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(document.body.textContent).toContain('newThread.noResults');
});
