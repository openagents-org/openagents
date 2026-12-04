import { getApiBaseUrl } from '@/lib/api-base';

/**
 * Personal invite links (hosted openagents.org only): the signed-in account's
 * openagents.org/i/<code> link, and the claim a new account makes with the
 * code its browser carried from such a link. Backend: app/routers/referrals.py.
 */

export interface ReferralSummary {
  /** The profile handle, or ~<public id> until a handle is claimed. */
  code: string;
  link: string;
  /** Accounts that signed up through this link. */
  invitedCount: number;
}

/** Only "claimed" records anything; every status is a final answer for that code. */
export type ReferralClaimStatus = 'claimed' | 'already_claimed' | 'own_code' | 'unknown_code' | 'not_new_account';

async function referralFetch<T>(path: string, idToken: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || body?.detail || `API error (${res.status})`);
  }
  return (await res.json()).data as T;
}

export function getReferralSummary(idToken: string): Promise<ReferralSummary> {
  return referralFetch<ReferralSummary>('/v1/referrals/me', idToken);
}

export function claimReferral(idToken: string, code: string): Promise<{ status: ReferralClaimStatus }> {
  return referralFetch<{ status: ReferralClaimStatus }>('/v1/referrals/claim', idToken, {
    method: 'POST',
    body: JSON.stringify({ code }),
  });
}
