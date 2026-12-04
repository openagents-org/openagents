// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { clearInviteCode, parseInviteCode, readInviteCode } from './invite-cookie';

afterEach(() => { vi.restoreAllMocks(); });

it('accepts handles and random profile addresses, normalized', () => {
  expect(parseInviteCode(' Lin ')).toBe('lin');
  expect(parseInviteCode('maya-chen')).toBe('maya-chen');
  expect(parseInviteCode('~ZF64SYSYJJ')).toBe('~zf64sysyjj');
  for (const bad of ['', 'ab', 'a'.repeat(29), '-lin', 'lin-', 'li--n', '~short', '~abcdefghjkl', 'lin@x', '../etc', null, undefined]) {
    expect(parseInviteCode(bad)).toBeNull();
  }
});

it('reads only the oa_invite cookie', () => {
  expect(readInviteCode('a=1; oa_invite=Lin; b=2')).toBe('lin');
  expect(readInviteCode('oa_invite=%7Ezf64sysyjj')).toBe('~zf64sysyjj');
  expect(readInviteCode('xoa_invite=lin; oa_invite_old=lin')).toBeNull();
  expect(readInviteCode('oa_invite=<script>')).toBeNull();
  expect(readInviteCode('oa_invite=%E0%A4%A')).toBeNull();
  expect(readInviteCode('')).toBeNull();
});

it('expires the cookie on .openagents.org and on the current host', () => {
  const writes: string[] = [];
  vi.spyOn(document, 'cookie', 'set').mockImplementation((value: string) => { writes.push(value); });
  clearInviteCode('workspace.openagents.org');
  expect(writes).toEqual([
    'oa_invite=; path=/; max-age=0; samesite=lax; domain=.openagents.org',
    'oa_invite=; path=/; max-age=0; samesite=lax',
  ]);
  writes.length = 0;
  clearInviteCode('localhost');
  expect(writes).toEqual(['oa_invite=; path=/; max-age=0; samesite=lax']);
});
