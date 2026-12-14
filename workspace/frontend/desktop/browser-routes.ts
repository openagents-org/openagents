import { shareOrigin } from '@/lib/share-origin';

/**
 * Routes the desktop build sends to the user's browser instead of routing.
 *
 * OpenAgents Jam (`/jams`, `/jam/…`) is a web surface: the desktop bundle
 * does not register its pages (see routes-parity.test.ts). Left to the hash
 * router, `/jams` reads as a workspace called "jams" — the launcher opens a
 * tab for it and that tab cannot load. These open on the web app instead,
 * where the user's session is.
 */
const BROWSER_SEGMENTS = new Set(['jam', 'jams']);

/** Whether `route` (a path, optionally with a query) is one of those. */
export function isBrowserRoute(route: string): boolean {
  const first = route.replace(/^#/, '').split(/[?#]/)[0].split('/').filter(Boolean)[0];
  return !!first && BROWSER_SEGMENTS.has(first);
}

/**
 * Open `route` on the web app if it is a browser route. Returns whether it
 * did — the caller then leaves its own location as it is. The launcher denies
 * the new window and hands its URL to the system browser (openExternalSafely),
 * where the user may need to sign in on the web.
 */
export function openInBrowser(route: string): boolean {
  if (!isBrowserRoute(route)) return false;
  const path = route.replace(/^#/, '');
  window.open(`${shareOrigin()}${path.startsWith('/') ? path : `/${path}`}`, '_blank', 'noopener');
  return true;
}
