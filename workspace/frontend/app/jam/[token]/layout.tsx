import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { JAM_ICONS } from '@/components/jam/jam-logo';
import { JamLightDefault } from '@/components/jam/jam-theme';
import { jamPagePreview } from '@/components/jam/jam-metadata';

// The guest link's token is the page URL: never send it on as a Referer, and
// keep shared threads out of search results. A published jam's preview shows its
// title, agent and owner; every other jam has the same preview.
export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params;
  return {
    title: 'Shared thread · OpenAgents',
    referrer: 'no-referrer',
    robots: { index: false, follow: false },
    icons: JAM_ICONS,
    ...(await jamPagePreview(token, `/jam/og/${encodeURIComponent(token)}`)),
  };
}

export default function GuestThreadLayout({ children }: { children: ReactNode }) {
  return <><JamLightDefault />{children}</>;
}
