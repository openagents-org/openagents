/**
 * Client for the owner page of an OpenAgents Jam workspace
 * (`/jam/own/<slug>?token=…`): the jam, its messages, the guest link and
 * keeping the conversation. Every jam call sends the owner link's workspace
 * token as `X-Workspace-Token`; keeping it also sends the signed-in account's
 * bearer.
 */
import { rememberJamForSignals } from './jam-signal';
import { getApiBaseUrl } from '@/lib/api-base';
import type { ONMEvent } from '@/lib/types';
import type { GuestLink, GuestLinksClient, ThreadGuestRecord } from '@/lib/guest-links';
import { GuestThreadError, request, type AddedAgent, type CopyStatus, type GuestApiOptions, type GuestMessagesPage, type GuestThreadAgent, type GuestThreadInfo, type PinnedArtifact, type JamAvatars } from '@/lib/guest-thread-api';

export interface MovedTo {
  slug: string;
  channel: string;
}

export interface ShareJam {
  workspace: { id: string; slug: string; name: string };
  /** `responseMode`: "proactive" (the agent answers a question without an @mention) or "passive" (only an @mention). */
  thread: { name: string; title: string | null; responseMode?: 'proactive' | 'passive' };
  /** `named` is false for a jam made without a name and not claimed yet: `name` is then only a role word. */
  owner: { name: string; named?: boolean };
  avatars?: JamAvatars;
  agents: GuestThreadAgent[];
  link: GuestLink | null;
  /** `claimed`: saved to someone's jams; `keptAsWorkspace`: made a full workspace. */
  share: { claimed: boolean; movedTo: MovedTo | null; keptAsWorkspace?: boolean } & import('./jam-fork').JamPublicState;
  pinnedArtifact?: PinnedArtifact | null;
  leadOff?: boolean;
  /** A page made the fast way, and what the safety check found in its files so far. */
  page?: { safety: PageSafetyEntry[]; held?: boolean; expiresAt?: string | null };
  /** An unclaimed jam with a cloud agent: the questions its owner may still ask with no account. */
  freeQuestions?: { limit: number; left: number };
  /** `npx -y <launcher>`: the owner's "How to start" runs `up` then `start <agent>` with it. */
  launcherCommand?: string;
}

/**
 * How the owner page authenticates: the owner link's workspace token, the
 * signed-in owner's bearer, or both. `idToken` may be a getter so a refreshed
 * sign-in token doesn't change the credentials' identity (and restart polling).
 */
export interface JamCredentials {
  slug: string;
  token?: string | null;
  idToken?: string | null | (() => string | null);
}

function bearerOf(creds: { idToken?: JamCredentials['idToken'] }): string | null {
  const value = typeof creds.idToken === 'function' ? creds.idToken() : creds.idToken;
  return value || null;
}

/** A workspace the signed-in account can open (subset of `GET /v1/workspaces`). */
export interface MyWorkspace {
  workspaceId: string;
  slug: string;
  name: string;
}

export interface ImportResult {
  workspace: { id: string; slug: string; name: string };
  channel: { name: string; title: string | null };
}

export interface PageSafetyEntry {
  file: string;
  findings: { type?: string | null; kind?: string | null; masked?: string | null; secret: boolean }[];
}

/** The jam in the shape the shared thread view renders. */
export function jamToThreadInfo(jam: ShareJam): GuestThreadInfo {
  return {
    thread: jam.thread,
    workspace: { name: jam.workspace.name },
    owner: jam.owner,
    avatars: jam.avatars,
    agents: jam.agents || [],
    expiresAt: jam.link?.expiresAt ?? null,
    canPost: true,
    approvalMode: jam.link?.approvalMode ?? 'none',
    guestsCanPost: jam.link?.canPost ?? true,
    pinnedArtifact: jam.pinnedArtifact ?? null,
    leadOff: !!jam.leadOff,
    ...(jam.page ? { page: true } : {}),
    ...(jam.freeQuestions ? { freeQuestions: jam.freeQuestions } : {}),
    allowGuestAgents: jam.link?.allowGuestAgents ?? false,
    guest: null,
  };
}

