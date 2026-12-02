import { describe, expect, it } from 'vitest';
import { dmCounterpart, dmPair, dmSessionId, dmStopTargetAgentName, isMyAddress, myAddress } from './dm';

describe('myAddress', () => {
  it('uses the email for signed-in people', () => {
    expect(myAddress({ id: 'Sam@Demo.io', isAuthenticated: true })).toBe('human:sam@demo.io');
  });
  it('falls back to the legacy address for anonymous users', () => {
    expect(myAddress({ id: 'u-123', isAuthenticated: false })).toBe('human:user');
    expect(myAddress({ id: 'x@y.z', isAuthenticated: false })).toBe('human:user');
    expect(myAddress(null)).toBe('human:user');
  });
});

describe('dmSessionId', () => {
  it('is the sorted pair, same from both sides', () => {
    const a = 'human:alice@x.io';
    const b = 'human:bob@x.io';
    expect(dmSessionId(a, b)).toBe('dm:human:alice@x.io,human:bob@x.io');
    expect(dmSessionId(b, a)).toBe(dmSessionId(a, b));
    expect(dmSessionId('human:user', 'openagents:scout')).toBe('dm:human:user,openagents:scout');
  });
});

describe('dmCounterpart', () => {
  const me = 'human:alice@x.io';
  it('returns the other person', () => {
    expect(dmCounterpart('dm:human:alice@x.io,human:bob@x.io', me)).toBe('human:bob@x.io');
    expect(dmCounterpart(['human:bob@x.io', 'human:alice@x.io'], me)).toBe('human:bob@x.io');
  });
  it('returns the agent for my agent DMs', () => {
    expect(dmCounterpart('dm:human:alice@x.io,openagents:scout', me)).toBe('openagents:scout');
  });
  it('treats legacy human:user as me', () => {
    expect(dmCounterpart('dm:human:user,openagents:scout', me)).toBe('openagents:scout');
    expect(dmCounterpart('dm:human:bob@x.io,human:user', me)).toBe('human:bob@x.io');
    expect(isMyAddress('human:user', me)).toBe(true);
    expect(dmCounterpart('dm:human:user,openagents:scout', 'human:user')).toBe('openagents:scout');
  });
  it('keeps old per-device human ids writable with agents', () => {
    expect(dmCounterpart('dm:human:abc123,openagents:scout', me)).toBe('openagents:scout');
  });
  it('returns null when I am not in the pair', () => {
    expect(dmCounterpart('dm:openagents:a,openagents:b', me)).toBeNull();
    expect(dmCounterpart('dm:human:bob@x.io,human:carol@x.io', me)).toBeNull();
    expect(dmCounterpart('dm:human:bob@x.io,openagents:scout', me)).toBeNull();
    expect(dmCounterpart('thread-1', me)).toBeNull();
  });
  it('dmPair splits only dm ids', () => {
    expect(dmPair('dm:a,b')).toEqual(['a', 'b']);
    expect(dmPair('x')).toEqual([]);
  });
});

it('keeps a self DM writable and uses the same pair when reopening it', () => {
  const me = 'human:maya@example.com';
  const session = dmSessionId(me, me);
  expect(dmPair(session)).toEqual([me, me]);
  expect(dmCounterpart(session, me)).toBe(me);
  expect(dmCounterpart(session, 'human:sam@example.com')).toBeNull();
});

describe('dmStopTargetAgentName', () => {
  const me = 'human:alice@x.io';
  it('names the agent on the other end of a DM (#1080)', () => {
    expect(dmStopTargetAgentName(dmSessionId(me, 'openagents:kiro-comp01'), me)).toBe('kiro-comp01');
    // The sorted pair the frontend actually builds — `human:` sorts before
    // `openagents:` — is exactly the composite id the connector used to miss.
    expect(dmSessionId(me, 'openagents:kiro-comp01')).toBe('dm:human:alice@x.io,openagents:kiro-comp01');
  });
  it('is null for a DM with another person, not an agent', () => {
    expect(dmStopTargetAgentName(dmSessionId(me, 'human:bob@x.io'), me)).toBeNull();
  });
  it('is null for a thread/channel id, which carries its own participants list', () => {
    expect(dmStopTargetAgentName('thread-1', me)).toBeNull();
  });
  it('is null when the viewer is not part of the pair', () => {
    expect(dmStopTargetAgentName('dm:human:bob@x.io,openagents:scout', me)).toBeNull();
  });
  it('is null for no session id', () => {
    expect(dmStopTargetAgentName(null, me)).toBeNull();
    expect(dmStopTargetAgentName(undefined, me)).toBeNull();
  });
});

it('never treats internal system control traffic as the viewer’s DM', () => {
  for (const me of ['human:alice@x.io', 'human:user']) {
    expect(dmCounterpart(['human:system', 'openagents:someone-elses-agent'], me)).toBeNull();
    expect(dmCounterpart(['openagents:someone-elses-agent', 'human:system'], me)).toBeNull();
    expect(dmCounterpart(['human:system', me], me)).toBeNull();
  }
});
