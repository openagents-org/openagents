import { profileBaseUrl } from './profile-url';

/**
 * The account's personal invite link on the OpenAgents site: /i/<handle>, or
 * /i/~<publicId> before a handle is claimed — the same two addresses as its
 * profile page (/u/…). The site keeps the code and records it when someone
 * creates an account after opening the link. Empty where profile links are
 * not available (see profileBaseUrl).
 */
export function inviteLink(profile: { handle?: string | null; publicId?: string }, apiBase?: string): string {
  const base = profileBaseUrl(apiBase);
  if (!base) return '';
  if (profile.handle) return `${base}/i/${encodeURIComponent(profile.handle)}`;
  return profile.publicId ? `${base}/i/~${profile.publicId}` : '';
}
