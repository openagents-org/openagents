import { describe, expect, it } from 'vitest';
import { STALE_WORK_GRACE_MS, workLooksStale } from './stale-work';

const NOW = 1_800_000_000_000;
const old = NOW - STALE_WORK_GRACE_MS - 1000;
const recent = NOW - 30_000;
const agent = (over: Record<string, unknown> = {}) =>
  ({ status: 'online', presenceState: 'idle', busyChannels: [] as string[], ...over }) as Parameters<typeof workLooksStale>[0];

describe('workLooksStale', () => {
  it('drops an old update when the agent reports no run in the thread', () => {
    expect(workLooksStale(agent(), 'channel-a', old, NOW)).toBe(true);
    // Busy elsewhere is still not busy here.
    expect(workLooksStale(agent({ presenceState: 'working', busyChannels: ['channel-b'] }), 'channel-a', old, NOW)).toBe(true);
  });

  it('keeps an update while the agent reports a run in the thread, however old', () => {
    expect(workLooksStale(agent({ presenceState: 'working', busyChannels: ['channel-a'] }), 'channel-a', NOW - 3_600_000, NOW)).toBe(false);
  });

  it('believes a recent update even when the presence report has not caught up', () => {
    expect(workLooksStale(agent(), 'channel-a', recent, NOW)).toBe(false);
    expect(workLooksStale(agent({ status: 'offline' }), 'channel-a', recent, NOW)).toBe(false);
  });

  it('drops an old update from an agent that is offline', () => {
    expect(workLooksStale(agent({ status: 'offline', presenceState: null }), 'channel-a', old, NOW)).toBe(true);
  });

  it('always believes an agent that reports no presence, and direct messages', () => {
    expect(workLooksStale(agent({ presenceState: null }), 'channel-a', old, NOW)).toBe(false);
    expect(workLooksStale(agent(), 'dm:me,bot', old, NOW)).toBe(false);
  });

  it('says nothing without an agent or a time', () => {
    expect(workLooksStale(undefined, 'channel-a', old, NOW)).toBe(false);
    expect(workLooksStale(agent(), 'channel-a', undefined, NOW)).toBe(false);
    expect(workLooksStale(agent(), 'channel-a', NaN, NOW)).toBe(false);
  });
});
