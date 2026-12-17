'use client';

import { useState } from 'react';
import { Check, Copy, QrCode } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsCard } from '@/components/settings/settings-card';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { useT } from '@/lib/i18n';

/** The account's personal invite link: copy it or show it as a QR code. How
 *  many people joined through it is not shown for now. */
export function InviteLinkCard({ link }: { link: string }) {
  const t = useT();
  const [showQr, setShowQr] = useState(false);
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  return (
    <SettingsCard title={t('referral.linkTitle')} description={t('referral.linkDescription')}>
      <div className="flex max-w-xl flex-col gap-4">
        <div className="flex items-center gap-2">
          <Input
            readOnly
            value={link}
            aria-label={t('referral.linkTitle')}
            className="font-mono"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            className="shrink-0"
            aria-label={t('referral.copy')}
            title={t('referral.copy')}
            onClick={() => copyToClipboard(link)}
          >
            {isCopied ? <Check className="text-success" /> : <Copy />}
          </Button>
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
            <QRCodeSVG value={link} size={168} role="img" aria-label={t('referral.qrLabel')} />
          </div>
        )}
        <p className="text-xs text-muted-foreground">{t('referral.codeHint')}</p>
      </div>
    </SettingsCard>
  );
}
