// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatSend } from './use-chat-send';

const api = vi.hoisted(() => ({
  uploadFile: vi.fn(),
  getFileUrl: vi.fn((id: string) => `/files/${id}`),
  sendDirectMessage: vi.fn(),
  sendMessage: vi.fn(),
}));
vi.mock('@/lib/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/api')>(), workspaceApi: api,
}));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const me = 'human:mia@acme.test';
let root: Root;
let send: ReturnType<typeof useChatSend> | undefined;
const setCurrentSessionId = vi.fn();

function Harness({ sessionId, counterpart }: { sessionId: string; counterpart: string }) {
  send = useChatSend({
    currentSessionId: sessionId, currentSession: undefined,
    currentUser: { id: 'mia@acme.test', name: 'Mia' }, agents: [], displayMessages: [],
    dm: { isDM: true, counterpart, myAddr: me }, replyTarget: undefined,
    setReplyTargets: vi.fn(), setOptimisticMessages: vi.fn(), setPendingQueue: vi.fn(), setScrollKey: vi.fn(),
    setCurrentSessionId, markSessionUnarchived: vi.fn(), forceRefresh: vi.fn(),
    prevSessionIdRef: { current: null }, setCurrentDraft: vi.fn(),
  });
  return null;
}

async function sendInDm(sessionId: string, counterpart: string, content: string) {
  const host = document.createElement('div');
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(Harness, { sessionId, counterpart })); });
  const file = new File(['png'], 'shot.png', { type: 'image/png' });
  await act(async () => { await send!(content, [], [{ file }]); });
  return file;
}

describe('sending files in a direct message', () => {
  beforeEach(() => {
    api.uploadFile.mockResolvedValue({ id: 'f1', filename: 'people/mia@acme.test/shot.png', contentType: 'image/png' });
    api.sendDirectMessage.mockResolvedValue({ id: 'e1', type: 'workspace.message.posted', source: me, target: 'openagents:writer', payload: {}, metadata: {}, timestamp: 1 });
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.clearAllMocks();
  });

  it('uploads them into the DM and sends them with the message', async () => {
    const file = await sendInDm(`dm:${me},openagents:writer`, 'openagents:writer', 'look');

    expect(api.uploadFile).toHaveBeenCalledWith(file, `dm:${me},openagents:writer`);
    expect(api.sendDirectMessage).toHaveBeenCalledTimes(1);
    const args = api.sendDirectMessage.mock.calls[0];
    expect(args[0]).toBe('openagents:writer');
    expect(args[1]).toBe('look');
    expect(args[7]).toEqual([{ fileId: 'f1', filename: 'people/mia@acme.test/shot.png', contentType: 'image/png', url: '/files/f1' }]);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it('files a legacy conversation\'s upload under the signed-in person, not `human:user`', async () => {
    await sendInDm('dm:human:user,openagents:writer', 'openagents:writer', '');

    expect(api.uploadFile.mock.calls[0][1]).toBe(`dm:${me},openagents:writer`);
    // A files-only message carries the file names as its text, like a thread message.
    expect(api.sendDirectMessage.mock.calls[0][1]).toBe('people/mia@acme.test/shot.png');
  });
});
