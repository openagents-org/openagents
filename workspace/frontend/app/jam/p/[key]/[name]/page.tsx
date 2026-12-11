import { JamLightDefault } from '@/components/jam/jam-theme';
import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { SharedThread } from '@/components/guest-thread/shared-thread';
import { JAM_ICONS } from '@/components/jam/jam-logo';
import { JAM_PREVIEW, jamCardDescription } from '@/components/jam/jam-metadata';

/** What `/v1/jam/public/at/<owner>/<name>` says about a published jam. */
interface PublishedJam {
  token: string; url: string; appUrl: string; moved: boolean;
  title: string; agent: string; forks: number; by: { name: string };
}

const SITE = process.env.VERCEL_PROJECT_PRODUCTION_URL ? new URL(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) : undefined;

/** The published jam at this address, null when there is none, 'down' when the API didn't answer. */
const find = cache(async (key: string, name: string): Promise<PublishedJam | null | 'down'> => {
  const api = (process.env.NEXT_PUBLIC_API_URL || 'https://workspace-endpoint.openagents.org').replace(/\/+$/, '');
  if (!api.startsWith('http')) return null;
  try {
    const reply = await fetch(`${api}/v1/jam/public/at/${encodeURIComponent(key)}/${encodeURIComponent(name)}`, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    if (reply.status === 404) return null;
    if (!reply.ok) return 'down';
    const { code, data } = await reply.json();
    return code === 0 && data && typeof data.token === 'string' ? data as PublishedJam : null;
  } catch {
    return 'down';
  }
});

type Params = { params: Promise<{ key: string; name: string }> };
const parts = async ({ params }: Params) => {
  const { key, name } = await params;
  return [decodeURIComponent(key).toLowerCase(), decodeURIComponent(name).toLowerCase()] as const;
};

// A published jam at its own address: /<owner>/<name> on the Jam host, which shows this page.
// Its preview carries the title, the agent and the owner. Kept out of search results for now.
export async function generateMetadata(props: Params): Promise<Metadata> {
  const [key, name] = await parts(props);
  const jam = await find(key, name);
  const base: Metadata = { title: 'OpenAgents Jam', referrer: 'no-referrer', robots: { index: false, follow: false }, icons: JAM_ICONS, ...JAM_PREVIEW };
  if (!jam || jam === 'down') return base;
  const title = `${jam.title} · ${jam.by.name} on OpenAgents Jam`;
  const description = jamCardDescription({ title: jam.title, owner: jam.by.name, agent: jam.agent, forks: jam.forks });
  const image = { url: `/jam/og/${encodeURIComponent(jam.token)}`, width: 1200, height: 630, alt: title };
  return {
    ...base,
    ...(SITE ? { metadataBase: SITE } : {}),
    title,
    description,
    alternates: { canonical: jam.url },
    openGraph: { type: 'article', siteName: 'OpenAgents Jam', url: jam.url, title, description, images: [image] },
    twitter: { card: 'summary_large_image', title, description, images: [image.url] },
  };
}

export default async function PublishedJamPage(props: Params) {
  const [key, name] = await parts(props);
  const jam = await find(key, name);
  if (jam === 'down') throw new Error('The jam could not be loaded.');
  if (!jam) notFound();
  // Opened under an earlier profile name or jam name: on to the address it has now.
  if (jam.moved) redirect(jam.url);
  return <><JamLightDefault /><SharedThread token={jam.token} appUrl={jam.appUrl} /></>;
}
