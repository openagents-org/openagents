/**
 * Client for the public, token-scoped guest thread API
 * (`/v1/guest-links/public/{token}/…`).
 *
 * A guest has no workspace account: nothing here sends workspace auth, and
 * nothing calls workspace-scoped endpoints (`/v1/events`, `/v1/workspaces/…`).
 * The only credential is the guest session secret returned when the guest
 * picks a display name, sent as `X-Guest-Session`.
 */
import { rememberJamForSignals } from './jam-signal';
import { getApiBaseUrl } from '@/lib/api-base';
import type { ONMEvent } from '@/lib/types';

export interface GuestThreadAgent {
  name: string;
  displayName: string | null;
  type: string | null;
  online: boolean;
  /** Not online yet because it was only just created: its computer is still connecting it. */
  connecting?: boolean;
  /** A page made the fast way: this is the agent's name only, until the owner adds one. */
  notAdded?: boolean;
  /** False when the owner's launcher is too old to run a guest's turn read-only. */
  acceptsGuests?: boolean;
  /** Set for an agent a guest brought: that guest's display name. */
  broughtBy?: string | null;
  /** Guest page: this guest brought it (and may remove it). */
  mine?: boolean;
  /** A cloud copy: runs at a cloud provider from the pack its owner approved, paid by whoever asks. */
  cloud?: boolean;
  /** A cloud copy's state; it answers only when `ready`. */
  copyStatus?: CopyStatus | null;
}

export type CopyStatus = 'waiting_for_pack' | 'checking' | 'ready' | 'failed' | 'off';

export interface GuestIdentity {
  id: string;
  name: string;
}

/** The artifact the owner has open for everyone (a thread file or browser session). */
export interface PinnedArtifact {
  kind: 'file' | 'browser';
  id: string;
}

export interface JamAvatars { owner?: string; guests?: Record<string, string> }

export interface GuestThreadInfo {
  /** Questions a visitor with no account may still ask here (absent: posting needs a sign-in). */
  freeQuestions?: { limit: number; left: number };
  /** Public: read-only for people who weren't already in it; they fork it to ask the agent. */
  published?: boolean;
  /** The owner allows forks (or it is published) and the agent is a ready cloud copy. */
  canFork?: boolean;
  /** Someone with no account may fork: a private copy that answers the free questions. Off: forking asks for an account. */
  freeFork?: boolean;
  forkedFrom?: { title: string | null; owner: string | null } | null;
  /** The link to copy and pass on: the short address, not the one in the address bar. */
  url?: string;
  /** A published jam's own address (/<owner>/<name> on the Jam host), and its owner's profile page. */
  publicUrl?: string;
  ownerProfileUrl?: string | null;
  /** A live jam: its agent posts by itself on this schedule. */
  live?: import('./jam-live').JamLivePublic | null;
  /** This guest may add topics and files from their own agent's session (an invite-only jam). */
  canAdd?: boolean;
  thread: { name: string; title: string | null; responseMode?: 'proactive' | 'passive' };
  workspace: { name: string };
  /** `named` is false for a jam made without a name and not claimed yet: `name` is then only a role word. */
  owner: { name: string; named?: boolean };
  /** Profile pictures of the people here, where their account has one. */
  avatars?: JamAvatars;
  agents: GuestThreadAgent[];
  expiresAt: string | null;
  canPost: boolean;
  /** `owner`: a request to the agent waits for the owner's approval. */
  approvalMode?: 'none' | 'owner' | 'off';
  /** Owner page: whether guests can post on the link (`canPost` is the viewer's own). */
  guestsCanPost?: boolean;
  /** Open for guests when they arrive (the owner's open artifact). */
  pinnedArtifact?: PinnedArtifact | null;
  /** The owner chose "don't show to guests": the jam's main artifact doesn't open by itself. */
  leadOff?: boolean;
  /** Owner page: made the fast way (files first; topics and the agent come later). */
  page?: boolean;
  /** `invited`: only invited, signed-in people get in (Google Docs' "Restricted"). */
  access?: 'link' | 'signed_in' | 'invited';
  /** Guests may bring their own agents into the jam. */
  allowGuestAgents?: boolean;
  guest: GuestIdentity | null;
}

export interface ForkResult {
  workspace: { id: string; slug: string; name: string };
  channel: { name: string; title: string | null };
}

export interface GuestMessagesPage {
  messages: ONMEvent[];
  hasMore: boolean;
}

export type GuestThreadErrorKind =
  | 'not_found' // 404 — link unknown or revoked
  | 'expired' // 410
  | 'unauthorized' // 401 — guest session missing or invalid
  | 'forbidden' // 403 — e.g. @mentioning an agent outside this thread
  | 'rate_limited' // 429
  | 'invalid' // 400/422 — e.g. a rejected display name
  | 'network'
  | 'server';

