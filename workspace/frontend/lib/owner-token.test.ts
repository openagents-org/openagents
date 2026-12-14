// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';
import { forgetOwnerToken, loginReturnUrl, recallOwnerToken } from './owner-token';

describe('the owner link and the login site', () => {
  beforeEach(() => window.localStorage.clear());

  it('returns to the owner page without its token, and keeps the token in this browser', () => {
    const back = loginReturnUrl('https://workspace.openagents.org/jam/own/b739?token=secret-1');
    expect(back).toBe('https://workspace.openagents.org/jam/own/b739');
    expect(recallOwnerToken('b739')).toBe('secret-1');
    forgetOwnerToken('b739');
    expect(recallOwnerToken('b739')).toBe('');
  });

  it('leaves every other address as it is', () => {
    const guest = 'https://workspace.openagents.org/jam/abc?token=x';
    expect(loginReturnUrl(guest)).toBe(guest);
    expect(loginReturnUrl('https://workspace.openagents.org/jam/own/b739')).toBe('https://workspace.openagents.org/jam/own/b739');
    expect(window.localStorage.length).toBe(0);
  });
});
