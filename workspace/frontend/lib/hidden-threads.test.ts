// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { hiddenThreadsKey, resetHiddenThreadsForTests, setThreadHidden } from './hidden-threads';

const stored = (workspace: string, user: string) => JSON.parse(localStorage.getItem(hiddenThreadsKey(workspace, user)) || '[]');

describe('hidden threads', () => {
  beforeEach(() => { localStorage.clear(); resetHiddenThreadsForTests(); });

  it('keeps hidden ids per workspace and per account', () => {
    setThreadHidden('ws-1', 'a@example.com', 'thread-1', true);
    expect(stored('ws-1', 'a@example.com')).toEqual(['thread-1']);
    expect(stored('ws-1', 'b@example.com')).toEqual([]);
    expect(stored('ws-2', 'a@example.com')).toEqual([]);
  });

  it('survives a reload and is undone by showing the thread again', () => {
    setThreadHidden('ws-1', 'a@example.com', 'thread-1', true);
    resetHiddenThreadsForTests();
    setThreadHidden('ws-1', 'a@example.com', 'thread-2', true);
    expect(stored('ws-1', 'a@example.com')).toEqual(['thread-1', 'thread-2']);
    setThreadHidden('ws-1', 'a@example.com', 'thread-1', false);
    setThreadHidden('ws-1', 'a@example.com', 'thread-2', false);
    expect(localStorage.getItem(hiddenThreadsKey('ws-1', 'a@example.com'))).toBeNull();
  });

  it('treats a damaged stored value as nothing hidden', () => {
    localStorage.setItem(hiddenThreadsKey('ws-1', 'a@example.com'), '{oops');
    setThreadHidden('ws-1', 'a@example.com', 'thread-3', true);
    expect(stored('ws-1', 'a@example.com')).toEqual(['thread-3']);
  });
});