/** `movedTo` from a 410 body (or a jam), when it's well formed. */
export function movedToOf(data: unknown): MovedTo | null {
  const moved = (data as { movedTo?: Partial<MovedTo> } | null)?.movedTo;
  if (!moved || typeof moved.slug !== 'string' || typeof moved.channel !== 'string' || !moved.slug || !moved.channel) return null;
  return { slug: moved.slug, channel: moved.channel };
}

/** Full-workspace URL of a thread. */
export function threadPath(slug: string, channel: string): string {
  return `/${encodeURIComponent(slug)}/threads/${encodeURIComponent(channel)}`;
}

function url(path: string, options: GuestApiOptions): string {
  return `${options.baseUrl ?? getApiBaseUrl()}${path}`;
}

/** Jam request headers: the owner token when present, and the bearer (given or from the credentials). */
/**
 * Headers for the owner's calls. The owner link's token is the jam's full credential, so
 * with it the sign-in is left out: the server treats a presented identity as authoritative,
 * and a signed-in person who hasn't saved this jam yet isn't a member of it, which would
 * turn every owner call into a 403. The sign-in goes along only where a person is the point
 * (`idToken` given: save, move; `withPerson`: keep as workspace) or when there is no token
 * (a saved jam opened from My jams).
 */
export function jamHeaders(creds: { token?: string | null; idToken?: JamCredentials['idToken'] }, idToken?: string | null, json = false, withPerson = false): Record<string, string> {
  const h: Record<string, string> = {};
  if (json) h['Content-Type'] = 'application/json';
  if (creds.token) h['X-Workspace-Token'] = creds.token;
  const bearer = idToken || ((!creds.token || withPerson) ? bearerOf(creds) : null);
  if (bearer) h.Authorization = `Bearer ${bearer}`;
  return h;
}

