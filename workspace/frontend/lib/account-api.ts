import { getApiBaseUrl } from '@/lib/api-base';
// Membership Home API — the signed-in user's workspaces, keyed to their
// verified identity (Firebase/Apple bearer), served by the workspace backend's
// GET /v1/account/workspaces. That endpoint also reconciles legacy email-based
// access into memberships and auto-provisions an empty workspace for brand-new
// users, so a freshly signed-in user always has at least one entry.

const API_URL = getApiBaseUrl();

export interface AccountWorkspace {
  workspaceId: string;
  slug: string;
  name: string;
  token: string | null;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  lastActivityAt: string | null;
  /** The first-run workspace created for the user without being asked for. */
  autoProvisioned?: boolean;
  /** Created by the request that listed it: the user has only just been given it. */
  justCreated?: boolean;
  /** For an auto-provisioned workspace next to one the user was invited to:
   *  true while nobody has written in it. null when not asked. */
  untouched?: boolean | null;
}

async function bearerFetch<T>(path: string, idToken: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
      ...options.headers,
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || body?.detail || `API error (${res.status})`);
  }
  const json = await res.json();
  return json.data as T;
}

/** List the signed-in user's workspaces (Membership Home). */
export function listAccountWorkspaces(idToken: string, signal?: AbortSignal): Promise<AccountWorkspace[]> {
  return bearerFetch<AccountWorkspace[]>('/v1/account/workspaces', idToken, { signal });
}

/** Email the caller a "finish setup on your computer" link for a workspace —
    the async bridge for phone users who can't install the launcher here. */
export function sendSetupEmail(idToken: string, workspaceIdOrSlug: string): Promise<{ emailSent: boolean }> {
  return bearerFetch<{ emailSent: boolean }>(`/v1/workspaces/${workspaceIdOrSlug}/setup-email`, idToken, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/** The signed-in user's cross-workspace profile (name + avatar). */
export interface AccountProfile {
  email: string;
  displayName: string | null;
  /** https:// URL or a small data:image/... URL; null = no custom avatar. */
  avatarUrl: string | null;
  /** Whether this account has watched (or skipped) the welcome intro. */
  welcomeSeen?: boolean;
}

export function getAccountProfile(idToken: string): Promise<AccountProfile> {
  return bearerFetch<AccountProfile>('/v1/account/profile', idToken);
}

/** Omitted fields are left untouched; an empty-string avatarUrl clears it. */
export function updateAccountProfile(
  idToken: string,
  updates: { displayName?: string; avatarUrl?: string; welcomeSeen?: boolean },
): Promise<AccountProfile> {
  return bearerFetch<AccountProfile>('/v1/account/profile', idToken, {
    method: 'PATCH',
    body: JSON.stringify({
      ...(updates.displayName !== undefined ? { display_name: updates.displayName } : {}),
      ...(updates.avatarUrl !== undefined ? { avatar_url: updates.avatarUrl } : {}),
      ...(updates.welcomeSeen !== undefined ? { welcome_seen: updates.welcomeSeen } : {}),
    }),
  });
}

/**
 * Create a new workspace owned by the signed-in user. No agent is seeded — the
 * user adds agents/threads from inside the workspace. Returns enough to open it.
 */
export function createAccountWorkspace(
  idToken: string,
  name: string,
): Promise<{ workspaceId: string; slug: string; name: string; token: string }> {
  return bearerFetch('/v1/workspaces', idToken, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

/**
 * "Add this workspace to my account" — when a signed-in user opens a workspace
 * via a shared ?token= link, persist them as a member so it appears on their
 * Membership Home next time. Idempotent and best-effort; failures are ignored.
 */
export async function joinWorkspaceSelf(
  workspaceId: string,
  idToken: string,
  workspaceToken: string,
): Promise<void> {
  try {
    await fetch(`${API_URL}/v1/workspaces/${workspaceId}/team/self`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'X-Workspace-Token': workspaceToken,
      },
    });
  } catch {
    /* best-effort */
  }
}

/**
 * API credits campaign — the signed-in user's milestone checklist. Returns
 * {enabled:false} on self-hosted deployments (campaign off), in which case the
 * UI renders nothing. The first call provisions the user's gateway key (the
 * signup milestone).
 */
export interface CampaignStatus {
  enabled: boolean;
  /** The campaign has ended; an existing key holder still gets their key and usage (read-only). */
  ended?: boolean;
  /** Credits are gated on a verified address: no key and no grants until the
      user confirms the welcome-email link (Google/Apple sign-ins are verified). */
  requiresEmailVerification?: boolean;
  email?: string;
  /** Ladder total an unverified user may reach before verification is required. */
  unverifiedAllowanceUsd?: number;
  apiKey?: string | null;
  gatewayUrl?: string;
  capUsd?: number;
  /** Onboarding-ladder grants only — the figure to compare against capUsd. */
  totalGrantedUsd?: number;
  /** Ladder + extras (pilot) — what the key actually holds. */
  grandTotalUsd?: number;
  /** Pilot Program bonus, stacked on top of the ladder; null until granted. */
  pilot?: { amountUsd: number; grantedAt: string | null } | null;
  milestones?: { key: string; amountUsd: number; grantedAt: string | null }[];
  daily?: { grantUsd: number; daysGranted: number; todayGranted: boolean };
  usage?: {
    costUsdUsed: number;
    costLimitUsd: number;
    isActive: boolean;
    inputTokens?: number | null;
    outputTokens?: number | null;
  } | null;
}

/** Window event carrying every fresh CampaignStatus, whoever fetched it. */
export const CAMPAIGN_STATUS_EVENT = 'oa:campaign-status';

export async function getCampaignStatus(idToken: string): Promise<CampaignStatus> {
  const status = await bearerFetch<CampaignStatus>('/v1/campaign/status', idToken);
  // The milestone toasts, the credits page and the sidebar card each ask on
  // their own schedule; sharing each answer keeps them showing the same count.
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<CampaignStatus>(CAMPAIGN_STATUS_EVENT, { detail: status }));
  }
  return status;
}

