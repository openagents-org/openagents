// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getPersonalSetting: vi.fn(), putPersonalSetting: vi.fn() }));
vi.mock('@/lib/api', () => {
  class ApiError extends Error {
    status: number;
    constructor(status: number) { super(String(status)); this.status = status; }
  }
  return { ApiError, workspaceApi: api };
});

import { ApiError } from '@/lib/api';
import { mutedThreadsKey, pullMutedThreads, resetMutedThreadsForTests, setThreadMuted } from './muted-threads';

const key = mutedThreadsKey('ws', 'me');
const stored = () => JSON.parse(localStorage.getItem(key) || '[]') as string[];

describe('muted threads', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMutedThreadsForTests();
    api.getPersonalSetting.mockReset();
    api.putPersonalSetting.mockReset().mockResolvedValue(undefined);
  });

  it('saves the whole list when a thread is muted and again when it is unmuted', async () => {
    await setThreadMuted('ws', 'me', 'a', true);
    await setThreadMuted('ws', 'me', 'b', true);
    expect(api.putPersonalSetting).toHaveBeenLastCalledWith('muted_threads', { threads: ['a', 'b'] });
    await setThreadMuted('ws', 'me', 'a', false);
    expect(api.putPersonalSetting).toHaveBeenLastCalledWith('muted_threads', { threads: ['b'] });
    expect(stored()).toEqual(['b']);
  });

  it('does nothing when the thread is already in the asked state', async () => {
    await setThreadMuted('ws', 'me', 'a', false);
    expect(api.putPersonalSetting).not.toHaveBeenCalled();
  });

  it('undoes the change and rejects when the server fails to save it', async () => {
    api.putPersonalSetting.mockRejectedValue(new (ApiError as unknown as new (status: number) => Error)(500));
    await expect(setThreadMuted('ws', 'me', 'a', true)).rejects.toBeTruthy();
    expect(stored()).toEqual([]);
  });

  it('keeps the mute in this browser for a visit with no account', async () => {
    api.putPersonalSetting.mockRejectedValue(new (ApiError as unknown as new (status: number) => Error)(403));
    await setThreadMuted('ws', 'me', 'a', true);
    expect(stored()).toEqual(['a']);
  });

  it('takes the list another device saved', async () => {
    await setThreadMuted('ws', 'me', 'a', true);
    api.getPersonalSetting.mockResolvedValue({ value: { threads: ['b', 7] }, persisted: true });
    await pullMutedThreads('ws', 'me');
    expect(stored()).toEqual(['b']);
  });

  it('keeps the local list when the server has none or cannot be reached', async () => {
    await setThreadMuted('ws', 'me', 'a', true);
    api.getPersonalSetting.mockResolvedValue({ value: null, persisted: false });
    await pullMutedThreads('ws', 'me');
    api.getPersonalSetting.mockRejectedValue(new Error('offline'));
    await pullMutedThreads('ws', 'me');
    expect(stored()).toEqual(['a']);
  });

  it('does not let an answer fetched before a save undo that save', async () => {
    let answer: (value: unknown) => void = () => {};
    api.getPersonalSetting.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const pulling = pullMutedThreads('ws', 'me');
    await setThreadMuted('ws', 'me', 'a', true);
    answer({ value: { threads: [] }, persisted: true });
    await pulling;
    expect(stored()).toEqual(['a']);
  });
});
