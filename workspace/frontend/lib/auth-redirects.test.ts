import { afterEach, describe, expect, it, vi } from 'vitest';
import { goToCentralLogin, goToCentralLogout, redirectToLogin } from './auth-redirects';

afterEach(() => vi.unstubAllGlobals());
describe('desktop account boundaries', () => {
  it('uses desktop sign-in instead of navigating the embedded app to the account site', () => {
    const signIn = vi.fn();
    const location = { hostname:'workspace', href:'openagents://workspace/index.html#/team' };
    vi.stubGlobal('window', { location, __oaHost__:{ signIn } });
    goToCentralLogin();
    expect(signIn).toHaveBeenCalledOnce();
    expect(location.href).toBe('openagents://workspace/index.html#/team');
  });
  it('does not navigate to central logout after the host clears its session', async () => {
    const signOut = vi.fn().mockResolvedValue(undefined);
    const location = { hostname:'workspace', href:'openagents://workspace/index.html#/team' };
    vi.stubGlobal('window', { location, __oaHost__:{} });
    await goToCentralLogout(signOut);
    expect(signOut).toHaveBeenCalledOnce();
    expect(location.href).toBe('openagents://workspace/index.html#/team');
  });
  it('preserves the central login flow in the web app', () => {
    const location = { hostname:'workspace.openagents.org', href:'https://workspace.openagents.org/team' };
    vi.stubGlobal('window', { location });
    goToCentralLogin();
    expect(location.href).toBe('https://openagents.org/login?returnTo=https%3A%2F%2Fworkspace.openagents.org%2Fteam');
  });
});

it('redirects signed-out preview visitors to login with a return path', () => {
  const replace = vi.fn();
  vi.stubGlobal('window', { location: { hostname: 'workspace-preview.openagents.org', pathname: '/team/settings/members', search: '?x=1', hash: '', replace } });
  redirectToLogin();
  expect(replace).toHaveBeenCalledWith('/login?returnTo=%2Fteam%2Fsettings%2Fmembers%3Fx%3D1');
});


it('preserves the exact preview invitation when using central login', () => {
  const href = 'https://workspace-preview.openagents.org/invite/invite-token';
  const location = { hostname: 'workspace-preview.openagents.org', href };
  vi.stubGlobal('window', { location });
  const popup = vi.fn();
  goToCentralLogin(popup, { forceCentral: true });
  expect(popup).not.toHaveBeenCalled();
  const login = new URL(location.href);
  expect(login.origin + login.pathname).toBe('https://openagents.org/login');
  expect(login.searchParams.get('returnTo')).toBe(href);
});

it('can bypass inline login even on localhost', () => {
  const location = { hostname: 'localhost', href: 'http://localhost:3000/invite/test' };
  vi.stubGlobal('window', { location });
  const popup = vi.fn();
  goToCentralLogin(popup, { forceCentral: true });
  expect(popup).not.toHaveBeenCalled();
  expect(location.href).toContain('https://openagents.org/login?returnTo=');
});


it('on the Jam host, the setup page signs in in a new tab that ends on the web app, and the page stays', () => {
  const href = 'https://jam.openagents.org/setup#draft-secret';
  const location = { hostname: 'jam.openagents.org', href };
  const open = vi.fn();
  vi.stubGlobal('window', { location, open });
  goToCentralLogin();
  expect(location.href).toBe(href);
  expect(open).toHaveBeenCalledWith('https://openagents.org/login?returnTo=https%3A%2F%2Fworkspace.openagents.org%2Fauth%2Freturn', '_blank', 'noopener');
  expect(JSON.stringify(open.mock.calls)).not.toContain('draft-secret');
  goToCentralLogin(undefined, { signUp: true });
  expect(open).toHaveBeenLastCalledWith('https://openagents.org/signup?returnTo=https%3A%2F%2Fworkspace.openagents.org%2Fauth%2Freturn', '_blank', 'noopener');
});

it('on the Jam host, a jam\'s page signs in in the same tab and comes back, an owner page without its token', () => {
  const store = new Map<string, string>();
  const localStorage = { setItem: (k: string, v: string) => { store.set(k, v); }, getItem: (k: string) => store.get(k) ?? null, removeItem: (k: string) => { store.delete(k); } };
  const guest = { hostname: 'jam.openagents.org', href: 'https://jam.openagents.org/AbCdEf1234?fork=1#ask=hello' };
  const open = vi.fn();
  vi.stubGlobal('window', { location: guest, open, localStorage });
  goToCentralLogin(undefined, { signUp: true });
  expect(open).not.toHaveBeenCalled();
  const back = 'https://workspace.openagents.org/auth/return?next=' + encodeURIComponent('https://jam.openagents.org/AbCdEf1234?fork=1');
  expect(guest.href).toBe('https://openagents.org/signup?returnTo=' + encodeURIComponent(back));
  const owner = { hostname: 'jam.openagents.org', href: 'https://jam.openagents.org/own/abc123?token=private-token#claim' };
  vi.stubGlobal('window', { location: owner, open, localStorage });
  goToCentralLogin();
  expect(owner.href).not.toContain('private-token');
  expect(decodeURIComponent(decodeURIComponent(owner.href))).toContain('next=https://jam.openagents.org/own/abc123');
  expect(store.get('oa-owner-token:abc123')).toBe('private-token');
});
