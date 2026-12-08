import { describeAbout } from '@/lib/jam-annotate';
/**
 * Comments on a jam's artifacts: read by everyone with the link, written by the owner and
 * signed-in guests. One client shape for the guest page and the owner page.
 */
import { getApiBaseUrl } from './api-base';
import { guestHeaders, request, type GuestApiOptions } from './guest-thread-api';
import { jamHeaders, type JamCredentials } from './jam-api';

export interface ArtifactComment {
  id: string;
  artifact: string;
  body: string;
  /** The part of the artifact it is about, when the author gave one. */
  quote: string | null;
  author: { kind: 'owner' | 'guest'; guestId: string | null; name: string };
  mine: boolean;
  canDelete: boolean;
  resolved: boolean;
  resolvedBy: string | null;
  sentTo: string | null;
  sentBy: string | null;
  createdAt: string | null;
  edited: boolean;
}

export interface CommentListing { comments: ArtifactComment[]; counts: Record<string, number>; available: boolean }

export interface CommentsClient {
  /** Stable identity, so a new object for the same jam doesn't reload the list. */
  key: string;
  list(artifact?: string): Promise<CommentListing>;
  add(artifact: string, body: string, quote?: string): Promise<ArtifactComment>;
  edit(id: string, body: string): Promise<ArtifactComment>;
  resolve(id: string, resolved: boolean): Promise<ArtifactComment>;
  remove(id: string): Promise<unknown>;
  markSent(ids: string[], agent: string): Promise<{ comments: ArtifactComment[] }>;
}

function client(key: string, at: (path: string, query?: Record<string, string>) => string, headers: (json?: boolean) => Record<string, string>, options: GuestApiOptions): CommentsClient {
  const json = (method: string, body: unknown) => ({ method, headers: headers(true), body: JSON.stringify(body) });
  return {
    key,
    list: (artifact) => request<CommentListing>(at('', artifact ? { artifact } : undefined), { method: 'GET', headers: headers() }, options),
    add: (artifact, body, quote) => request<ArtifactComment>(at(''), json('POST', { artifact, body, ...(quote ? { quote } : {}) }), options),
    edit: (id, body) => request<ArtifactComment>(at(`/${encodeURIComponent(id)}`), json('PATCH', { body }), options),
    resolve: (id, resolved) => request<ArtifactComment>(at(`/${encodeURIComponent(id)}`), json('PATCH', { resolved }), options),
    remove: (id) => request(at(`/${encodeURIComponent(id)}`), { method: 'DELETE', headers: headers() }, options),
    markSent: (ids, agent) => request<{ comments: ArtifactComment[] }>(at('/sent'), json('POST', { ids, agent }), options),
  };
}

/** Guest page: the link's token, the guest session when there is one (the sign-in rides along as on every guest call). */
export function guestCommentsClient(token: string, session: () => string | null, options: GuestApiOptions = {}): CommentsClient {
  const base = () => `${options.baseUrl ?? getApiBaseUrl()}/v1/guest-links/public/${encodeURIComponent(token)}/comments`;
  return client(`guest:${token}`, (path, query) => base() + path + (query ? `?${new URLSearchParams(query)}` : ''), (asJson) => {
    const s = session();
    return guestHeaders(token, { ...(asJson ? { 'Content-Type': 'application/json' } : {}), ...(s ? { 'X-Guest-Session': s } : {}) }) ?? {};
  }, options);
}

/** Owner page: the owner link's credential. */
export function ownerCommentsClient(creds: JamCredentials, options: GuestApiOptions = {}): CommentsClient {
  const base = () => `${options.baseUrl ?? getApiBaseUrl()}/v1/guest-links/jam/comments`;
  return client(`owner:${creds.slug}`, (path, query) => `${base()}${path}?${new URLSearchParams({ network: creds.slug, ...(query ?? {}) })}`,
    (asJson) => jamHeaders(creds, null, !!asJson), options);
}

/** The request a person sends to the agent about one or more comments on an artifact. */
export function commentsRequest(agent: string, artifact: string, comments: Pick<ArtifactComment, 'author' | 'body' | 'quote'>[]): string {
  const lines = comments.map((c, i) => {
    // A box drawn on the artifact is said in words: the agent can't see it.
    const about = c.quote ? ` (about “${describeAbout(c.quote).replace(/\s+/g, ' ').trim()}”)` : '';
    return `${comments.length > 1 ? `${i + 1}. ` : ''}${c.author.name}${about}: ${c.body.replace(/\s+\n/g, '\n').trim()}`;
  });
  const lead = comments.length > 1 ? `Please work through these ${comments.length} comments on \`${artifact}\`:` : `Please look at this comment on \`${artifact}\`:`;
  return `@${agent} ${lead}\n\n${lines.join('\n')}`;
}
