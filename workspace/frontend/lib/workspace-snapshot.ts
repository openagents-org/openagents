import type { workspaceApi } from './api';
import type { Workspace } from './types';

/**
 * In-memory copies of what a workspace last opened with, so coming back to it
 * (from Settings, for instance) paints at once instead of behind the
 * full-screen loader while the same data is fetched again.
 *
 * Module state on purpose: moving between the workspace and its settings is a
 * client-side navigation, so this survives it, while a reload or a new tab
 * starts empty and loads normally. Whatever is served from here is always
 * refreshed in the background straight after.
 */

type Discovery = Awaited<ReturnType<typeof workspaceApi.discover>>;

export interface WorkspaceSnapshot {
  workspace: Workspace;
  discovery: Discovery;
}

/** Older than this, the loader is the more honest thing to show. */
const MAX_AGE_MS = 10 * 60 * 1000;

const snapshots = new Map<string, WorkspaceSnapshot & { at: number }>();
const tokens = new Map<string, string>();

/**
 * Who a sign-in token speaks for, as a cache key. The same person gets a new
 * ID token about every hour, and again whenever the server rejects one. Keyed
 * on the raw token, each new one looked like another account: the open
 * workspace was thrown away and loaded from scratch, so a request failing at
 * that moment (a deploy, a slow network) replaced the page with an error.
 *
 * The claims are read, not verified. They only choose which of this page's
 * own copies to reuse; the server still checks every request. A token that is
 * not a readable JWT keys on itself.
 */
export function credentialIdentity(bearerToken?: string | null): string {
  if (!bearerToken) return '';
  try {
    const part = bearerToken.split('.')[1];
    if (part) {
      const bytes = Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (claims && typeof claims === 'object') {
        const { iss, sub, email } = claims as Record<string, unknown>;
        const who = typeof sub === 'string' && sub ? sub : typeof email === 'string' ? email : '';
        if (typeof iss === 'string' && iss && who) return `jwt\n${iss}\n${who}`;
      }
    }
  } catch { /* not a JWT */ }
  return bearerToken;
}

/** One key per identity: another person may see another roster. */
export function snapshotKey(workspaceId: string, token: string, bearerToken?: string): string {
  return `${workspaceId}\n${token}\n${credentialIdentity(bearerToken)}`;
}

export function readWorkspaceSnapshot(key: string): WorkspaceSnapshot | null {
  const hit = snapshots.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > MAX_AGE_MS) {
    snapshots.delete(key);
    return null;
  }
  return hit;
}

export function writeWorkspaceSnapshot(key: string, snapshot: WorkspaceSnapshot): void {
  snapshots.set(key, { ...snapshot, at: Date.now() });
}

export function forgetWorkspaceSnapshot(key: string): void {
  snapshots.delete(key);
}

/** Tests only: start from a page that has opened nothing. */
export function clearWorkspaceSnapshots(): void {
  snapshots.clear();
  tokens.clear();
}

/** The workspace token last resolved for this workspace and account. */
export function recallWorkspaceToken(workspaceId: string, idToken: string): string | null {
  return tokens.get(`${workspaceId}\n${credentialIdentity(idToken)}`) ?? null;
}

export function rememberWorkspaceToken(workspaceId: string, idToken: string, token: string): void {
  tokens.set(`${workspaceId}\n${credentialIdentity(idToken)}`, token);
}
