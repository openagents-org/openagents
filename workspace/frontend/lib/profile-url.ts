/**
 * Public profile pages live on the OpenAgents site: /u/<handle>, or
 * /u/~<publicId> before a handle is claimed. Self-hosters set
 * NEXT_PUBLIC_PROFILE_BASE_URL; without it no link is shown off openagents.org.
 */
export function profileBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_PROFILE_BASE_URL;
  if (configured) return configured.replace(/\/+$/, '');
  return typeof window !== 'undefined' && window.location.hostname === 'workspace.openagents.org' ? 'https://openagents.org' : '';
}

export function profileUrl(profile: { handle?: string | null; publicId?: string }): string {
  const base = profileBaseUrl();
  if (!base) return '';
  if (profile.handle) return `${base}/u/${encodeURIComponent(profile.handle)}`;
  return profile.publicId ? `${base}/u/~${profile.publicId}` : '';
}
