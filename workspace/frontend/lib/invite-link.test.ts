import { afterEach, expect, it, vi } from 'vitest';
import { inviteLink } from './invite-link';

const HOSTED = 'https://workspace-endpoint.openagents.org';

afterEach(() => vi.unstubAllEnvs());

it('uses the handle, or the random profile address before one is claimed', () => {
  expect(inviteLink({ handle: 'lin', publicId: 'zf64sysyjj' }, HOSTED)).toBe('https://openagents.org/i/lin');
  expect(inviteLink({ handle: null, publicId: 'zf64sysyjj' }, HOSTED)).toBe('https://openagents.org/i/~zf64sysyjj');
  expect(inviteLink({ handle: null }, HOSTED)).toBe('');
});

it('follows the configured profile site, and is empty where there is none', () => {
  expect(inviteLink({ handle: 'lin' }, 'https://api.example.test')).toBe('');
  vi.stubEnv('NEXT_PUBLIC_PROFILE_BASE_URL', 'https://staging.example.test/');
  expect(inviteLink({ handle: 'lin' }, 'https://api.example.test')).toBe('https://staging.example.test/i/lin');
});
