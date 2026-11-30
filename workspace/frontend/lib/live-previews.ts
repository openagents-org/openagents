/** A running web server (usually an agent's dev server behind a tunnel), shown in a frame. */
export const LIVE_PREVIEW_TYPE = 'application/vnd.openagents.live-preview+json';
export const LIVE_PREVIEW_SUFFIX = '.livepreview.json';
export function isLivePreview(contentType?: string, filename = '') {
  return contentType === LIVE_PREVIEW_TYPE || filename.endsWith(LIVE_PREVIEW_SUFFIX);
}
export type LivePreview = { id: string; url: string; title: string; can_update: boolean };
export type LivePreviewStatus = { url: string; state: 'up' | 'down' | 'local' | 'unknown'; status_code: number | null; embeddable: boolean | null };

/** What someone typed into "Open a web page", as an address: https added when there is no scheme. */
export function typedPageUrl(typed: string): string | null {
  const text = typed.trim();
  if (!text || /\s/.test(text)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${/^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(text) ? 'http' : 'https'}://${text}`;
  const url = previewFrameUrl(withScheme);
  if (!url) return null;
  // A bare word ("hello") is not a site; a dotted host or this machine is.
  const host = new URL(url).hostname;
  return host.includes('.') || LOOPBACK.has(host) ? url : null;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/**
 * The address the frame may load, or null. Mirrors the server's check because a
 * file of this type can also arrive through the generic upload.
 */
export function previewFrameUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return url.href;
  } catch { /* not a URL */ }
  return null;
}
/**
 * Sandbox flags for the frame. A page from another origin keeps its own
 * storage and cookies; one on the workspace's own origin must not, or its
 * scripts could reach the workspace.
 */
export function previewSandbox(frameUrl: string, origin = typeof window === 'undefined' ? '' : window.location.origin) {
  const base = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
  return new URL(frameUrl).origin === origin ? base : `${base} allow-same-origin`;
}
