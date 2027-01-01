// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatInput } from './chat-input';
import { LONG_PASTE_CHARS } from './composer-long-text';
import { workspaceApi } from '@/lib/api';
import type { WorkspaceAgent } from '@/lib/types';

vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({
  workspace: { workspaceId: 'workspace' }, currentUser: { id: 'me@example.com' }, pendingApprovalsByAgent: {},
}) }));
vi.mock('@/hooks/use-team-roster', () => ({ useTeamRoster: () => [] }));
vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string) => key,
  useFormatters: () => ({ formatFileSize: (n: number) => `${n} B` }),
}));
vi.mock('@/lib/api', () => ({ workspaceApi: { getChannelParticipants: vi.fn(), isConfigured: () => true, currentWorkspaceId: () => 'workspace' } }));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => ({ idToken: 'id' }) }));
vi.stubGlobal('React', React);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const agents = ['codex', 'codex-pro'].map((agentName) => ({ agentName, status: 'online', role: 'worker' }) as WorkspaceAgent);
let root: Root;
const send = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(workspaceApi.getChannelParticipants).mockResolvedValue({
    channel: 'thread', visibility: 'private', director_email: null, humans: [],
    agents: agents.map((a) => ({ agent_name: a.agentName, request_access: 'yes' })),
  } as unknown as Awaited<ReturnType<typeof workspaceApi.getChannelParticipants>>);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; });

async function render() {
  await act(async () => root.render(React.createElement(ChatInput, { conversationId: 'thread', onSend: send, agents })));
}
const textarea = () => document.querySelector('textarea')!;
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), text);
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const press = (key: string) => act(async () => { textarea().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });

it.each([
  { draft: '检查 OpenAgents', sends: 1 },
  { draft: 'ask @cod', sends: 0 },
  { draft: 'ask @codex', sends: 1 },
])('leaves IME confirmation to the browser for "$draft"', async ({ draft, sends }) => {
  await render(); await type(draft);
  const confirm = new KeyboardEvent('keydown', {
    key: 'Enter', keyCode: 229, isComposing: false, bubbles: true, cancelable: true,
  });
  await act(async () => { textarea().dispatchEvent(confirm); });

  expect(confirm.defaultPrevented).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(textarea().value).toBe(draft);

  // A separate Enter immediately afterwards sends or completes a partial mention as usual.
  await press('Enter');
  expect(send).toHaveBeenCalledTimes(sends);
  expect(textarea().value).not.toBe(draft);
});

it('sends at once when a whole agent name ends the sentence', async () => {
  await render(); await type('please review this @codex');
  // The picker is open on the typed name; Enter must not ask for it again.
  expect(document.querySelector('[data-active="true"]')?.textContent).toContain('codex');
  await press('Enter');
  expect(send).toHaveBeenCalledWith('please review this @codex', ['codex'], [], []);
  expect(textarea().value).toBe('');
});

it('still inserts the row picked with the arrow keys', async () => {
  await render(); await type('please review this @codex');
  await press('ArrowDown');
  await press('Enter');
  expect(send).not.toHaveBeenCalled();
  expect(textarea().value).toBe('please review this @codex-pro ');
});

it('inserts the highlighted agent when only part of a name was typed', async () => {
  await render(); await type('ask @cod');
  await press('Enter');
  expect(send).not.toHaveBeenCalled();
  expect(textarea().value).toMatch(/^ask @codex(-pro)? $/);
});

async function paste(text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { items: [], getData: (type: string) => (type === 'text/plain' ? text : '') } });
  await act(async () => { textarea().dispatchEvent(event); });
  return event;
}

it('queues a long paste as a file instead of putting it in the composer', async () => {
  await render(); await type('see attached');
  const long = 'x'.repeat(LONG_PASTE_CHARS + 1);
  expect((await paste(long)).defaultPrevented).toBe(true);
  expect(textarea().value).toBe('see attached');
  expect(document.body.textContent).toMatch(/pasted-text-\d{8}-\d{6}\.md/);
  await press('Enter');
  expect(send).toHaveBeenCalledTimes(1);
  const [content, , files] = send.mock.calls[0];
  expect(content).toBe('see attached');
  expect(files).toHaveLength(1);
  expect(await (files[0].file as File).text()).toBe(long);
});

it('leaves an ordinary paste to the browser', async () => {
  await render();
  expect((await paste('short text')).defaultPrevented).toBe(false);
  expect(document.body.textContent).not.toMatch(/pasted-text-/);
});