export class GuestThreadError extends Error {
  /** `data` carries the error body's `data` (e.g. `movedTo` on a 410 from the owner page). */
  constructor(public kind: GuestThreadErrorKind, message: string, public status: number | null = null, public data: unknown = null) {
    super(message);
    this.name = 'GuestThreadError';
  }
}

/** The link itself is gone: stop polling and show the matching page. */
export function isTerminalLinkError(error: unknown): error is GuestThreadError {
  return error instanceof GuestThreadError && (error.kind === 'not_found' || error.kind === 'expired');
}

export function errorKindForStatus(status: number): GuestThreadErrorKind {
  if (status === 404) return 'not_found';
  if (status === 410) return 'expired';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 422) return 'invalid';
  return 'server';
}

// ── Guest session storage ──

export function guestSessionKey(token: string): string {
  return `oa-guest-session:${token}`;
}

type SessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): SessionStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null; // storage blocked (private mode, sandboxed iframe)
  }
}

export function loadGuestSession(token: string, storage: SessionStorage | null = defaultStorage()): string | null {
  try { return storage?.getItem(guestSessionKey(token)) || null; } catch { return null; }
}

export function saveGuestSession(token: string, session: string, storage: SessionStorage | null = defaultStorage()): void {
  try { storage?.setItem(guestSessionKey(token), session); } catch { /* keep it in memory only */ }
}

export function clearGuestSession(token: string, storage: SessionStorage | null = defaultStorage()): void {
  try { storage?.removeItem(guestSessionKey(token)); } catch { /* ignore */ }
}

// ── Invite-only jams: the signed-in invitee's bearer ──

const bearers = new Map<string, () => string | null>();

/**
 * Who is signed in, for an invite-only jam's guest calls (link info,
 * messages, posting, files). Registered per link token by the guest page;
 * null clears it (an anonymous guest sends no credentials at all).
 */
export function setGuestBearer(token: string, getter: (() => string | null) | null): void {
  if (getter) bearers.set(token, getter);
  else bearers.delete(token);
}

/** Headers for a guest call: the session when there is one, the bearer when signed in. */
export function guestHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> | undefined {
  const h: Record<string, string> = { ...extra };
  const bearer = bearers.get(token)?.() || null;
  if (bearer) h.Authorization = `Bearer ${bearer}`;
  return Object.keys(h).length ? h : undefined;
}

/** Why an invite-only jam didn't open: signed out (`signin`) or not invited (`denied`, with the account's email). */
export function inviteGate(error: unknown): { kind: 'signin' } | { kind: 'denied'; email: string | null } | null {
  if (!(error instanceof GuestThreadError)) return null;
  const data = (error.data || {}) as { access?: string; email?: string };
  if (data.access !== 'invited') return null;
  if (error.status === 401) return { kind: 'signin' };
  if (error.status === 403) return { kind: 'denied', email: typeof data.email === 'string' ? data.email : null };
  return null;
}

// ── Transport ──

export interface GuestApiOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

function linkUrl(token: string, path = '', baseUrl = getApiBaseUrl()): string {
  return `${baseUrl}/v1/guest-links/public/${encodeURIComponent(token)}${path}`;
}

export async function request<T>(url: string, init: RequestInit, options: GuestApiOptions = {}): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    // `credentials: 'omit'`: a guest page must never ride on a workspace
    // cookie the browser happens to hold for the API origin.
    res = await fetchImpl(url, { ...init, credentials: 'omit' });
  } catch {
    throw new GuestThreadError('network', 'Network error');
  }
  let body: { code?: number; message?: string; data?: T } | null = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    throw new GuestThreadError(errorKindForStatus(res.status), body?.message || `HTTP ${res.status}`, res.status, body?.data ?? null);
  }
  if (!body || (body.code !== undefined && body.code !== 0)) {
    throw new GuestThreadError('server', body?.message || 'Unexpected response', res.status);
  }
  return body.data as T;
}

export function fetchThreadLink(token: string, session: string | null, options: GuestApiOptions = {}): Promise<GuestThreadInfo> {
  rememberJamForSignals({ token, headers: guestHeaders(token) ?? {} });
  return request<GuestThreadInfo>(linkUrl(token, '', options.baseUrl), {
    method: 'GET',
    headers: guestHeaders(token, session ? { 'X-Guest-Session': session } : {}),
  }, options);
}

