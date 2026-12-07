import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { JAM_ICONS } from '@/components/jam/jam-logo';
import { JAM_PREVIEW } from '@/components/jam/jam-metadata';

// The setup link carries its secret after the #: never send the address on as a Referer,
// and keep the page out of search results.
export const metadata: Metadata = {
  title: 'Set up your jam · OpenAgents Jam',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
  icons: JAM_ICONS,
  ...JAM_PREVIEW,
};

export default function JamSetupLayout({ children }: { children: ReactNode }) {
  return children;
}
