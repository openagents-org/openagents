import type { Metadata } from 'next';
import { JamSetup } from '@/components/share/jam-setup';
import { getServerTranslations } from '@/lib/i18n/server';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslations();
  return {
    title: t('jamSetup.pageTitle'),
    robots: { index: false, follow: false },
    referrer: 'no-referrer',
  };
}

export default function JamSetupPage() {
  return <JamSetup />;
}
