'use client';

import { use } from 'react';
import { SharedThread } from '@/components/guest-thread/shared-thread';

/** A jam opened from its guest link (/jam/<token>). `?preview=1`: the owner's read-only preview. `?fork=1`: with the Fork dialog open. */
export default function SharedThreadPage({ params, searchParams }: {
  params: Promise<{ token: string }>;
  searchParams?: Promise<{ preview?: string | string[]; fork?: string | string[] }>;
}) {
  const { token } = use(params);
  const query = searchParams ? use(searchParams) : {};
  const one = (v?: string | string[]) => (Array.isArray(v) ? v[0] : v);
  return <SharedThread token={token} preview={one(query.preview) === '1'} forkNow={one(query.fork) === '1'} />;
}
