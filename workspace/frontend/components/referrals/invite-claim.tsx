'use client';

import { useEffect } from 'react';
import { capture } from '@/lib/analytics';
import { clearInviteCode, readInviteCode } from '@/lib/invite-cookie';
import { claimReferral } from '@/lib/referral-api';

// Both workspace views mount this; one claim at a time per page.
let claiming = false;

/**
 * Claims the invite code openagents.org/i/<code> left in this browser, then
 * forgets it. The backend decides whether it counts (a newly created account,
 * not the inviter's own code, once per account). A failed request keeps the
 * code for the next visit. Renders nothing.
 */
export function InviteClaim({ idToken }: { idToken: string }) {
  useEffect(() => {
    const code = readInviteCode();
    if (!code || claiming) return;
    claiming = true;
    claimReferral(idToken, code)
      .then(({ status }) => {
        clearInviteCode();
        capture('invite_claimed', { status, code });
      })
      .catch(() => {})
      .finally(() => { claiming = false; });
  }, [idToken]);
  return null;
}
