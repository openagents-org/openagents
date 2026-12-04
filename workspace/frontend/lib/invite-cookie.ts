/**
 * The invite code openagents.org/i/<code> leaves in the browser (hosted only).
 *
 * The website sets `oa_invite` on .openagents.org, so this app can read it at
 * workspace.openagents.org after the visitor signs up. Codes are profile
 * handles (3–28 letters, digits, hyphens) or ~ plus a 10-character address.
 */

export const INVITE_COOKIE = 'oa_invite';
const CODE = /^(?:~[a-z0-9]{10}|[a-z0-9]+(?:-[a-z0-9]+)*)$/;

export function parseInviteCode(value: string | null | undefined): string | null {
  const code = (value ?? '').trim().toLowerCase();
  if (!CODE.test(code)) return null;
  return code.startsWith('~') || (code.length >= 3 && code.length <= 28) ? code : null;
}

export function readInviteCode(cookie: string = typeof document === 'undefined' ? '' : document.cookie): string | null {
  for (const part of cookie.split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== INVITE_COOKIE) continue;
    try {
      return parseInviteCode(decodeURIComponent(part.slice(at + 1)));
    } catch {
      return null;
    }
  }
  return null;
}

/** Forget the code once the backend has answered for it. */
export function clearInviteCode(hostname: string = window.location.hostname): void {
  const expired = `${INVITE_COOKIE}=; path=/; max-age=0; samesite=lax`;
  if (hostname === 'openagents.org' || hostname.endsWith('.openagents.org')) {
    document.cookie = `${expired}; domain=.openagents.org`;
  }
  document.cookie = expired;
}
