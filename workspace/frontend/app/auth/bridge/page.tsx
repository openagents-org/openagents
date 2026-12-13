import type { Metadata } from 'next';
import { AuthBridge } from '@/components/auth/auth-bridge';

// Shown only inside a hidden frame on our own Jam pages (lib/auth-bridge). Nothing to see or index.
export const metadata: Metadata = { title: 'OpenAgents', robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default function AuthBridgePage() {
  return <AuthBridge />;
}
