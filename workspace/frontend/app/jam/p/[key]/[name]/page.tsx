import { JamLightDefault } from '@/components/jam/jam-theme';
import { cache } from 'react';
import { unstable_cache } from 'next/cache';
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

/** Thrown inside the remembered lookup so that "no jam here" is never remembered. */
class NoSuchJam extends Error {}

async function lookUp(key: string, name: string): Promise<PublishedJam> {
  const api = (process.env.NEXT_PUBLIC_API_URL || 'https://workspace-endpoint.openagents.org').replace(/\/+$/, '');
  if (!api.startsWith('http')) throw new NoSuchJam();
  const reply = await fetch(`${api}/v1/jam/public/at/${encodeURIComponent(key)}/${encodeURIComponent(name)}`, { cache: 'no-store', signal: AbortSignal.timeout(4000) });
  if (reply.status === 404) throw new NoSuchJam();
  if (!reply.ok) throw new Error(`jam lookup answered ${reply.status}`);
  const { code, data } = await reply.json();
  if (code !== 0 || !data || typeof data.token !== 'string') throw new NoSuchJam();
  return data as PublishedJam;
}

// Which jam an address shows changes rarely, and this lookup stands before the first byte of
// the page: remember the answer for a minute. A slow or failing API then costs nothing (the
// last answer is shown while a fresh one is fetched), where it used to hold the page for
// seconds or end in an error page. A rename or unpublish shows up within about a minute.
const remembered = unstable_cache(lookUp, ['jam-at-address'], { revalidate: 60 });

/** The published jam at this address, null when there is none, 'down' when the API didn't answer. */
const find = cache(async (key: string, name: string): Promise<PublishedJam | null | 'down'> => {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await remembered(key, name);
    } catch (error) {
      if (error instanceof NoSuchJam) return null;
    }
  }
  return 'down';
});

type Params = { params: Promise<{ key: string; name: string }> };
const parts = async ({ params }: Params) => {
  const { key, name } = await params;
  return [decodeURIComponent(key).toLowerCase(), decodeURIComponent(name).toLowerCase()] as const;
};

// A published jam at its own address: /<owner>/<name> on the Jam host, which shows this page.
// Its preview carries the title, the agent and the owner. Search engines may list it: the owner
// published it. An address with no jam behind it, and every unpublished jam, stays out.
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
    robots: { index: true, follow: true },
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
