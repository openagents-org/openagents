import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { JAM_ICONS } from '@/components/jam/jam-logo';
import { JamLightDefault } from '@/components/jam/jam-theme';

// The owner link carries the workspace token in its query string: never send
// it on as a Referer, and keep the page out of search results.
export const metadata: Metadata = {
  title: 'Your shared agent · OpenAgents',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
  icons: JAM_ICONS,
};

export default function OwnerJamLayout({ children }: { children: ReactNode }) {
  return <><JamLightDefault />{children}</>;
}
