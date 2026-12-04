'use client';

import { useState } from 'react';
import { QrCode } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CopyButton } from '@/components/settings/api-credits/copy-button';
import { SettingsCard } from '@/components/settings/settings-card';
import { useT } from '@/lib/i18n';
import type { ReferralSummary } from '@/lib/referral-api';

/** The account's personal invite link: copy it, show it as a QR code, and see
 *  how many accounts signed up through it. */
export function InviteLinkCard({ summary }: { summary: ReferralSummary }) {
  const t = useT();
  const [showQr, setShowQr] = useState(false);
  return (
    <SettingsCard title={t('referral.linkTitle')} description={t('referral.linkDescription')}>
      <div className="flex max-w-xl flex-col gap-4">
        <div className="flex items-center gap-2">
          <Input
            readOnly
            value={summary.link}
            aria-label={t('referral.linkTitle')}
            className="font-mono"
            onFocus={(event) => event.currentTarget.select()}
          />
          <CopyButton value={summary.link} title={t('referral.copy')} />
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            className="shrink-0"
            aria-pressed={showQr}
            aria-label={t(showQr ? 'referral.hideQr' : 'referral.showQr')}
            title={t(showQr ? 'referral.hideQr' : 'referral.showQr')}
            onClick={() => setShowQr((shown) => !shown)}
          >
            <QrCode />
          </Button>
        </div>
        {showQr && (
          <div className="w-fit rounded-lg border bg-white p-3">
            <QRCodeSVG value={summary.link} size={168} role="img" aria-label={t('referral.qrLabel')} />
          </div>
        )}
        <p className="text-xs text-muted-foreground">{t('referral.codeHint')}</p>
        <p className="text-sm" data-testid="invite-count">
          {summary.invitedCount > 0
            ? t('referral.invitedCount', { count: summary.invitedCount })
            : t('referral.invitedNone')}
        </p>
      </div>
    </SettingsCard>
  );
}
