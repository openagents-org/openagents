export type ResourceView = 'issues' | 'knowledge' | 'files';
export function resourcePath(workspace: string, view: ResourceView, id?: string | null): string {
  return `/${encodeURIComponent(workspace)}/${view}${id ? `/${encodeURIComponent(id)}` : ''}`;
}
/** Issue links use the short per-workspace number; the id still resolves. */
export function issueLinkId(issue: { id: string; number?: number | null }): string {
  return issue.number != null ? String(issue.number) : issue.id;
}
/** Links identify resources; their normal access checks still apply. */
export function requestedResource(location: string): { view: ResourceView; id: string | null } | null {
  try {
    const url = new URL(location, 'https://workspace.invalid');
    const path = url.hash.startsWith('#/') ? new URL(url.hash.slice(1), url.origin) : url;
    const match = path.pathname.match(/^\/[^/]+\/(issues|knowledge|files)(?:\/([^/]+))?\/?$/);
    if (match) return { view: match[1] as ResourceView, id: match[2] ? decodeURIComponent(match[2]) : null };
    for (const [key, view] of [['issue', 'issues'], ['knowledge', 'knowledge'], ['file', 'files']] as const) {
      const id = path.searchParams.get(key);
      if (id) return { view, id };
    }
    return null;
  } catch { return null; }
}

/** Views a link may ask the workspace to open on with `?view=`. */
export type LinkedView = 'connect';

/** Where a page's query lives: its own, or the desktop app's hash route (`#/slug?x=1`). */
function linkQuery(url: URL): { query: URLSearchParams; inHash: URL | null } {
  if (url.hash.startsWith('#/')) {
    // A fixed base: the desktop app's own scheme may have no usable origin.
    const inHash = new URL(url.hash.slice(1), 'https://workspace.invalid');
    return { query: inHash.searchParams, inHash };
  }
  return { query: url.searchParams, inHash: null };
}

/**
 * The view a link asks for (`/slug?view=connect` opens Manage Agents), or null.
 * Settings pages link back this way, since a view is not a route of its own.
 */
export function requestedView(location: string): LinkedView | null {
  try {
    const { query } = linkQuery(new URL(location, 'https://workspace.invalid'));
    return query.get('view') === 'connect' ? 'connect' : null;
  } catch { return null; }
}

/** The same location without `view=`, so a reload does not open that view again. */
export function withoutRequestedView(location: string): string {
  try {
    const url = new URL(location);
    const { query, inHash } = linkQuery(url);
    if (!query.has('view')) return location;
    query.delete('view');
    if (inHash) url.hash = `#${inHash.pathname}${inHash.search}`;
    return url.toString();
  } catch { return location; }
}

/**
 * A link in written content (issue text, a message) that points into this
 * workspace app, as the path the app routes: `/acme/issues/3` as written, or
 * the same page as a full URL on `appOrigin`. Null for anything else.
 */
export function inAppLinkPath(href: string | undefined, appOrigin: string): string | null {
  if (!href) return null;
  let path: string;
  if (href.startsWith('/') && !href.startsWith('//')) path = href;
  else {
    try {
      const url = new URL(href);
      if (url.origin !== new URL(appOrigin).origin) return null;
      path = `${url.pathname}${url.search}`;
    } catch { return null; }
  }
  // Only a workspace's own pages: public share pages and the hosted-only
  // ones keep opening in the browser, where they work.
  const [, first, view] = path.split('?')[0].split('/');
  if (!first || RESERVED_ROOTS.has(first) || !IN_APP_VIEWS.has(view ?? '')) return null;
  return path;
}
const RESERVED_ROOTS = new Set(['share', 'invite', 'jam', 'jams', 'api', 'design-preview', 'settings']);
const IN_APP_VIEWS = new Set(['files', 'knowledge', 'issues', 'threads']);

/** What the desktop app can hand to the system browser; anything else it refuses. */
export const opensInBrowser = (href: string) => /^https?:\/\//i.test(href);
