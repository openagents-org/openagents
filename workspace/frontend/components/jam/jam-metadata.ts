import type { Metadata } from 'next';

// Where the image is fetched from by link-preview crawlers: the production site on Vercel,
// otherwise whatever Next resolves for the deployment.
const SITE = process.env.VERCEL_PROJECT_PRODUCTION_URL ? new URL(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) : undefined;

const DESCRIPTION = 'Share your agent with a link. Your team reads what it did and asks it for more.';
const IMAGE = { url: '/jam-og.png', width: 1200, height: 630, alt: 'OpenAgents Jam' };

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
