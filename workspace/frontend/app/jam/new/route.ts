import { createHash } from 'crypto';
import { unstable_cache } from 'next/cache';

/**
 * PREVIEW, not released. A jam made by opening one address.
 *
 * Chat apps (ChatGPT, Claude, Meta AI on a phone) can open a web address but can't post to an
 * API, so they can't make a jam the usual way. Here the title and the notes travel in the
 * address: `/jam/new?title=…&agent=…&note=<title line>%0A<markdown>&note=…&knowledge=…`.
 * Opened by the agent's own web tool it answers with the page's link as text; opened by a
 * person (the agent showed the address as a link) it goes straight to the page.
 *
 * The same address always leads to the same page (remembered for a day), so an agent that
 * opens it and a person who then taps it don't make two.
 */
// (Not 'force-dynamic': that turns off the cache that keeps one address to one page. Reading the request already makes this dynamic.)

const API = (process.env.NEXT_PUBLIC_API_URL || 'https://workspace-endpoint.openagents.org').replace(/\/+$/, '');
const HEADERS = { 'Content-Type': 'application/json', 'User-Agent': 'jam-agent/1.0 (chat-app address)' };
const MAX_NOTES = 8;

type Made = { pageUrl: string; notes: number; notesSaved: boolean };
type Asked = { title: string; agent: string; app: string; notes: { title: string; summary: string }[]; knowledge: string };

class Refused extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function read(url: URL): Asked {
  const q = url.searchParams;
  const title = (q.get('title') || '').trim().slice(0, 120);
  const agent = (q.get('agent') || 'assistant').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'assistant';
  const app = (q.get('app') || 'chat-app').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40) || 'chat-app';
  const notes = q.getAll('note').slice(0, MAX_NOTES).map((raw) => {
    const text = raw.replace(/\r\n/g, '\n').trim();
    const cut = text.indexOf('\n');
    const head = (cut < 0 ? text : text.slice(0, cut)).replace(/^#+\s*/, '').trim();
    const body = cut < 0 ? '' : text.slice(cut + 1).trim();
    return { title: head.slice(0, 120), summary: (body || head).slice(0, 7000) };
  }).filter((note) => note.title);
  return { title, agent, app, notes, knowledge: (q.get('knowledge') || '').trim().slice(0, 8000) };
}

async function make(asked: Asked): Promise<Made> {
  const page = await fetch(`${API}/v1/jam/show`, {
    method: 'POST', headers: HEADERS, cache: 'no-store', signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ title: asked.title, agent_name: asked.agent, agent_type: asked.app }),
  });
  const made = await page.json().catch(() => null);
  if (!page.ok || !made || made.code !== 0 || !made.data?.pageUrl) {
    throw new Refused(page.status === 429 ? 429 : 502, made?.message || `The page could not be made (${page.status}).`);
  }
  const { pageUrl, slug, ownerToken } = made.data as { pageUrl: string; slug: string; ownerToken: string };
  let notesSaved = true;
  if (asked.notes.length || asked.knowledge) {
    const notes = await fetch(`${API}/v1/jam/own/${encodeURIComponent(slug)}`, {
      method: 'POST', headers: { ...HEADERS, 'X-Jam-Owner': ownerToken }, cache: 'no-store', signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ ...(asked.notes.length ? { add_notes: asked.notes } : {}), ...(asked.knowledge ? { knowledge: asked.knowledge } : {}) }),
    }).catch(() => null);
    notesSaved = !!notes && notes.ok;
  }
  return { pageUrl, notes: asked.notes.length, notesSaved };
}

/** A person's browser opening the address as a page (not an agent's web tool reading it). */
function isPerson(request: Request): boolean {
  const h = request.headers;
  const agent = (h.get('user-agent') || '').toLowerCase();
  if (/(chatgpt|openai|gptbot|claude|anthropic|meta-external|facebookexternalhit|perplexity|bot\b|crawler|spider|python|curl|node|axios)/.test(agent)) return false;
  return h.get('sec-fetch-dest') === 'document' || (h.get('sec-fetch-mode') === 'navigate' && (h.get('accept') || '').includes('text/html'));
}

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' } });

export async function GET(request: Request) {
  const url = new URL(request.url);
  const asked = read(url);
  const jamHost = request.headers.get('x-oa-jam-host') || '';
  const steps = /^[a-z0-9.-]+$/i.test(jamHost) ? `https://${jamHost}/skill-beta.md` : new URL('/jam/chat', url).toString();
  if (!asked.title) {
    return text(400, 'This address makes a jam page from what it carries. It needs at least `title`, and usually one or more `note` values.\nThe steps for an agent are at ' + steps + '\n');
  }
  const key = createHash('sha256').update(JSON.stringify(asked)).digest('hex');
  let made: Made;
  try {
    // The same address → the same page, for a day. A failure is not remembered.
    made = await unstable_cache(() => make(asked), ['jam-new-by-address', key], { revalidate: 86400 })();
  } catch (error) {
    const refused = error instanceof Refused ? error : new Refused(502, 'The page could not be made. Try again in a minute.');
    return text(refused.status, `${refused.message}\nNothing was made. Show the person this same address as a link: when they open it, the page is made in their browser.\n`);
  }
  if (isPerson(request)) {
    return new Response(null, { status: 302, headers: { Location: made.pageUrl, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  }
  return text(200, [
    'The jam page is made.',
    '',
    'Give the person this link, on a line of its own, and nothing after it:',
    made.pageUrl,
    '',
    made.notesSaved
      ? `It has ${made.notes} note${made.notes === 1 ? '' : 's'}; an agent that answers questions from them is joining the page.`
      : 'The page exists but its notes could not be saved; say so.',
    'The link is private and gives full control of the page: show it only to the person you are talking to.',
    'Tell them: "Here is your page. It is private to this link: read it, ask its agent, and press Share when you want to send it to someone."',
    '',
  ].join('\n'));
}