export function joinAsGuest(token: string, name: string, options: GuestApiOptions = {}): Promise<{ guest: GuestIdentity; session: string }> {
  return request(linkUrl(token, '/guests', options.baseUrl), {
    method: 'POST',
    headers: guestHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name }),
  }, options);
}

export function fetchGuestMessages(token: string, after?: string | null, options: GuestApiOptions & { limit?: number } = {}): Promise<GuestMessagesPage> {
  const params = new URLSearchParams({ limit: String(options.limit ?? 100) });
  if (after) params.set('after', after);
  return request<GuestMessagesPage>(linkUrl(token, `/messages?${params}`, options.baseUrl), { method: 'GET', headers: guestHeaders(token) }, options);
}

/** Messages older than `before` (ascending), for "Load earlier messages". */
export function fetchEarlierGuestMessages(token: string, before: string, options: GuestApiOptions & { limit?: number } = {}): Promise<GuestMessagesPage> {
  const params = new URLSearchParams({ limit: String(options.limit ?? 100), before });
  return request<GuestMessagesPage>(linkUrl(token, `/messages?${params}`, options.baseUrl), { method: 'GET', headers: guestHeaders(token) }, options);
}

/** Post as the guest: with their session, or (invite-only jams) just the signed-in bearer. */
export function postGuestMessage(token: string, session: string | null, content: string, idempotencyKey: string, options: GuestApiOptions = {}): Promise<ONMEvent> {
  return request<ONMEvent>(linkUrl(token, '/messages', options.baseUrl), {
    method: 'POST',
    headers: guestHeaders(token, { 'Content-Type': 'application/json', ...(session ? { 'X-Guest-Session': session } : {}) }),
    body: JSON.stringify({ content, idempotency_key: idempotencyKey }),
  }, options);
}

/** Take back the guest's own request while it waits in the agent's queue. */
export function cancelGuestQueued(token: string, session: string | null, queueId: string, options: GuestApiOptions = {}): Promise<unknown> {
  return request(linkUrl(token, `/queue/${encodeURIComponent(queueId)}/cancel`, options.baseUrl), {
    method: 'POST',
    headers: guestHeaders(token, session ? { 'X-Guest-Session': session } : {}),
  }, options);
}

/**
 * A signed-in guest copies the conversation into their own workspace
 * (`target`) or a new one (omitted). The account's bearer, no guest session.
 */
export function forkSharedThread(token: string, idToken: string, target?: string | null, options: GuestApiOptions = {}): Promise<ForkResult> {
  return request<ForkResult>(linkUrl(token, '/fork', options.baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify(target ? { target } : {}),
  }, options);
}

// ── Agents guests bring ──

/** A jam agent just added, and how to connect it (the token is shown once). */
export interface AddedAgent {
  agent: { name: string; type: string; broughtBy: string | null; mine?: boolean };
  token?: string;
  commands: string[];
}

/** A guest brings their own agent (their session, or the bearer in invite-only jams). */
export function bringGuestAgent(token: string, session: string | null, agent: { name: string; type: string }, options: GuestApiOptions = {}): Promise<AddedAgent> {
  return request<AddedAgent>(linkUrl(token, '/agents', options.baseUrl), {
    method: 'POST',
    headers: guestHeaders(token, { 'Content-Type': 'application/json', ...(session ? { 'X-Guest-Session': session } : {}) }),
    body: JSON.stringify(agent),
  }, options);
}

/** Change the name the guest's own agent is shown under ('' goes back to its own name). */
export function renameGuestAgent(token: string, session: string | null, name: string, displayName: string, options: GuestApiOptions = {}): Promise<{ name: string; displayName: string }> {
  return request(linkUrl(token, `/agents/${encodeURIComponent(name)}`, options.baseUrl), {
    method: 'PATCH',
    headers: guestHeaders(token, { 'Content-Type': 'application/json', ...(session ? { 'X-Guest-Session': session } : {}) }),
    body: JSON.stringify({ display_name: displayName }),
  }, options);
}

export function removeGuestAgent(token: string, session: string | null, name: string, options: GuestApiOptions = {}): Promise<unknown> {
  return request(linkUrl(token, `/agents/${encodeURIComponent(name)}`, options.baseUrl), {
    method: 'DELETE',
    headers: guestHeaders(token, session ? { 'X-Guest-Session': session } : {}),
  }, options);
}


/** The sentence an invited guest pastes into their own agent to add to this jam (an hour). */
export function requestGuestAddCode(token: string, session: string | null, options: GuestApiOptions = {}): Promise<{ sentence: string; url: string; expiresInSeconds: number }> {
  return request(linkUrl(token, '/add-code', options.baseUrl), { method: 'POST', headers: guestHeaders(token, session ? { 'X-Guest-Session': session } : {}) }, options);
}
