import { expect, it } from 'vitest';
import { channelSessions, mergeConversationRows, rowsInProject, searchMenuThreads, sortChannels } from './conversation-list';
import type { WorkspaceSession, DMConversation } from './types';
const thread = { sessionId: 'thread', title: 'Bravo', lastEventAt: 20 } as WorkspaceSession;
const dm = { agents: ['human:me', 'human:sam'], lastMessage: { timestamp: 30 } } as DMConversation;
it('interleaves threads and DMs by activity for All', () => {
  expect(mergeConversationRows([thread], [dm], 'recent', () => 'Sam').map(r => r.kind)).toEqual(['dm', 'thread']);
  expect(mergeConversationRows([thread], [dm], 'oldest', () => 'Sam').map(r => r.kind)).toEqual(['thread', 'dm']);
});
it('sorts by displayed names and avoids duplicate synthetic DM threads', () => {
  const synthetic = { ...thread, sessionId: 'dm:human:me,human:sam' };
  const result = mergeConversationRows([thread, synthetic], [dm], 'title', () => 'Alice');
  expect(result.map(r => r.title)).toEqual(['Alice', 'Bravo']);
});

it.each(['recent', 'oldest', 'title'] as const)('keeps pinned threads first with %s sorting and restores ordering when unpinned', (order) => {
  const pinned = { ...thread, sessionId: 'pinned', title: 'Zulu', lastEventAt: 10, pinned: true };
  const rows = mergeConversationRows([thread, pinned], [dm], order, () => 'Alice');
  expect(rows[0].id).toBe('pinned');
  const unpinned = mergeConversationRows([thread, { ...pinned, pinned: false }], [dm], order, () => 'Alice');
  if (order !== 'oldest') expect(unpinned[0].kind).toBe('dm');
});

it('filters Channels while retaining labels in All and preserving pin order', () => {
  const channel = { ...thread, sessionId: 'channel', status: 'active', isChannel: true } as WorkspaceSession;
  const pinned = { ...channel, sessionId: 'pinned-channel', pinned: true };
  const archived = { ...channel, sessionId: 'archived-channel', status: 'archived' };
  const synthetic = { ...channel, sessionId: 'dm:me,sam' };
  const regular = { ...thread, status: 'active' } as WorkspaceSession;
  expect(channelSessions([pinned, regular, archived, synthetic, channel])).toEqual([pinned, channel]);
  expect(mergeConversationRows([regular, channel], [dm], 'recent', () => 'Sam').map(row => row.id)).toContain('channel');
  expect(channelSessions([{ ...channel, isChannel: false }])).toEqual([]);
});

it('keeps automatic issue work out of conversation tabs even when pinned, renamed, or labeled as a channel', () => {
  const execution = { ...thread, sessionId: 'issue-work-b474eebfd36f', title: 'Renamed execution', status: 'active', pinned: true, starred: true, isChannel: true } as WorkspaceSession;
  // Ordinary conversations can have an issue-like title or be linked to an issue.
  const linked = { ...thread, sessionId: 'support-queue', title: 'Issue work: customer support', status: 'active', isChannel: true } as WorkspaceSession;
  const sessions = [execution, linked];
  expect(mergeConversationRows(sessions, [], 'recent', () => '').map(row => row.id)).toEqual(['support-queue']);
  expect(channelSessions(sessions)).toEqual([linked]);
  // Filtering navigation must not remove the session needed by issue links.
  expect(sessions).toContain(execution);
});


it('keeps pinned DMs above other conversations and excludes routine queues', () => {
  const pinned = { ...dm, pinned: true, lastMessage: { ...dm.lastMessage, timestamp: 1 } };
  const routine = { ...thread, sessionId: 'routines:posthog-analyst', starred: true };
  expect(mergeConversationRows([routine,thread],[pinned],'recent',()=> 'Sam').map(r=>r.kind)).toEqual(['dm','thread']);
});

it('files direct messages like threads: Unorganized unless moved to a project', () => {
  const older = { sessionId: 'older', title: 'Alpha', lastEventAt: 10 } as WorkspaceSession;
  const rows = mergeConversationRows([thread, older], [dm], 'recent', () => 'Sam');
  // A DM nobody filed sits in Unorganized, in order with the threads there.
  expect(rowsInProject(rows, { thread: 'p1' }, 'unorganized').map(r => r.id)).toEqual(['dm:human:me,human:sam', 'older']);
  expect(rowsInProject(rows, { thread: 'p1' }, 'p1').map(r => r.id)).toEqual(['thread']);
  // Moved to a project, it leaves Unorganized.
  const filed = { thread: 'p1', 'dm:human:me,human:sam': 'p1' };
  expect(rowsInProject(rows, filed, 'p1').map(r => r.id)).toEqual(['dm:human:me,human:sam', 'thread']);
  expect(rowsInProject(rows, filed, 'unorganized').map(r => r.id)).toEqual(['older']);
});

it('lists search-menu threads by latest activity, archived last, without deleted or non-thread channels', () => {
  const at = (sessionId: string, lastEventAt: number, extra: Partial<WorkspaceSession> = {}) =>
    ({ sessionId, title: sessionId, status: 'active', lastEventAt, ...extra }) as WorkspaceSession;
  const sessions = [
    at('old', 10), at('newest', 90), at('pinned-but-quiet', 5, { pinned: true }),
    at('archived-recent', 95, { status: 'archived' }), at('deleted', 99, { status: 'deleted' }),
    at('dm:human:me,human:sam', 98), at('task:1', 97), at('issue-work-1', 96), at('routines:bot', 94),
    { sessionId: 'never-used', title: 'never-used', status: 'active', createdAt: new Date(50).toISOString() } as WorkspaceSession,
  ];
  const before = sessions.map((s) => s.sessionId);
  expect(searchMenuThreads(sessions).map((s) => s.sessionId))
    .toEqual(['newest', 'never-used', 'old', 'pinned-but-quiet', 'archived-recent']);
  expect(sessions.map((s) => s.sessionId)).toEqual(before);
});

it('lists channels by name, whatever their last activity', () => {
  const channels = [
    { sessionId: 'c3', title: 'random', lastEventAt: 300 },
    { sessionId: 'c1', title: 'general', lastEventAt: 100 },
    { sessionId: 'c2', title: 'Engineering', lastEventAt: 200 },
    { sessionId: 'c0', title: 'general', lastEventAt: 50 },
  ];
  expect(sortChannels(channels).map(c => c.sessionId)).toEqual(['c2', 'c0', 'c1', 'c3']);
  expect(channels[0].sessionId).toBe('c3');
});
