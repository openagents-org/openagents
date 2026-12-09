/** Forking and publishing a jam: the guest page's Fork and Report, the owner page's Publish, fork setting and list of forks. */
import { getApiBaseUrl } from './api-base';
import { request, type GuestApiOptions } from './guest-thread-api';
import { jamHeaders, type JamCredentials } from './jam-api';
import type { JamLive } from './jam-live';

/** What the owner page knows about publishing and forking (in `share` of the owner's jam). */
export interface JamPublicState {
  published?: boolean;
  allowFork?: boolean;
  /** The agent runs as a cloud copy that is ready: the jam can be published and forked. */
  cloudReady?: boolean;
  /** This jam is a fork: its agent's knowledge stays with the jam it came from. */
  sealed?: boolean;
  forkedFrom?: { title: string | null; owner: string | null } | null;
  forks?: number;
  /** While published (and the owner has an account): the public address and its parts. */
  publicUrl?: string;
  publicName?: string;
  ownerKey?: string;
  /** The owner chose a profile name, so the address reads /<name>/… and not /~<random>/…. */
  hasHandle?: boolean;
  /** Scheduled posts as the owner set them (a live jam); null when never set. */
  live?: JamLive | null;
}

export interface JamForkEntry { id: string; owner: string | null; at: string | null; status: string; revoked: boolean }

const base = (options: GuestApiOptions) => options.baseUrl ?? getApiBaseUrl();
const q = (creds: JamCredentials) => new URLSearchParams({ network: creds.slug }).toString();

/** A signed-in guest forks the jam behind this link. Resolves to their new jam's owner page. */
export function forkJam(token: string, idToken: string, options: GuestApiOptions = {}): Promise<{ ownerUrl: string; guestUrl: string; slug?: string }> {
  return request(`${base(options)}/v1/guest-links/public/${encodeURIComponent(token)}/fork-jam`, { method: 'POST', headers: { Authorization: `Bearer ${idToken}` } }, options);
}

export function reportJam(token: string, reason: string, idToken?: string | null, options: GuestApiOptions = {}): Promise<unknown> {
  return request(`${base(options)}/v1/guest-links/public/${encodeURIComponent(token)}/report`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) }, body: JSON.stringify({ reason }),
  }, options);
}

export function setAllowFork(creds: JamCredentials, on: boolean, options: GuestApiOptions = {}): Promise<JamPublicState> {
  return request(`${base(options)}/v1/jam/fork-setting?${q(creds)}`, { method: 'PUT', headers: jamHeaders(creds, null, true), body: JSON.stringify({ on }) }, options);
}

/** `ignore`: findings of our own safety check the owner marked "not a secret" (publishing only). */
export function publishJam(creds: JamCredentials, on: boolean, options: GuestApiOptions & { ignore?: string[] } = {}): Promise<JamPublicState> {
  return request(`${base(options)}/v1/jam/publish?${q(creds)}`, { method: 'POST', headers: jamHeaders(creds, null, true),
    body: JSON.stringify({ on, ...(options.ignore?.length ? { ignore: options.ignore } : {}) }) }, options);
}

/** The owner picks the last part of the published jam's address. The old one keeps forwarding. */
export function setPublicName(creds: JamCredentials, name: string, options: GuestApiOptions = {}): Promise<JamPublicState> {
  return request(`${base(options)}/v1/jam/public/name?${q(creds)}`, { method: 'PUT', headers: jamHeaders(creds, null, true), body: JSON.stringify({ name }) }, options);
}

export type JamResponseMode = 'proactive' | 'passive';

/** Whether the jam's agent answers every question ("proactive") or only an @mention ("passive"). */
export async function setResponseMode(creds: JamCredentials, mode: JamResponseMode, options: GuestApiOptions = {}): Promise<JamResponseMode> {
  const data = await request<{ responseMode: JamResponseMode }>(`${base(options)}/v1/jam/response-mode?${q(creds)}`,
    { method: 'PUT', headers: jamHeaders(creds, null, true), body: JSON.stringify({ mode }) }, options);
  return data.responseMode;
}

export async function fetchForks(creds: JamCredentials, options: GuestApiOptions = {}): Promise<JamForkEntry[]> {
  const data = await request<{ forks: JamForkEntry[] }>(`${base(options)}/v1/jam/forks?${q(creds)}`, { method: 'GET', headers: jamHeaders(creds) }, options);
  return data.forks ?? [];
}

export async function revokeFork(creds: JamCredentials, id: string, revoked: boolean, options: GuestApiOptions = {}): Promise<JamForkEntry[]> {
  const data = await request<{ forks: JamForkEntry[] }>(`${base(options)}/v1/jam/forks/${encodeURIComponent(id)}?${q(creds)}`, {
    method: 'POST', headers: jamHeaders(creds, null, true), body: JSON.stringify({ revoked }),
  }, options);
  return data.forks ?? [];
}

const ASK_KEY = 'oa-jam-ask:';

/** A message typed in a published jam, kept for the fork it is meant for: its owner page sends it once the agent is ready. */
export function keepAskFor(slug: string, text: string) {
  try { window.sessionStorage.setItem(ASK_KEY + slug, text); } catch { /* private mode: they type it again */ }
}

export function askKeptFor(slug: string): string | null {
  try { return window.sessionStorage.getItem(ASK_KEY + slug); } catch { return null; }
}

export function dropAskFor(slug: string) {
  try { window.sessionStorage.removeItem(ASK_KEY + slug); } catch { /* nothing kept */ }
}

/** Where a new jam's owner page opens in this app, from the address the server gives. */
export function ownerPathOf(ownerUrl: string): string {
  try {
    const url = new URL(ownerUrl);
    const path = url.pathname.startsWith('/jam/') ? url.pathname : `/jam${url.pathname}`;
    return `${path}${url.search}`;
  } catch { return ownerUrl; }
}
