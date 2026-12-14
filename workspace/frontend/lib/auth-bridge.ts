// Sign-in across our own addresses.
//
// A browser keeps a sign-in per address. The Jam pages shown on the Jam host
// (jam.openagents.org/setup, published jams) are this same app, but the person
// signed in on the web app's address (workspace.openagents.org), so on the Jam
// host they looked signed out: the setup page asked for their name and the jam
// was not saved to their account.
//
// The page on the Jam host therefore asks the web app who is signed in, through
// a hidden frame of the web app's /auth/bridge page. Both addresses are under
// the same site, so the frame reads the web app's own sign-in. The bridge page
// answers only the addresses listed here, and the asking page listens only to
// the web app's address, so no other site can take part.

/** The web app's page that answers "who is signed in?" from inside a frame. */
export const BRIDGE_PATH = '/auth/bridge';

/** Where a sign-in started on a bridged address lands in its own tab. */
export const BRIDGE_RETURN_PATH = '/auth/return';

// Bridged host -> the web app origin that holds the sign-in.
// NEXT_PUBLIC_AUTH_BRIDGE (build-time) adds more: "jam.example.com=https://app.example.com,…".
const BRIDGED: Record<string, string> = {
  'jam.openagents.org': 'https://workspace.openagents.org',
  ...parseBridges(process.env.NEXT_PUBLIC_AUTH_BRIDGE),
};

export function parseBridges(value: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (value || '').split(',')) {
    const [host, origin] = pair.split('=').map((part) => part.trim());
    if (!host || !origin) continue;
    try {
      const url = new URL(origin);
      if (url.protocol === 'https:' && url.origin === origin.replace(/\/+$/, '')) out[host.toLowerCase()] = url.origin;
    } catch { /* not an origin: ignored */ }
  }
  return out;
}

/** The hosts that ask the web app for the sign-in (the Jam host). */
export function bridgedHosts(bridges: Record<string, string> = BRIDGED): string[] {
  return Object.keys(bridges);
}

/** The web app origin a page on `hostname` asks for the sign-in, or null when this host has its own. */
export function bridgeAppOrigin(hostname: string, bridges: Record<string, string> = BRIDGED): string | null {
  return bridges[hostname.toLowerCase()] ?? null;
}

/** The origins the bridge page on `appHostname` answers. Everything else is ignored. */
export function bridgeClientOrigins(appHostname: string, bridges: Record<string, string> = BRIDGED): string[] {
  return Object.entries(bridges)
    .filter(([, origin]) => new URL(origin).hostname === appHostname.toLowerCase())
    .map(([host]) => `https://${host}`);
}

export interface BridgeUser { email: string; displayName: string; photoURL: string | null }

/** The bridge's answer: who is signed in on the web app, with a credential for our API, or nobody. */
export interface BridgeState { type: 'oa-auth:state'; user: BridgeUser | null; token: string | null }

/** What a bridged page may send: a question (optionally for a renewed credential), or a sign-out. */
export type BridgeRequest = { type: 'oa-auth:ask'; fresh?: boolean } | { type: 'oa-auth:sign-out' };

export function isBridgeState(value: unknown): value is BridgeState {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.type !== 'oa-auth:state') return false;
  if (v.user === null) return v.token === null;
  const u = v.user as Record<string, unknown> | undefined;
  return !!u && typeof u === 'object' && typeof u.email === 'string' && !!u.email && typeof u.displayName === 'string'
    && (u.photoURL === null || typeof u.photoURL === 'string') && typeof v.token === 'string' && !!v.token;
}

export function isBridgeRequest(value: unknown): value is BridgeRequest {
  if (!value || typeof value !== 'object') return false;
  const type = (value as Record<string, unknown>).type;
  return type === 'oa-auth:ask' || type === 'oa-auth:sign-out';
}

export const SIGNED_OUT: BridgeState = { type: 'oa-auth:state', user: null, token: null };
