import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { JAM_ICONS } from '@/components/jam/jam-logo';
import { JamLightDefault } from '@/components/jam/jam-theme';

export const metadata: Metadata = {
  title: 'My jams · OpenAgents',
  robots: { index: false, follow: false },
  icons: JAM_ICONS,
};

export default function JamsLayout({ children }: { children: ReactNode }) {
  return <><JamLightDefault />{children}</>;
}
