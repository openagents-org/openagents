import type { Metadata } from 'next';

// Where the image is fetched from by link-preview crawlers: the production site on Vercel,
// otherwise whatever Next resolves for the deployment.
const SITE = process.env.VERCEL_PROJECT_PRODUCTION_URL ? new URL(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) : undefined;

const DESCRIPTION = 'What an AI agent made, on a page, with the agent live on it to answer your questions.';
// `?v`: chat apps keep a link's image by its address, so a redrawn image needs a new one.
const IMAGE = { url: '/jam-og.png?v=2', width: 1200, height: 630, alt: 'OpenAgents Jam' };

/**
 * What a pasted Jam link looks like in a chat or a post. The same for every jam: a guest link's
 * page never puts the conversation's title or content into its preview.
 */
export const JAM_PREVIEW: Metadata = {
  ...(SITE ? { metadataBase: SITE } : {}),
  description: DESCRIPTION,
  openGraph: { type: 'website', siteName: 'OpenAgents Jam', title: 'OpenAgents Jam', description: DESCRIPTION, images: [IMAGE] },
  twitter: { card: 'summary_large_image', title: 'OpenAgents Jam', description: DESCRIPTION, images: [IMAGE.url] },
};

/** What a published jam's link preview shows (`/v1/guest-links/public/<token>/card`). */
/** `cover`: the owner's own picture, which replaces the card drawn from the title. */
export interface JamCard { title: string; owner: string; agent: string; forks: number; ownerAvatar?: string; cover?: string }

/**
 * The public card of a published jam, or null for any other jam (and when the API doesn't
 * answer in time: a preview is never worth holding the page for).
 */
export async function fetchJamCard(token: string, options: { avatar?: boolean } = {}): Promise<JamCard | null> {
  const api = (process.env.NEXT_PUBLIC_API_URL || 'https://workspace-endpoint.openagents.org').replace(/\/+$/, '');
  if (!api.startsWith('http')) return null;
  try {
    const reply = await fetch(`${api}/v1/guest-links/public/${encodeURIComponent(token)}/card${options.avatar ? '?avatar=true' : ''}`,
      { signal: AbortSignal.timeout(2500), next: { revalidate: 30 } });
    if (!reply.ok) return null;
    const { code, data } = await reply.json();
    return code === 0 && data && typeof data.title === 'string' ? data as JamCard : null;
  } catch {
    return null;
  }
}

/** "Fork it and ask it yourself": the line under a published jam's title in a preview. */
export function jamCardDescription(card: JamCard): string {
  const agent = card.agent || 'an agent';
  return `${agent}, shared by ${card.owner} on OpenAgents Jam. Read what it did, then fork it and ask it yourself.`;
}

/**
 * The preview of one jam's page. A published jam shows its title, agent and owner, with a card
 * image drawn for it; every other jam keeps the one preview all jams share.
 */
export async function jamPagePreview(token: string, imagePath: string): Promise<Metadata> {
  const card = await fetchJamCard(token);
  if (!card) return JAM_PREVIEW;
  const title = `${card.title} · ${card.owner} on OpenAgents Jam`;
  const description = jamCardDescription(card);
  const image = { url: card.cover || imagePath, width: 1200, height: 630, alt: title };
  return {
    ...(SITE ? { metadataBase: SITE } : {}),
    title,
    description,
    openGraph: { type: 'article', siteName: 'OpenAgents Jam', title, description, images: [image] },
    twitter: { card: 'summary_large_image', title, description, images: [image.url] },
  };
}
