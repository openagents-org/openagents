import { getApiBaseUrl } from './api-base';

const HOSTED_APIS = new Set(['https://workspace-endpoint.openagents.org', '/wsapi']);

/**
 * Public profile pages live on the OpenAgents site: /u/<handle>, or
 * /u/~<publicId> before a handle is claimed. Self-hosters set
 * NEXT_PUBLIC_PROFILE_BASE_URL. Without it, the link is shown whenever this
 * front end talks to the hosted API, including inside the desktop app.
 */
export function profileBaseUrl(apiBase = getApiBaseUrl()): string {
  const configured = process.env.NEXT_PUBLIC_PROFILE_BASE_URL;
  if (configured) return configured.replace(/\/+$/, '');
  if (HOSTED_APIS.has(apiBase)) return 'https://openagents.org';
  return typeof window !== 'undefined' && window.location.hostname === 'workspace.openagents.org' ? 'https://openagents.org' : '';
}

export function profileUrl(profile: { handle?: string | null; publicId?: string }, apiBase?: string): string {
  const base = profileBaseUrl(apiBase);
  if (!base) return '';
  if (profile.handle) return `${base}/u/${encodeURIComponent(profile.handle)}`;
  return profile.publicId ? `${base}/u/~${profile.publicId}` : '';
}
