// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./desktop-host', () => ({ desktopHost: () => null }));
vi.mock('./app-host', () => ({ inMobileApp: () => false }));

async function load(selfHosted: boolean) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', selfHosted ? '1' : '');
  vi.stubEnv('NEXT_PUBLIC_INLINE_LOGIN', '');
  return import('./auth-redirects');
}

function stubLocation(href: string) {
  const location = { href, hostname: new URL(href).hostname, pathname: '/acme', search: '', hash: '', replace: vi.fn() };
  vi.stubGlobal('location', location);
  Object.defineProperty(window, 'location', { configurable: true, value: location });
  return location;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('sign-in on a self-hosted build', () => {
  it('signs in on its own address, even where the hosted app insists on the central login', async () => {
    const location = stubLocation('https://agents.example.com/acme');
    const { goToCentralLogin } = await load(true);
    const signIn = vi.fn();
    goToCentralLogin(signIn, { forceCentral: true });
    expect(signIn).toHaveBeenCalledOnce();
    expect(location.href).toBe('https://agents.example.com/acme');
  });

  it('falls back to its own login page when the caller has no sign-in to run', async () => {
    const location = stubLocation('https://agents.example.com/acme');
    const { goToCentralLogin } = await load(true);
    goToCentralLogin();
    expect(location.replace).toHaveBeenCalledWith('/login?returnTo=%2Facme');
    expect(location.href).toBe('https://agents.example.com/acme');
  });

  it('does not send a sign-out to openagents.org', async () => {
    const location = stubLocation('https://agents.example.com/acme');
    const { goToCentralLogout } = await load(true);
    await goToCentralLogout(async () => {});
    expect(location.href).toBe('https://agents.example.com/acme');
  });
});

describe('sign-in on the hosted build', () => {
  it('still goes to the central login', async () => {
    const location = stubLocation('https://workspace.openagents.org/acme');
    const { goToCentralLogin } = await load(false);
    goToCentralLogin(vi.fn());
    expect(location.href).toBe('https://openagents.org/login?returnTo=https%3A%2F%2Fworkspace.openagents.org%2Facme');
  });
});
