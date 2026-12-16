import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearWorkspaceSnapshots, credentialIdentity, readWorkspaceSnapshot, recallWorkspaceToken,
  rememberWorkspaceToken, snapshotKey, writeWorkspaceSnapshot, type WorkspaceSnapshot,
} from './workspace-snapshot';

/** An unsigned JWT with these claims, base64url without padding like real ones. */
function fakeJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.signature`;
}

const FIREBASE = 'https://securetoken.google.com/project';

describe('credentialIdentity', () => {
  it('gives the same person the same identity across reissued tokens', () => {
    const first = fakeJwt({ iss: FIREBASE, sub: 'uid-1', iat: 1, exp: 3601 });
    const next = fakeJwt({ iss: FIREBASE, sub: 'uid-1', iat: 3000, exp: 6600 });
    expect(first).not.toBe(next);
    expect(credentialIdentity(next)).toBe(credentialIdentity(first));
  });

  it('tells people and issuers apart', () => {
    const person = credentialIdentity(fakeJwt({ iss: FIREBASE, sub: 'uid-1' }));
    expect(credentialIdentity(fakeJwt({ iss: FIREBASE, sub: 'uid-2' }))).not.toBe(person);
    expect(credentialIdentity(fakeJwt({ iss: 'openagents-workspace', sub: 'uid-1' }))).not.toBe(person);
  });

  it('falls back to the email when a token has no subject', () => {
    const a = fakeJwt({ iss: 'openagents-workspace', email: 'a@example.test', jti: 'one' });
    const b = fakeJwt({ iss: 'openagents-workspace', email: 'a@example.test', jti: 'two' });
    expect(credentialIdentity(b)).toBe(credentialIdentity(a));
  });

  it('reads claims that need UTF-8 and base64url characters', () => {
    const claims = { iss: FIREBASE, sub: 'uid-1', name: '程全 ~~~ ???' };
    const token = fakeJwt(claims);
    expect(token.split('.')[1]).toMatch(/[-_]/);
    expect(credentialIdentity(token)).toBe(credentialIdentity(fakeJwt({ iss: FIREBASE, sub: 'uid-1' })));
  });

  it('keys anything that is not a readable JWT on the token itself', () => {
    expect(credentialIdentity('opaque-token')).toBe('opaque-token');
    expect(credentialIdentity('a.%%%.c')).toBe('a.%%%.c');
    expect(credentialIdentity(fakeJwt({ sub: 'no-issuer' }))).toBe(fakeJwt({ sub: 'no-issuer' }));
    expect(credentialIdentity(undefined)).toBe('');
    expect(credentialIdentity(null)).toBe('');
  });
});

describe('caches keyed by identity', () => {
  beforeEach(() => clearWorkspaceSnapshots());

  it('finds the snapshot and workspace token again under the next token of the same person', () => {
    const first = fakeJwt({ iss: FIREBASE, sub: 'uid-1', iat: 1 });
    const next = fakeJwt({ iss: FIREBASE, sub: 'uid-1', iat: 2 });
    const other = fakeJwt({ iss: FIREBASE, sub: 'uid-2', iat: 2 });
    const snapshot = { workspace: { name: 'One' }, discovery: { agents: [], channels: [] } } as unknown as WorkspaceSnapshot;

    writeWorkspaceSnapshot(snapshotKey('one', 'ws-token', first), snapshot);
    rememberWorkspaceToken('one', first, 'ws-token');

    expect(readWorkspaceSnapshot(snapshotKey('one', 'ws-token', next))).toMatchObject(snapshot);
    expect(recallWorkspaceToken('one', next)).toBe('ws-token');
    expect(readWorkspaceSnapshot(snapshotKey('one', 'ws-token', other))).toBeNull();
    expect(recallWorkspaceToken('one', other)).toBeNull();
  });
});