function q(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

// ── Jam ──

export function fetchJam(creds: JamCredentials, options: GuestApiOptions = {}): Promise<ShareJam> {
  rememberJamForSignals({ network: creds.slug, headers: jamHeaders(creds) });
  return request<ShareJam>(url(`/v1/guest-links/jam?${q({ network: creds.slug })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
}

export function fetchJamMessages(creds: JamCredentials, after?: string | null, options: GuestApiOptions & { limit?: number } = {}): Promise<GuestMessagesPage> {
  const params: Record<string, string> = { network: creds.slug, limit: String(options.limit ?? 100) };
  if (after) params.after = after;
  return request<GuestMessagesPage>(url(`/v1/guest-links/jam/messages?${q(params)}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
}

export function fetchEarlierJamMessages(creds: JamCredentials, before: string, options: GuestApiOptions & { limit?: number } = {}): Promise<GuestMessagesPage> {
  const params = { network: creds.slug, limit: String(options.limit ?? 100), before };
  return request<GuestMessagesPage>(url(`/v1/guest-links/jam/messages?${q(params)}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
}

export function postJamMessage(creds: JamCredentials, content: string, idempotencyKey: string, options: GuestApiOptions = {}): Promise<ONMEvent> {
  return request<ONMEvent>(url(`/v1/guest-links/jam/messages?${q({ network: creds.slug })}`, options), {
    method: 'POST',
    // With the sign-in: a cloud copy charges the account that asks, and the owner link names none.
    headers: jamHeaders(creds, null, true, true),
    body: JSON.stringify({ content, idempotency_key: idempotencyKey }),
  }, options);
}

/** Take back the owner's own request while it waits in the agent's queue. */
export function cancelJamQueued(creds: JamCredentials, queueId: string, options: GuestApiOptions = {}): Promise<unknown> {
  return request(url(`/v1/guest-links/jam/queue/${encodeURIComponent(queueId)}/cancel?${q({ network: creds.slug })}`, options), {
    method: 'POST', headers: jamHeaders(creds),
  }, options);
}

// ── Guest link (owner token) ──

export function jamGuestLinksClient(creds: JamCredentials, options: GuestApiOptions = {}): GuestLinksClient {
  const linkPath = (id: string) => `/v1/guest-links/${encodeURIComponent(id)}?${q({ network: creds.slug })}`;
  return {
    async list(channel) {
      const data = await request<{ links?: GuestLink[] }>(url(`/v1/guest-links?${q({ network: creds.slug, channel })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
      return data?.links || [];
    },
    async create(channel, expiresAt) {
      const data = await request<{ link: GuestLink }>(url('/v1/guest-links', options), {
        method: 'POST', headers: jamHeaders(creds, null, true), body: JSON.stringify({ network: creds.slug, channel, expires_at: expiresAt }),
      }, options);
      return data.link;
    },
    async updateExpiry(id, expiresAt) {
      const data = await request<{ link: GuestLink }>(url(linkPath(id), options), {
        method: 'PATCH', headers: jamHeaders(creds, null, true), body: JSON.stringify({ expires_at: expiresAt }),
      }, options);
      return data.link;
    },
    async revoke(id) {
      const data = await request<{ link: GuestLink }>(url(linkPath(id), options), { method: 'DELETE', headers: jamHeaders(creds) }, options);
      return data.link;
    },
    async updateCanPost(id, canPost) {
      const data = await request<{ link: GuestLink }>(url(linkPath(id), options), {
        method: 'PATCH', headers: jamHeaders(creds, null, true), body: JSON.stringify({ can_post: canPost }),
      }, options);
      return data.link;
    },
    async listGuests() {
      const data = await request<{ guests?: ThreadGuestRecord[] }>(url(`/v1/guest-links/jam/guests?${q({ network: creds.slug })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
      return data?.guests || [];
    },
    async removeGuest(_channel, guestId) {
      const data = await request<{ guest: ThreadGuestRecord }>(url(`/v1/guest-links/jam/guests/${encodeURIComponent(guestId)}?${q({ network: creds.slug })}`, options), { method: 'DELETE', headers: jamHeaders(creds) }, options);
      return data.guest;
    },
    async updateAllowGuestAgents(id, allow) {
      const data = await request<{ link: GuestLink }>(url(linkPath(id), options), {
        method: 'PATCH', headers: jamHeaders(creds, null, true), body: JSON.stringify({ allow_guest_agents: allow }),
      }, options);
      return data.link;
    },
    async updateAccess(id, access) {
      const data = await request<{ link: GuestLink }>(url(linkPath(id), options), {
        method: 'PATCH', headers: jamHeaders(creds, null, true), body: JSON.stringify({ access }),
      }, options);
      return data.link;
    },
    async addInvites(id, emails) {
      const data = await request<{ link: GuestLink; added?: string[] }>(url(`/v1/guest-links/${encodeURIComponent(id)}/invites?${q({ network: creds.slug })}`, options), {
        method: 'POST', headers: jamHeaders(creds, null, true), body: JSON.stringify({ emails }),
      }, options);
      return { link: data.link, added: data.added || [] };
    },
    async removeInvite(id, email) {
      const data = await request<{ link: GuestLink }>(url(`/v1/guest-links/${encodeURIComponent(id)}/invites?${q({ network: creds.slug, email })}`, options), {
        method: 'DELETE', headers: jamHeaders(creds),
      }, options);
      return data.link;
    },
    async updateApprovalMode(id, mode) {
      const data = await request<{ link: GuestLink }>(url(linkPath(id), options), {
        method: 'PATCH', headers: jamHeaders(creds, null, true), body: JSON.stringify({ approval_mode: mode }),
      }, options);
      return data.link;
    },
  };
}

// ── Agents in the jam ──

/** The owner adds another agent of theirs to the jam. */
export function addJamAgent(creds: JamCredentials, agent: { name: string; type: string }, options: GuestApiOptions = {}): Promise<AddedAgent> {
  return request<AddedAgent>(url(`/v1/guest-links/jam/agents?${q({ network: creds.slug })}`, options), {
    method: 'POST', headers: jamHeaders(creds, null, true), body: JSON.stringify(agent),
  }, options);
}

/** The owner removes an agent (not the one the jam was shared for). */
export function removeJamAgent(creds: JamCredentials, name: string, options: GuestApiOptions = {}): Promise<unknown> {
  return request(url(`/v1/guest-links/jam/agents/${encodeURIComponent(name)}?${q({ network: creds.slug })}`, options), {
    method: 'DELETE', headers: jamHeaders(creds),
  }, options);
}

// ── Cloud copy ──

/** What a sealed pack holds (shown to the owner). */
export interface JamPackManifest {
  instructions_chars: number;
  knowledge_chars: number;
  excerpts: number;
  skills: string[];
  files: { name: string; bytes: number }[];
  bytes: number;
  missing?: { missingFiles: string[]; missingSkills: string[] };
}

/** The jam's cloud copy as its owner sees it. */
export interface JamCopy {
  id: string;
  status: CopyStatus;
  error: string | null;
  /** The readiness check couldn't reach the cloud service and is being tried again by itself. */
  retrying?: boolean;
  provider: string;
  agentName: string;
  packVersion: number | null;
  pack: JamPackManifest | null;
  /** While the pack is still being handed over (or after a failure): what is missing. */
  progress: { missingFiles: string[]; missingSkills: string[]; knowledge: boolean; wantsKnowledge: boolean } | null;
  selected: { files: string[]; skills: string[]; knowledge: boolean };
  hasSavedFiles: boolean;
  /** Requests whose reply or files carried a copy of what the copy was given, and were withheld. */
  blockedAttempts?: { count: number; by: string[]; lastAt: string | null };
}

/** The jam's cloud copy, or null when its agent runs on the owner's computer (404). */
export async function fetchJamCopy(creds: JamCredentials, options: GuestApiOptions = {}): Promise<JamCopy | null> {
  try {
    const data = await request<{ copy: JamCopy | null; mode?: 'local' | 'cloud' }>(url(`/v1/jam/copy?${q({ network: creds.slug })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
    // A local agent may have a record too (what a copy would be built from): that is not a cloud copy.
    return data?.mode === 'local' ? null : data?.copy ?? null;
  } catch (error) {
    if (error instanceof GuestThreadError && error.status === 404) return null;
    throw error;
  }
}

/** Where the jam's one agent runs, and whether this server can run it as a cloud copy. */
export interface JamAgentPlace {
  mode: 'local' | 'cloud';
  /** This server can run cloud copies. */
  available: boolean;
  /** A knowledge summary was saved at setup, so a copy starts knowing how the agent works. */
  hasKnowledge: boolean;
  /** Something is saved for this agent (older jams have nothing), so its knowledge summary can be opened. */
  saved?: boolean;
}

/** The knowledge summary saved for the jam's agent, as its owner reads it. */
export interface JamKnowledge {
  knowledge: string;
  mode: 'local' | 'cloud';
  status: JamCopy['status'];
  /** When an agent's update replaced an earlier version that is still kept (the owner can go back). */
  previousAt?: string | null;
}

export function fetchJamKnowledge(creds: JamCredentials, options: GuestApiOptions = {}): Promise<JamKnowledge> {
  return request<JamKnowledge>(url(`/v1/jam/copy/knowledge?${q({ network: creds.slug })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
}

/** Save the edited summary ('' deletes it). A cloud copy is rebuilt from it. */
export function saveJamKnowledge(creds: JamCredentials, knowledge: string, options: GuestApiOptions = {}): Promise<JamKnowledge> {
  return request<JamKnowledge>(url(`/v1/jam/copy/knowledge?${q({ network: creds.slug })}`, options), {
    method: 'PUT', headers: jamHeaders(creds, null, true), body: JSON.stringify({ knowledge }),
  }, options);
}

function toPlace(data: { copy?: (JamCopy & { hasKnowledge?: boolean }) | null; mode?: 'local' | 'cloud'; available?: boolean } | null | undefined): JamAgentPlace {
  return { mode: data?.mode ?? (data?.copy ? 'cloud' : 'local'), available: data?.available !== false, hasKnowledge: !!data?.copy?.hasKnowledge, saved: !!data?.copy };
}

export async function fetchJamAgentPlace(creds: JamCredentials, options: GuestApiOptions = {}): Promise<JamAgentPlace> {
  try {
    return toPlace(await request(url(`/v1/jam/copy?${q({ network: creds.slug })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options));
  } catch (error) {
    // An older server answers 404 for a jam without a cloud copy.
    if (error instanceof GuestThreadError && error.status === 404) return { mode: 'local', available: false, hasKnowledge: false };
    throw error;
  }
}

/** Switch where the jam's agent runs: as a cloud copy, or back on its owner's computer. */
export async function moveJamAgent(creds: JamCredentials, to: 'cloud' | 'local', options: GuestApiOptions = {}): Promise<JamAgentPlace> {
  const data = await request<{ copy: JamCopy | null; mode: 'local' | 'cloud' }>(url(`/v1/jam/copy/move?${q({ network: creds.slug })}`, options), {
    method: 'POST', headers: jamHeaders(creds, null, true, true), body: JSON.stringify({ to }),
  }, options);
  return toPlace({ ...data, available: true });
}

/** Build the pack again and re-run the readiness check (the owner's Retry after a failure). */
export async function retryJamCopy(creds: JamCredentials, options: GuestApiOptions = {}): Promise<JamCopy> {
  const data = await request<{ copy: JamCopy }>(url(`/v1/jam/copy/pack/seal?${q({ network: creds.slug })}`, options), { method: 'POST', headers: jamHeaders(creds, null, true) }, options);
  return data.copy;
}

/** Switch the copy off (nobody can ask it) or back on. */
export async function setJamCopyPower(creds: JamCredentials, on: boolean, options: GuestApiOptions = {}): Promise<JamCopy> {
  const data = await request<{ copy: JamCopy }>(url(`/v1/jam/copy/power?${q({ network: creds.slug })}`, options), {
    method: 'POST', headers: jamHeaders(creds, null, true), body: JSON.stringify({ on }),
  }, options);
  return data.copy;
}

/** A person's credits for cloud copies: the free trial plus what they added. */
export interface JamCredits {
  available: boolean;
  trialMicros: number;
  balanceMicros: number;
  trialGranted: boolean;
  /** This account isn't charged. */
  free: boolean;
  /** The account's email isn't verified yet: verifying it brings the trial credits. */
  needsVerification?: boolean;
  /** The account's free questions to cloud agents, used before its credits. */
  freeQuestions?: { limit: number; left: number } | null;
  topUpUrl: string | null;
  pricesPerMillion?: Record<string, number> | null;
}

/** The signed-in person's credits. Rejects when signed out (401) or the provider can't be reached (503). */
export async function fetchJamCredits(idToken: string, options: GuestApiOptions = {}): Promise<JamCredits> {
  const data = await request<Partial<JamCredits>>(url('/v1/jam/credits', options), { method: 'GET', headers: { Authorization: `Bearer ${idToken}` } }, options);
  const amount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
  return {
    available: data?.available !== false,
    trialMicros: amount(data?.trialMicros),
    balanceMicros: amount(data?.balanceMicros),
    trialGranted: !!data?.trialGranted,
    free: !!data?.free,
    needsVerification: !!data?.needsVerification,
    freeQuestions: data?.freeQuestions && typeof data.freeQuestions.left === 'number' ? { limit: Number(data.freeQuestions.limit) || 0, left: Math.max(0, data.freeQuestions.left) } : null,
    topUpUrl: typeof data?.topUpUrl === 'string' && /^https:\/\//.test(data.topUpUrl) ? data.topUpUrl : null,
    pricesPerMillion: data?.pricesPerMillion ?? null,
  };
}

// ── What the owner can change after the jam exists ──

export interface JamDetails {
  title: string;
  /** The name the agent goes by. */
  agentName: string;
  /** The handle it was created with: its launcher and cloud copy stay connected under it. */
  agentHandle: string;
  /** The opening message ('' when there is none). */
  intro: string;
}

export function fetchJamDetails(creds: JamCredentials, options: GuestApiOptions = {}): Promise<JamDetails> {
  return request<JamDetails>(url(`/v1/guest-links/jam/details?${q({ network: creds.slug })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
}

/** The jam's owner link, for its owner: what "Update with my agent" hands to the owner's agent. */
export function fetchOwnerLink(creds: JamCredentials, options: GuestApiOptions = {}): Promise<{ ownerUrl: string; title: string }> {
  const headers = jamHeaders({ idToken: creds.idToken });
  if (creds.token) headers['X-Jam-Owner'] = creds.token;
  return request<{ ownerUrl: string; title: string }>(url(`/v1/jam/own/${encodeURIComponent(creds.slug)}/link`, options), { method: 'GET', headers }, options);
}

/** Change the title, the agent's name or the opening message; only the fields sent change. */
export function saveJamDetails(creds: JamCredentials, changes: { title?: string; agent_name?: string; intro?: string }, options: GuestApiOptions = {}): Promise<JamDetails> {
  return request<JamDetails>(url(`/v1/guest-links/jam/details?${q({ network: creds.slug })}`, options), {
    method: 'PATCH', headers: jamHeaders(creds, null, true), body: JSON.stringify(changes),
  }, options);
}

// ── The artifact open for guests ──

/** Open an artifact for guests (or close it: null). */
/** `'none'`: the owner's "don't show to guests" (nothing pinned, and nothing opens by itself). */
export async function pinJamArtifact(creds: JamCredentials, ref: PinnedArtifact | null | 'none', options: GuestApiOptions = {}): Promise<PinnedArtifact | null> {
  const data = await request<{ pinnedArtifact: PinnedArtifact | null }>(url(`/v1/guest-links/jam/pin?${q({ network: creds.slug })}`, options), {
    method: 'PUT', headers: jamHeaders(creds, null, true), body: JSON.stringify(ref === 'none' ? { kind: 'none' } : ref ? { kind: ref.kind, id: ref.id } : { kind: null }),
  }, options);
  return data?.pinnedArtifact ?? null;
}

// ── Guests' requests waiting for the owner ──

export type ShareRequestStatus = 'pending' | 'approved' | 'declined';

export interface ShareRequest {
  id: string;
  status: ShareRequestStatus;
  guest: { id: string; name: string };
  /** The held guest message. */
  messageId: string;
  content: string;
  createdAt: string | null;
}

export async function fetchJamRequests(creds: JamCredentials, options: GuestApiOptions = {}): Promise<ShareRequest[]> {
  const data = await request<{ requests?: ShareRequest[] }>(url(`/v1/guest-links/jam/requests?${q({ network: creds.slug })}`, options), { method: 'GET', headers: jamHeaders(creds) }, options);
  return data?.requests || [];
}

/** Approve (the request goes to the agent) or decline it. 409 = already decided. */
export async function decideJamRequest(creds: JamCredentials, id: string, decision: 'approve' | 'decline', options: GuestApiOptions = {}): Promise<ShareRequest> {
  const data = await request<{ request: ShareRequest }>(url(`/v1/guest-links/jam/requests/${encodeURIComponent(id)}?${q({ network: creds.slug })}`, options), {
    method: 'POST', headers: jamHeaders(creds, null, true), body: JSON.stringify({ decision }),
  }, options);
  return data.request;
}

// ── Keeping the conversation ──

export function claimShare(creds: JamCredentials, idToken: string, options: GuestApiOptions = {}): Promise<{ claimed: boolean; already?: boolean }> {
  return request(url('/v1/guest-links/claim', options), {
    method: 'POST', headers: jamHeaders(creds, idToken, true), body: JSON.stringify({ network: creds.slug }),
  }, options);
}

export function importShare(creds: JamCredentials, target: string, idToken: string, options: GuestApiOptions = {}): Promise<ImportResult> {
  return request(url('/v1/guest-links/import', options), {
    method: 'POST', headers: jamHeaders(creds, idToken, true), body: JSON.stringify({ network: creds.slug, target }),
  }, options);
}

// ── My jams (signed in) ──

/** A jam in "My jams": the jam plus its activity, guests and link state. */
export interface MyJam extends ShareJam {
  liveLink: GuestLink | null;
  /** Milliseconds since the epoch, or null. */
  lastActivityAt: number | null;
  guestCount: number;
  pendingRequests: number;
  keptAsWorkspace: boolean;
}

/** One jam from `GET /v1/jams`, with missing fields defaulted. */
export function toMyJam(raw: unknown): MyJam | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const ws = (r.workspace || {}) as Partial<ShareJam['workspace']>;
  const thread = (r.thread || {}) as Partial<ShareJam['thread']>;
  if (!ws.slug || !thread.name) return null;
  const share = (r.share || {}) as Partial<ShareJam['share']>;
  const kept = !!(r.keptAsWorkspace ?? share.keptAsWorkspace);
  return {
    workspace: { id: ws.id || '', slug: ws.slug, name: ws.name || ws.slug },
    thread: { name: thread.name, title: thread.title ?? null },
    owner: { name: ((r.owner || {}) as { name?: string }).name || '' },
    agents: Array.isArray(r.agents) ? (r.agents as GuestThreadAgent[]) : [],
    link: (r.link as GuestLink | null) ?? null,
    share: { claimed: !!share.claimed, movedTo: share.movedTo ?? null, keptAsWorkspace: kept },
    liveLink: (r.liveLink as GuestLink | null) ?? null,
    lastActivityAt: typeof r.lastActivityAt === 'number' ? r.lastActivityAt : null,
    guestCount: typeof r.guestCount === 'number' ? r.guestCount : 0,
    pendingRequests: typeof r.pendingRequests === 'number' ? r.pendingRequests : 0,
    keptAsWorkspace: kept,
  };
}

/** A jam someone else owns that you posted in or were invited to: the way back to it. */
export interface JoinedJam {
  title: string;
  ownerName: string;
  guestUrl: string;
  /** Milliseconds since the epoch, or null. */
  lastActivityAt: number | null;
}

export function toJoinedJam(raw: unknown): JoinedJam | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof r.guestUrl !== 'string' || !r.guestUrl) return null;
  return {
    title: typeof r.title === 'string' && r.title ? r.title : 'Jam',
    ownerName: typeof r.ownerName === 'string' ? r.ownerName : '',
    guestUrl: r.guestUrl,
    lastActivityAt: typeof r.lastActivityAt === 'number' ? r.lastActivityAt : null,
  };
}

export async function listMyJams(idToken: string, options: GuestApiOptions = {}): Promise<{ jams: MyJam[]; joined: JoinedJam[] }> {
  const data = await request<{ jams?: unknown[]; joined?: unknown[] }>(url('/v1/jams', options), { method: 'GET', headers: jamHeaders({}, idToken) }, options);
  return {
    jams: (data?.jams || []).map(toMyJam).filter((r): r is MyJam => !!r),
    joined: (data?.joined || []).map(toJoinedJam).filter((r): r is JoinedJam => !!r),
  };
}

/** Make the jam a full workspace of the signed-in owner (claims it first if needed). */
export function keepAsWorkspace(creds: JamCredentials, options: GuestApiOptions = {}): Promise<ImportResult> {
  return request(url(`/v1/jams/${encodeURIComponent(creds.slug)}/keep-as-workspace`, options), {
    method: 'POST', headers: jamHeaders(creds, null, true, true), body: '{}',
  }, options);
}

/** Delete the jam: its links stop working. */
export function deleteJam(creds: JamCredentials, options: GuestApiOptions = {}): Promise<{ deleted: boolean }> {
  return request(url(`/v1/jams/${encodeURIComponent(creds.slug)}`, options), { method: 'DELETE', headers: jamHeaders(creds) }, options);
}

/** The signed-in account's workspaces (bearer only — no owner token). */
export async function listMyWorkspaces(idToken: string, options: GuestApiOptions = {}): Promise<MyWorkspace[]> {
  const data = await request<unknown>(url('/v1/workspaces', options), { method: 'GET', headers: jamHeaders({}, idToken) }, options);
  const list = Array.isArray(data) ? data : Array.isArray((data as { workspaces?: unknown[] } | null)?.workspaces) ? (data as { workspaces: unknown[] }).workspaces : [];
  return list
    .map((w) => w as Partial<MyWorkspace> & { workspace_id?: string; id?: string })
    .map((w) => ({ workspaceId: w.workspaceId || w.workspace_id || w.id || '', slug: w.slug || '', name: w.name || w.slug || '' }))
    .filter((w) => w.workspaceId && w.slug);
}


// ── Reports of published jams, for the OpenAgents team ─────────────────────

export interface JamReport { at: string; by: string | null; reason: string }
export interface ReportedJam {
  workspaceId: string;
  title: string;
  owner: { name: string | null; email: string | null };
  url: string | null;
  published: boolean;
  deleted: boolean;
  /** Something was reported after the last review. */
  open: boolean;
  reports: JamReport[];
  reportedAt: string | null;
  reviewedAt: string | null;
}

/** Reported jams, the ones still waiting first. A 404 means the person isn't a reviewer. */
export async function listJamReports(idToken: string, options: GuestApiOptions = {}): Promise<ReportedJam[]> {
  const data = await request<{ jams?: ReportedJam[] }>(url('/v1/jam/reports', options), { method: 'GET', headers: jamHeaders({}, idToken) }, options);
  return data?.jams || [];
}

export async function decideJamReport(idToken: string, workspaceId: string, action: 'unpublish' | 'dismiss', options: GuestApiOptions = {}): Promise<ReportedJam> {
  const data = await request<{ jam: ReportedJam }>(url(`/v1/jam/reports/${encodeURIComponent(workspaceId)}`, options), {
    method: 'POST', headers: jamHeaders({}, idToken, true), body: JSON.stringify({ action }),
  }, options);
  return data.jam;
}


/** Go back to the knowledge from before the last update an agent made. */
export function restoreJamKnowledge(creds: JamCredentials, options: GuestApiOptions = {}): Promise<JamKnowledge> {
  return request<JamKnowledge>(url(`/v1/jam/copy/knowledge/restore?${q({ network: creds.slug })}`, options), { method: 'POST', headers: jamHeaders(creds, null, true), body: '{}' }, options);
}

/** The owner's sentence for their own agent: "Add to my jam with <address>" (an hour). */
export function requestAddCode(creds: JamCredentials, options: GuestApiOptions = {}): Promise<{ sentence: string; url: string; expiresInSeconds: number }> {
  return request(url(`/v1/jam/add-code?${q({ network: creds.slug })}`, options), { method: 'POST', headers: jamHeaders(creds, null, true), body: '{}' }, options);
}
