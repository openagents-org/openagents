// Jam pages on the Jam host.
//
// A jam's address is on the short Jam host (jam.openagents.org/<token>, /own/<slug>, /setup),
// which shows this same app's pages (/jam/<token>, /jam/own/<slug>, /jam/setup). The sign-in
// lives on the web app's address (lib/auth-bridge), and so do the workspace and "My jams".
// These helpers give the right address for where the page is being shown.

import { bridgeAppOrigin } from './auth-bridge';

/** The web app's origin when this page is shown on the Jam host; null on the web app itself. */
export function appOriginHere(): string | null {
  return typeof window === 'undefined' ? null : bridgeAppOrigin(window.location.hostname);
}

/** An address in the web app (a workspace thread, My jams): absolute when this page is on the Jam host. */
export function appHref(path: string, appOrigin: string | null = appOriginHere()): string {
  return appOrigin && path.startsWith('/') ? appOrigin + path : path;
}

/** A Jam page's path where this page is shown: the app's `/jam/<token>` is `/<token>` on the Jam host. */
export function jamPath(appPath: string, onJamHost: boolean = !!appOriginHere()): string {
  if (!onJamHost) return appPath;
  const short = appPath.replace(/^\/jam(?=\/)/, '');
  return short || '/';
}
