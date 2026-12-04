'use client';

/**
 * Settings → Invite friends (hosted openagents.org only).
 *
 * Per-USER, like API credits: every member sees their own personal invite
 * link (openagents.org/i/<code>) and how many accounts signed up through it.
 */

import { useEffect, useState } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { SectionHeader } from '@/components/settings/section-chrome';
import { InviteLinkCard } from '@/components/settings/invite-friends/invite-link-card';
import { useT } from '@/lib/i18n';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { getReferralSummary, type ReferralSummary } from '@/lib/referral-api';

export default function InviteFriendsSettingsPage() {
  const t = useT();
  const { idToken } = useOpenAgentsAuth();
  const [summary, setSummary] = useState<ReferralSummary | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!idToken) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    getReferralSummary(idToken)
      .then((value) => { if (!cancelled) setSummary(value); })
      .catch(() => { if (!cancelled) setSummary(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [idToken]);

  return (
    <div className="flex flex-col gap-8">
      <SectionHeader title={t('referral.pageTitle')} description={t('referral.pageDescription')} />
      {loading ? (
        <div className="flex items-center justify-center py-16 text-muted-foreground"><Spinner /></div>
      ) : summary ? (
        <InviteLinkCard summary={summary} />
      ) : (
        <p className="text-sm text-muted-foreground">{t(idToken ? 'referral.loadFailed' : 'referral.signInRequired')}</p>
      )}
    </div>
  );
}
