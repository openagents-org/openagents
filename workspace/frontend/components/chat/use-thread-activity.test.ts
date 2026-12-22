// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkspaceMessage } from '@/lib/types';

const ws = vi.hoisted(() => ({ updateLastMessage: vi.fn(), setSessionActive: vi.fn(), updateAgentMode: vi.fn() }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ws }));

import { useThreadActivity } from './use-thread-activity';

const msg = (over: Partial<WorkspaceMessage> = {}) =>
  ({ messageId: 'm', senderName: 'bot', senderType: 'agent', content: 'Bash › ls', messageType: 'status', ...over }) as WorkspaceMessage;

let root: Root, host: HTMLDivElement;
function Probe({ sid, msgs }: { sid: string | null; msgs: WorkspaceMessage[] }) {
  useThreadActivity(sid, msgs, msgs);
  return null;
}
const render = async (sid: string | null, msgs: WorkspaceMessage[]) => {
  await act(async () => root.render(React.createElement(Probe, { sid, msgs })));
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.clearAllMocks();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('does not mark a thread idle while its messages are still loading', async () => {
  await render('A', []);
  expect(ws.setSessionActive).not.toHaveBeenCalled();
});

it('keeps a working thread active after the user leaves it', async () => {
  await render('A', [msg()]);
  expect(ws.setSessionActive).toHaveBeenLastCalledWith('A', true);
  await render('B', []);
  await render(null, []);
  expect(ws.setSessionActive).not.toHaveBeenCalledWith('A', false);
});

it('marks the open thread idle once the agent replies', async () => {
  await render('A', [msg()]);
  await render('A', [msg(), msg({ messageId: 'r', messageType: 'chat', content: 'done' })]);
  expect(ws.setSessionActive).toHaveBeenLastCalledWith('A', false);
});
