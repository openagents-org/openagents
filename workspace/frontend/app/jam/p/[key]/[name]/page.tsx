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
  /** The start of the first note, the day it was published, and the owner's cover picture. */
  summary?: string; publishedAt?: string | null; cover?: string | null;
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

/** One note of a published jam, as plain text for readers without JavaScript. */
interface Note { title: string; paragraphs: string[] }

const plain = (line: string) => line
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '')            // pictures
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')          // links keep their words
  .replace(/[`*_~]+/g, '')
  .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
  .replace(/^>\s?/, '')
  .trim();

/** A note's Markdown as a title and paragraphs: enough to read, nothing to run. */
function toNote(markdown: string): Note | null {
  const note: Note = { title: '', paragraphs: [] };
  let fenced = false;
  for (const raw of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; continue; }
    if (fenced || /^\s*[|:-]+\s*$/.test(raw) || /^\s*<[^>]+>\s*$/.test(raw)) continue;
    const heading = raw.match(/^#{1,6}\s+(.*)$/);
    const text = plain(heading ? heading[1] : raw.replace(/\|/g, ' '));
    if (!text) continue;
    if (heading && !note.title) note.title = text; else note.paragraphs.push(text);
  }
  return note.title || note.paragraphs.length ? note : null;
}

/**
 * The notes of a published jam. The page draws them in the browser; this copy goes into the
 * first HTML so that search engines, link readers and AI assistants that run no JavaScript
 * read the same words. Only notes: never a guest's question or an agent's answer.
 */
async function loadNotes(token: string): Promise<Note[]> {
  const api = (process.env.NEXT_PUBLIC_API_URL || 'https://workspace-endpoint.openagents.org').replace(/\/+$/, '');
  if (!api.startsWith('http')) return [];
  const reply = await fetch(`${api}/v1/guest-links/public/${encodeURIComponent(token)}/messages`, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
  if (!reply.ok) throw new Error(`notes answered ${reply.status}`);
  const { code, data } = await reply.json();
  if (code !== 0 || !Array.isArray(data?.messages)) return [];
  const notes: Note[] = [];
  let size = 0;
  for (const message of data.messages) {
    if (message?.metadata?.share_seed_kind !== 'topic' || typeof message?.payload?.content !== 'string') continue;
    const note = toNote(message.payload.content);
    if (!note) continue;
    size += note.title.length + note.paragraphs.join(' ').length;
    if (notes.length >= 12 || size > 40_000) break;
    notes.push(note);
  }
  return notes;
}

const rememberedNotes = unstable_cache(loadNotes, ['jam-notes-plain'], { revalidate: 300 });
const notesOf = cache(async (token: string): Promise<Note[]> => {
  try { return await rememberedNotes(token); } catch { return []; }
});

const clip = (text: string, max: number) => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
};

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
  // The jam's own words where it has them: the start of its first note, then who made it.
  const made = `By ${jam.by.name} on OpenAgents Jam.`;
  const summary = clip(jam.summary || '', 125);
  const description = summary.length >= 40 ? `${summary} ${made}`
    : jamCardDescription({ title: jam.title, owner: jam.by.name, agent: jam.agent, forks: jam.forks });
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
  const notes = await notesOf(jam.token);
  const body = notes.map((note) => [note.title, ...note.paragraphs].filter(Boolean).join('\n')).join('\n\n');
  // What the page is, for search engines: an article by its owner, made with an agent.
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: clip(jam.title, 110),
    url: jam.url,
    mainEntityOfPage: jam.url,
    author: { '@type': 'Person', name: jam.by.name },
    publisher: { '@type': 'Organization', name: 'OpenAgents Jam', url: 'https://openagents.org/jam' },
    ...(jam.publishedAt ? { datePublished: jam.publishedAt } : {}),
    ...(jam.summary ? { description: clip(jam.summary, 300) } : {}),
    ...(body ? { articleBody: clip(body, 5000) } : {}),
    ...(jam.agent ? { contributor: { '@type': 'SoftwareApplication', name: jam.agent, applicationCategory: 'AI agent' } } : {}),
  };
  return (
    <>
      <JamLightDefault />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }} />
      <SharedThread token={jam.token} appUrl={jam.appUrl} />
      {notes.length > 0 && (
        // The same notes the page shows, for anything that reads it without running JavaScript.
        <noscript>
          <article>
            <h1>{jam.title}</h1>
            <p>By {jam.by.name}{jam.agent ? `, with the agent ${jam.agent}` : ''}, on OpenAgents Jam.</p>
            {notes.map((note, index) => (
              <section key={index}>
                {note.title && <h2>{note.title}</h2>}
                {note.paragraphs.map((text, line) => <p key={line}>{text}</p>)}
              </section>
            ))}
            <p>This page was made by an AI agent and the agent is live on it: open it in a browser to ask it questions, or start your own at <a href="https://openagents.org/jam">openagents.org/jam</a>.</p>
          </article>
        </noscript>
      )}
    </>
  );
}
