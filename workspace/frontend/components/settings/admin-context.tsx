'use client';

import { createContext, useContext } from 'react';
import type { Workspace, WorkspaceMe, WorkspaceRole } from '@/lib/types';
import { profileBaseUrl } from '@/lib/profile-url';

/**
 * Context for the /{workspaceId}/settings/* admin dashboard.
 *
 * Deliberately NOT the full WorkspaceProvider: the dashboard only needs the
 * workspace record and the caller's role — none of the SSE/polling/presence
 * machinery — so the settings layout resolves credentials itself, configures
 * the shared workspaceApi singleton, and provides this slim context instead.
 */
export interface AdminSettingsValue {
  /** The slug or id from the URL (what API paths are addressed by). */
  workspaceId: string;
  workspace: Workspace;
  me: WorkspaceMe;
  /** The resolved workspace (machine) token — '' when accessing via identity
   * bearer only. */
  token: string;
  /** Re-fetch the workspace record after a mutation. */
  refreshWorkspace: () => Promise<void>;
  /** Query string ('' or '?token=…') to append to intra-app links so a
   * token-link visitor keeps access while navigating. */
  query: string;
}

const ROLE_RANK: Record<WorkspaceRole, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

/** True when the caller may change workspace settings (admin or above). */
export function canAdminister(me: WorkspaceMe | null): boolean {
  const role = me?.authenticated ? me.role : me?.effectiveRole;
  return !!role && ROLE_RANK[role] >= ROLE_RANK.admin;
}

export function canAccessSettingsSection(me: WorkspaceMe | null, section: string): boolean {
  return !!me && (['profile', 'connected-apps', 'preferences'].includes(section) || canAdminister(me));
}

/**
 * Whether the settings nav, the search menu and the settings layout offer a
 * section. Invite friends hands out a link to the profile site (openagents.org,
 * or NEXT_PUBLIC_PROFILE_BASE_URL), so a self-hosted server without one hides
 * it, the same rule that decides whether profile links are shown.
 */
export function canOpenSettingsSection(me: WorkspaceMe | null, section: string): boolean {
  if (section === 'invite-friends') return !!me && !!profileBaseUrl();
  return canAccessSettingsSection(me, section);
}

export const AdminSettingsContext = createContext<AdminSettingsValue | null>(null);

export function useAdminSettings(): AdminSettingsValue {
  const ctx = useContext(AdminSettingsContext);
  if (!ctx) throw new Error('useAdminSettings must be used inside the settings layout');
  return ctx;
}