/** Model ids available on the campaign gateway (proxied by the backend). */
export function getCampaignModels(idToken: string): Promise<{ models: string[] }> {
  return bearerFetch<{ models: string[] }>('/v1/campaign/models', idToken);
}

/**
 * Send the verification email again. Asked through the workspace backend: the
 * browser holds a workspace session, which openagents.org cannot read, so the
 * backend asks on the account's behalf. Returns whether a mail was queued.
 */
export async function resendVerificationEmail(idToken: string): Promise<{ sent: boolean; alreadyVerified: boolean }> {
  const res = await fetch(`${getApiBaseUrl()}/v1/campaign/resend-verification`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (!res.ok) throw new Error(`resend failed (${res.status})`);
  const body = await res.json();
  if (typeof body?.code === 'number' && body.code !== 0) throw new Error(`resend failed (${body.code})`);
  const data = body?.data ?? body;
  return { sent: !!data?.sent, alreadyVerified: !!data?.email_verified };
}

// ── Agent hub: personal API keys and connected apps (OAuth) ────────────────

export interface HubApiKey { id: string; name: string; prefix: string; created_at: string | null; last_used_at: string | null }
export interface HubConnectedApp { id: string; client_id: string; name: string; connected_at: string | null; last_used_at: string | null }
export interface HubCredentials { api_keys: HubApiKey[]; connected_apps: HubConnectedApp[]; mcp_url: string; docs_url: string; skill_url: string }

export function listHubCredentials(idToken: string): Promise<HubCredentials> {
  return bearerFetch<HubCredentials>('/v1/account/hub-credentials', idToken);
}

/** The raw key is returned once, here, and never again. `replace` regenerates: older keys stop working. */
export function createHubApiKey(idToken: string, options: { name?: string; replace?: boolean } = {}): Promise<HubApiKey & { key: string }> {
  return bearerFetch('/v1/account/api-keys', idToken, { method: 'POST', body: JSON.stringify(options) });
}

/** Revoke a key, or disconnect an app (every token it holds). */
export function revokeHubCredential(idToken: string, id: string): Promise<{ revoked: boolean }> {
  return bearerFetch(`/v1/account/hub-credentials/${encodeURIComponent(id)}`, idToken, { method: 'DELETE' });
}

export interface OAuthApproval { client_id: string; redirect_uri: string; code_challenge: string; code_challenge_method: string; state?: string; approve: boolean }

/** The consent page's answer; returns where to send the browser back to. */
export function approveOAuth(idToken: string, approval: OAuthApproval): Promise<{ redirect: string; client_name: string }> {
  return bearerFetch('/v1/oauth/approve', idToken, { method: 'POST', body: JSON.stringify(approval) });
}

export interface AccountPublicProfile {
  /** Random address of the account's profile page: /u/~<publicId>. */
  publicId?: string;
  /** The page is hidden from everyone else (it is shown by default). */
  hidden?: boolean;
  handle: string | null;
  bio: string;
  /** Older servers: whether the profile was public. Now equal to !hidden. */
  isPublic: boolean;
  /** A free handle to pre-fill when none is claimed (GitHub username or display name). */
  suggestedHandle?: string | null;
  /** The one allowed handle change is still available (until handleChangeDeadline). */
  canChangeHandle?: boolean;
  handleChangeDeadline?: string | null;
  /** Offer the one-time "choose your handle" step (no handle yet, never answered "Not now"). */
  promptHandle?: boolean;
}

export function getAccountPublicProfile(idToken: string, signal?: AbortSignal) {
  return bearerFetch<AccountPublicProfile>('/v1/account/public-profile', idToken, { signal });
}

/** Omit `handle` to change only visibility (or the bio, once a handle exists). */
export function saveAccountPublicProfile(idToken: string, profile: { handle?: string | null; bio?: string; hidden?: boolean }) {
  return bearerFetch<AccountPublicProfile>('/v1/account/public-profile', idToken, {
    method: 'PUT',
    body: JSON.stringify({ handle: profile.handle ?? undefined, bio: profile.bio, hidden: profile.hidden }),
  });
}

/** "Not now" on the choose-your-handle step; remembered for the account on every device. */
export function dismissHandlePrompt(idToken: string) {
  return bearerFetch<{ promptHandle: boolean }>('/v1/account/public-profile/prompt-dismissed', idToken, { method: 'POST' });
}
