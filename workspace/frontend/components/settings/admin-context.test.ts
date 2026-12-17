import { afterEach, expect, it, vi } from 'vitest';
import { canAdminister, canAccessSettingsSection, canOpenSettingsSection } from './admin-context';
import type { WorkspaceMe } from '@/lib/types';
const me = (role: WorkspaceMe['role'], effectiveRole = role) => ({ authenticated: !!role, role, effectiveRole, tokenAccess: true }) as WorkspaceMe;
it.each(['member', 'viewer'] as const)('does not elevate a signed-in %s with an owner-equivalent token', (role) => {
  const person = me(role, 'owner');
  expect(canAdminister(person)).toBe(false);
  for (const section of ['general', 'members', 'security', 'approvals', 'private-threads', 'devices', 'model-access', 'integrations']) {
    expect(canAccessSettingsSection(person, section)).toBe(false);
  }
  for (const section of ['profile', 'preferences']) expect(canAccessSettingsSection(person, section)).toBe(true);
});
it('allows administrators and legacy token-only access, and denies an unresolved identity', () => {
  expect(canAdminister(me('admin'))).toBe(true);
  expect(canAdminister(me('owner'))).toBe(true);
  expect(canAdminister(me(null, 'owner'))).toBe(true);
  expect(canAdminister(null)).toBe(false);
  expect(canAccessSettingsSection(null, 'general')).toBe(false);
});

afterEach(() => vi.unstubAllEnvs());

it('offers Invite friends to every signed-in member, but only where there is a profile site', () => {
  vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://workspace-endpoint.openagents.org');
  for (const role of ['viewer', 'member', 'owner'] as const) expect(canOpenSettingsSection(me(role), 'invite-friends')).toBe(true);
  expect(canOpenSettingsSection(null, 'invite-friends')).toBe(false);
  expect(canOpenSettingsSection(me('member'), 'profile')).toBe(true);
  expect(canOpenSettingsSection(me('member'), 'general')).toBe(false);

  vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://api.example.test');
  expect(canOpenSettingsSection(me('owner'), 'invite-friends')).toBe(false);
  expect(canOpenSettingsSection(me('owner'), 'general')).toBe(true);
  vi.stubEnv('NEXT_PUBLIC_PROFILE_BASE_URL', 'https://people.example.test');
  expect(canOpenSettingsSection(me('member'), 'invite-friends')).toBe(true);
});
