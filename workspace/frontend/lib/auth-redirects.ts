import { desktopHost } from './desktop-host';
import { bridgeAppOrigin, BRIDGE_RETURN_PATH } from './auth-bridge';
import { loginReturnUrl } from './owner-token';

// Central auth redirects for the workspace app.
//
// Login lives on openagents.org (not inline Firebase on the workspace origin),
// and logout must also end that central session — otherwise the login redirect
// immediately re-authenticates. These helpers keep every "sign in" / "sign out"
// entry point consistent. On localhost there's no central site, so we fall back
// to the app's own Firebase flow / a plain sign-out for local development.

const CENTRAL = 'https://openagents.org';

// NEXT_PUBLIC_INLINE_LOGIN=1 (build-time) makes every host behave like
// localhost: sign in with the app's own Firebase popup instead of bouncing
// through openagents.org. Invitation acceptance explicitly uses central login
// so every account provider is available and its return URL is preserved.
const INLINE_LOGIN = process.env.NEXT_PUBLIC_INLINE_LOGIN === '1';

function isLocalhost(): boolean {
  if (INLINE_LOGIN) return true;
  return typeof window !== 'undefined' && window.location.hostname === 'localhost';
}

/**
 * Send the user to the central login view. After they authenticate, it hands the
 * session back to this workspace and returns to where they started.
 * @param fallbackSignIn used only on localhost (inline Firebase Google popup).
 */
const SIGNED_IN_BEFORE = 'oa-signed-in-before';

/** Remember that someone has signed in on this browser, so prompts can lead with "Sign in". */
export function rememberSignedIn(): void {
  try { window.localStorage.setItem(SIGNED_IN_BEFORE, '1'); } catch { /* private mode: prompts lead with "Sign up" */ }
}

/** Whether this browser has signed in to OpenAgents before. A new visitor is asked to sign up. */
export function hasSignedInBefore(): boolean {
  try { return typeof window !== 'undefined' && window.localStorage.getItem(SIGNED_IN_BEFORE) === '1'; } catch { return false; }
}

/** The address to come back to: without a fragment, which the trip would not keep anyway. */
function bridgeReturnUrl(href: string): string {
  try { const url = new URL(href); url.hash = ''; return url.toString(); } catch { return href; }
}

/** The private setup page: its address carries the draft's secret after the #, and must not leave the tab. */
function isSetupPage(href: string): boolean {
  try { return /^\/(jam\/)?setup\/?$/.test(new URL(href).pathname); } catch { return true; }
}

export function goToCentralLogin(fallbackSignIn?: () => void, options?: { forceCentral?: boolean; signUp?: boolean }): void {
  if (typeof window === 'undefined') return;
  const host = desktopHost();
  if (host) { host.signIn(); return; }
  if (isLocalhost() && !options?.forceCentral) {
    fallbackSignIn?.();
    return;
  }
  const page = options?.signUp ? 'signup' : 'login';
  // One of our pages on another address (the Jam host): the sign-in is kept on the web app's
  // address, and the central site hands a sign-in only to that one. So the person signs in in
  // a new tab that ends on the web app, and this page, left open, picks the sign-in up when
  // they come back (lib/auth-bridge). The setup page's own address never leaves it: it carries
  // the draft's secret.
  const appOrigin = bridgeAppOrigin(window.location.hostname);
  if (appOrigin) {
    if (isSetupPage(window.location.href)) {
      window.open(`${CENTRAL}/${page}?returnTo=${encodeURIComponent(appOrigin + BRIDGE_RETURN_PATH)}`, '_blank', 'noopener');
      return;
    }
    // A jam's own page has nothing to lose by leaving: the sign-in ends on the web app, which
    // sends the person back here (app/auth/return), where the page asks the web app who they are.
    // An owner page's address returns without its private token (lib/owner-token).
    const next = bridgeReturnUrl(loginReturnUrl(window.location.href));
    window.location.href = `${CENTRAL}/${page}?returnTo=${encodeURIComponent(`${appOrigin}${BRIDGE_RETURN_PATH}?next=${encodeURIComponent(next)}`)}`;
    return;
  }
  // An owner page's address holds the jam's private token: it returns without it (lib/owner-token).
  const returnTo = encodeURIComponent(loginReturnUrl(window.location.href));
  // The central site has both pages; each returns here once the person is in.
  window.location.href = `${CENTRAL}/${page}?returnTo=${returnTo}`;
}

/**
 * Sign out on this origin, then end the central openagents.org session too and
 * land on the stable signed-out page (no auto re-login bounce).
 */
export async function goToCentralLogout(signOut: () => Promise<void>): Promise<void> {
  try {
    await signOut();
  } catch {
    /* already signed out */
  }
  if (typeof window === 'undefined' || isLocalhost() || desktopHost()) return;
  window.location.href = `${CENTRAL}/logout`;
}

/** Login route for protected pages; popup login must begin with a user click. */
export function redirectToLogin(): void {
  if (typeof window === 'undefined') return;
  if (desktopHost()) { desktopHost()?.signIn(); return; }
  if (isLocalhost() || window.location.hostname === 'workspace-preview.openagents.org') {
    const returnTo = window.location.pathname + window.location.search + window.location.hash;
    window.location.replace(`/login?returnTo=${encodeURIComponent(returnTo)}`);
  } else {
    goToCentralLogin();
  }
}
