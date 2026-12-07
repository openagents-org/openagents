import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { JAM_ICONS } from '@/components/jam/jam-logo';
import { JAM_PREVIEW } from '@/components/jam/jam-metadata';

// The guest link's token is the page URL: never send it on as a Referer, and
// keep shared threads out of search results.
export const metadata: Metadata = {
  title: 'Shared thread · OpenAgents',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
  icons: JAM_ICONS,
  ...JAM_PREVIEW,
};

export default function GuestThreadLayout({ children }: { children: ReactNode }) {
  return children;
}
