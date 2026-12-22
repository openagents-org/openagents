import { describe, expect, it } from 'vitest';
import { monitorOrder } from './conversation-list';

const thread = (sessionId: string, lastEventAt: number) => ({ sessionId, lastEventAt, createdAt: '' });

describe('monitorOrder', () => {
  it('puts threads waiting for the person first, then working ones, then the rest', () => {
    const sessions = [thread('idle-new', 900), thread('working', 800), thread('waiting-old', 100), thread('waiting-new', 500), thread('idle-old', 50)];
    const order = monitorOrder(sessions, new Set(['waiting-old', 'waiting-new']), new Set(['working']));
    expect(order.map((s) => s.sessionId)).toEqual(['waiting-new', 'waiting-old', 'working', 'idle-new', 'idle-old']);
  });

  it('counts a thread that was answered and is being worked on again as working', () => {
    const order = monitorOrder([thread('a', 1), thread('b', 2)], new Set(['a', 'b']), new Set(['b']));
    expect(order.map((s) => s.sessionId)).toEqual(['a', 'b']);
  });

  it('is plain most-recent-first when nothing is waiting or working', () => {
    const order = monitorOrder([thread('a', 1), thread('b', 3), thread('c', 2)], new Set(), new Set());
    expect(order.map((s) => s.sessionId)).toEqual(['b', 'c', 'a']);
  });
});
