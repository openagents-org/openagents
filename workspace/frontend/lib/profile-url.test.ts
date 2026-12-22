import { afterEach, expect, it, vi } from 'vitest';
import { profileBaseUrl, profileUrl } from './profile-url';

afterEach(() => vi.unstubAllEnvs());

it('links to openagents.org whenever the hosted API is in use, as in the desktop app', () => {
  expect(profileBaseUrl('https://workspace-endpoint.openagents.org')).toBe('https://openagents.org');
  expect(profileUrl({ handle: 'raphaelshu', publicId: 'zf64sysyjj' }, 'https://workspace-endpoint.openagents.org'))
    .toBe('https://openagents.org/u/raphaelshu');
  expect(profileUrl({ handle: null, publicId: 'zf64sysyjj' }, 'https://workspace-endpoint.openagents.org'))
    .toBe('https://openagents.org/u/~zf64sysyjj');
});

it('shows no link for a self-hosted API unless a profile site is configured', () => {
  expect(profileUrl({ handle: 'sam' }, 'https://api.example.test')).toBe('');
  vi.stubEnv('NEXT_PUBLIC_PROFILE_BASE_URL', 'https://people.example.test/');
  expect(profileUrl({ handle: 'sam' }, 'https://api.example.test')).toBe('https://people.example.test/u/sam');
});
