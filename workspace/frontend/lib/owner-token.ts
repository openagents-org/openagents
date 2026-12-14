// The private owner link carries the jam's token in its address. Signing in leaves the page for
// the central login site and comes back, and that site is given the address to return to. The
// token stays out of it: it is kept in this browser for the trip and read again on return.

const KEY = 'oa-owner-token:';
// The owner page: /jam/own/<slug> in the web app, /own/<slug> on the Jam host.
const OWNER_PATH = /^(?:\/jam)?\/own\/([^/]+)\/?$/;

/** The address to return to after signing in. On an owner page: without its token, which is kept here. */
export function loginReturnUrl(href: string): string {
  try {
    const url = new URL(href);
    const slug = OWNER_PATH.exec(url.pathname)?.[1];
    const token = url.searchParams.get('token');
    if (!slug || !token) return href;
    window.localStorage.setItem(KEY + slug, token);
    url.searchParams.delete('token');
    return url.toString();
  } catch {
    return href;   // storage is off: the address goes as it is, as before
  }
}

/** The token kept for this jam before a sign-in, if any. */
export function recallOwnerToken(slug: string): string {
  try { return window.localStorage.getItem(KEY + slug) || ''; } catch { return ''; }
}

/** The jam is in an account now: the account opens it, the kept token is no longer needed. */
export function forgetOwnerToken(slug: string): void {
  try { window.localStorage.removeItem(KEY + slug); } catch { /* nothing kept */ }
}
