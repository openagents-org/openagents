import { describe, expect, it } from 'vitest';
import { belongsToDM, messagesForSession } from './chat-message-cache';
import type { WorkspaceMessage } from '@/lib/types';

const DM = 'dm:human:me@example.com,openagents:hermes';
const PAIR: [string, string] = ['human:me@example.com', 'openagents:hermes'];
const msg = (sessionId: string, senderAddress: string | null, content = 'x'): WorkspaceMessage => ({
  messageId: `${senderAddress}-${sessionId}-${content}`, sessionId, senderType: 'agent', senderName: 'a', senderAddress,
  content, mentions: [], targetAgents: null, messageType: 'chat', metadata: {}, createdAt: null,
});

describe('belongsToDM', () => {
  it('takes messages between the two, either way, with or without the openagents: prefix', () => {
    expect(belongsToDM(msg('human:me@example.com', 'openagents:hermes'), DM, PAIR)).toBe(true);
    expect(belongsToDM(msg('hermes', 'human:me@example.com'), DM, PAIR)).toBe(true);
    expect(belongsToDM(msg(DM, null), DM, PAIR)).toBe(true);
  });

  // Agent test 2026-12-09: OpenCode's DM reply showed up in the open Hermes DM.
  it('leaves out another agent\'s DM to the same person', () => {
    expect(belongsToDM(msg('human:me@example.com', 'openagents:opencode'), DM, PAIR)).toBe(false);
    expect(belongsToDM(msg('openagents:opencode', 'human:me@example.com'), DM, PAIR)).toBe(false);
  });

  it('takes your own messages in an older DM that names you differently', () => {
    const legacy = 'dm:human:5f1c0b9e-uuid,openagents:hermes';
    const pair: [string, string] = ['human:5f1c0b9e-uuid', 'openagents:hermes'];
    expect(belongsToDM(msg('openagents:hermes', 'human:me@example.com'), legacy, pair)).toBe(true);
    expect(belongsToDM(msg('human:5f1c0b9e-uuid', 'openagents:hermes'), legacy, pair)).toBe(true);
    expect(belongsToDM(msg('human:5f1c0b9e-uuid', 'openagents:opencode'), legacy, pair)).toBe(false);
  });

  it('keeps a third person\'s DM out of a DM between two people', () => {
    const people = 'dm:human:me@example.com,human:bob@example.com';
    const pair: [string, string] = ['human:me@example.com', 'human:bob@example.com'];
    expect(belongsToDM(msg('human:me@example.com', 'human:bob@example.com'), people, pair)).toBe(true);
    expect(belongsToDM(msg('human:me@example.com', 'human:carol@example.com'), people, pair)).toBe(false);
  });

  it('takes messages in a DM with yourself', () => {
    const self = 'dm:human:me@example.com,human:me@example.com';
    const pair: [string, string] = ['human:me@example.com', 'human:me@example.com'];
    expect(belongsToDM(msg('human:me@example.com', 'human:me@example.com'), self, pair)).toBe(true);
  });

  it('keeps the target-only rule for a message without a sender address', () => {
    expect(belongsToDM(msg('human:me@example.com', null), DM, PAIR)).toBe(true);
  });
});

describe('messagesForSession', () => {
  it('scopes a DM\'s messages and drops other DMs\' ones, so the cache cannot keep them', () => {
    const scoped = messagesForSession(DM, [
      msg('human:me@example.com', 'openagents:hermes', 'hermes reply'),
      msg('human:me@example.com', 'openagents:opencode', 'opencode reply'),
    ]);
    expect(scoped.map((m) => m.content)).toEqual(['hermes reply']);
    expect(scoped[0].sessionId).toBe(DM);
  });
});
