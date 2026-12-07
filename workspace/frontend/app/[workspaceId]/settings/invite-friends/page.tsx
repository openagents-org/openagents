'use client';

/**
 * Settings → Invite friends. Shown only when this front end has a profile site
 * (openagents.org, or NEXT_PUBLIC_PROFILE_BASE_URL); see canOpenSettingsSection.
 *
 * Per-user: every member sees their own personal invite link
 * (<profile site>/i/<code>). The OpenAgents site records who signs up through
 * it; members are not shown that count for now.
 */

import { useEffect, useState } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { SectionHeader } from '@/components/settings/section-chrome';
import { InviteLinkCard } from '@/components/settings/invite-friends/invite-link-card';
import { getAccountPublicProfile } from '@/lib/account-api';
import { useT } from '@/lib/i18n';
import { inviteLink } from '@/lib/invite-link';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';

export default function InviteFriendsSettingsPage() {
  const t = useT();
  const { idToken } = useOpenAgentsAuth();
  const [link, setLink] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!idToken) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true);
    getAccountPublicProfile(idToken, controller.signal)
      .then((profile) => { if (!controller.signal.aborted) setLink(inviteLink(profile)); })
      .catch(() => { if (!controller.signal.aborted) setLink(''); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [idToken]);

  return (
    <div className="flex flex-col gap-8">
      <SectionHeader title={t('referral.pageTitle')} description={t('referral.pageDescription')} />
      {loading ? (
        <div className="flex items-center justify-center py-16 text-muted-foreground"><Spinner /></div>
      ) : link ? (
        <InviteLinkCard link={link} />
      ) : (
        <p className="text-sm text-muted-foreground">{t(idToken ? 'referral.loadFailed' : 'referral.signInRequired')}</p>
      )}
    </div>
  );
}
