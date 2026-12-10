// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ workspaceApi: { getChannelParticipants: mocks.get, isConfigured: () => true, currentWorkspaceId: () => 'w' } }));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ idToken: 'token' }) }));
import { loadChannelParticipants, resetChannelParticipants } from '@/lib/channel-participants-store';
import { useThreadMentionParticipants } from './use-thread-mention-emails';

function Harness({ channel, open = true }: { channel: string; open?: boolean }) {
  return createElement('div', null, JSON.stringify(useThreadMentionParticipants(channel, open)));
}
const roster = (...agents: string[]) => ({ humans: [], agents: agents.map(agent_name => ({ agent_name, request_access: 'yes' })) });
let host: HTMLDivElement; let root: Root;
const shown = () => JSON.parse(host.textContent!).agents;
const render = (channel: string, open?: boolean) => act(async () => root.render(createElement(Harness, { channel, open })));

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.get.mockReset();
  resetChannelParticipants();
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); });

it('offers only current participants with request access, and clears stale suggestions when switching', async () => {
  mocks.get.mockResolvedValueOnce({ humans: [{ email: 'SAM@example.com' }], agents: [
    { agent_name: 'shared', request_access: 'yes' }, { agent_name: 'approval', request_access: 'approval' },
    { agent_name: 'private', request_access: 'no' }, { agent_name: 'unknown' },
  ] });
  await render('one');
  expect(JSON.parse(host.textContent!)).toMatchObject({ emails: ['sam@example.com'], agents: ['shared', 'approval'] });
  let resolve!: (data: unknown) => void;
  mocks.get.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await render('two');
  expect(JSON.parse(host.textContent!)).toEqual({ emails: [], agents: [] });
  await act(async () => resolve({ humans: [], agents: [{ agent_name: 'second', request_access: 'yes' }] }));
  expect(shown()).toEqual(['second']);
  await render('dm:human:me@example.com,openagents:direct-agent');
  expect(shown()).toEqual(['direct-agent']);
});

it('lists the agents at once when the thread header has already read the roster', async () => {
  mocks.get.mockResolvedValueOnce(roster('claude', 'codex'));
  await loadChannelParticipants('thread', { viewer: 'token' });
  mocks.get.mockClear();
  await act(async () => root.render(createElement(Harness, { channel: 'thread' })));
  expect(shown()).toEqual(['claude', 'codex']);
  expect(mocks.get).not.toHaveBeenCalled();
});

it('does not restart the wait when @ is typed while the roster is still loading', async () => {
  let resolve!: (data: unknown) => void;
  mocks.get.mockImplementation(() => new Promise(done => { resolve = done; }));
  await render('thread', false);
  await render('thread', true);
  await render('thread', false);
  expect(mocks.get).toHaveBeenCalledTimes(1);
  await act(async () => resolve(roster('claude')));
  expect(shown()).toEqual(['claude']);
});

it('shows a thread visited earlier at once when switching back, then refreshes it', async () => {
  mocks.get.mockResolvedValueOnce(roster('a-agent'));
  await render('a');
  mocks.get.mockResolvedValueOnce(roster('b-agent'));
  await render('b');
  let resolve!: (data: unknown) => void;
  mocks.get.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 60_000);
  try {
    await render('a');
    expect(shown()).toEqual(['a-agent']);
    await act(async () => resolve(roster('a-agent', 'a-new')));
    expect(shown()).toEqual(['a-agent', 'a-new']);
  } finally {
    vi.useRealTimers();
  }
});
