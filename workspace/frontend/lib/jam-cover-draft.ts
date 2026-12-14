import type { PinnedArtifact } from '@/lib/guest-thread-api';
import type { ShareFile, ShareResources, ShareResourceSource } from '@/lib/share-resources';

/**
 * A cover made from one of the jam's artifacts, for a jam whose owner has not set one: the
 * picture itself, a frame of the video, the web page as it opens, a browser session's
 * screenshot. Drawn in the owner's browser (where the artifact previews already work) at the
 * card's shape, then saved like an uploaded cover.
 */

export const COVER_WIDTH = 1200;
export const COVER_HEIGHT = 630;
/** Larger files are not downloaded for a cover. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 30 * 1024 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;

export type CoverKind = 'image' | 'video' | 'page' | 'browser';
export interface CoverCandidate { kind: CoverKind; id: string; name: string }

function fileKind(file: Pick<ShareFile, 'name' | 'contentType' | 'size'>): Exclude<CoverKind, 'browser'> | null {
  const type = (file.contentType || '').toLowerCase(), name = file.name.toLowerCase();
  if (type.startsWith('video/') || /\.(mp4|m4v|webm|mov|ogv)$/.test(name)) return file.size <= MAX_VIDEO_BYTES ? 'video' : null;
  if (type.includes('html') || /\.html?$/.test(name)) return file.size <= MAX_PAGE_BYTES ? 'page' : null;
  const image = type ? type.startsWith('image/') && !/heic|heif|tiff?|svg/.test(type) : /\.(png|jpe?g|gif|webp|avif|bmp)$/.test(name);
  return image && file.size <= MAX_IMAGE_BYTES ? 'image' : null;
}

/**
 * The artifacts a cover can be made from, best first, in the order a jam leads with them
 * (share-resources `mainArtifact`): the one the owner put up, then web pages, pictures, videos
 * and browser sessions; within a kind, the newest. Other files (text, data, sound) have nothing
 * to show.
 */
export function coverCandidates(resources: ShareResources, pinned?: PinnedArtifact | null): CoverCandidate[] {
  const order: CoverKind[] = ['page', 'image', 'video', 'browser'];
  const files = resources.files
    .map((file) => ({ file, kind: fileKind(file) }))
    .filter((item): item is { file: ShareFile; kind: Exclude<CoverKind, 'browser'> } => item.kind !== null)
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || String(b.file.createdAt || '').localeCompare(String(a.file.createdAt || '')))
    .map(({ file, kind }): CoverCandidate => ({ kind, id: file.id, name: file.name }));
  const browsers = resources.browsers.map((b): CoverCandidate => ({ kind: 'browser', id: b.id, name: b.title || b.url }));
  const all = [...files, ...browsers];
  const first = pinned ? all.find((c) => c.id === pinned.id && (c.kind === 'browser') === (pinned.kind === 'browser')) : undefined;
  return first ? [first, ...all.filter((c) => c !== first)] : all;
}

/**
 * A web page as an SVG picture the browser can draw: its markup and styles inside a
 * foreignObject, without scripts or frames. Such a picture loads nothing from the network, so
 * a page that needs outside files or scripts to show anything comes out empty (see `looksEmpty`).
 */
export function pageSvg(html: string, width = COVER_WIDTH, height = COVER_HEIGHT): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, noscript, iframe, object, embed, link, meta, title, base, video, audio').forEach((node) => node.remove());
  const styles = Array.from(doc.querySelectorAll('style')).map((node) => { const text = node.textContent || ''; node.remove(); return text; }).join('\n');
  const body = new XMLSerializer().serializeToString(doc.body);
  const lang = doc.documentElement.getAttribute('lang');
  const css = `html,body{margin:0}body{min-height:${height}px;background:#fff;color:#111;font-family:system-ui,sans-serif}\n${styles}`.replace(/]]>/g, ']] >');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<foreignObject x="0" y="0" width="${width}" height="${height}">`
    + `<html xmlns="http://www.w3.org/1999/xhtml"${lang ? ` lang="${lang.replace(/[^\w-]/g, '')}"` : ''}><head><style><![CDATA[${css}]]></style></head>${body}</html>`
    + '</foreignObject></svg>';
}

/** Where to take a `width`x`height` picture from a source of `sw`x`sh`: filling the frame, cut around the middle (or from the top). */
export function coverCrop(sw: number, sh: number, from: 'middle' | 'top' = 'middle', width = COVER_WIDTH, height = COVER_HEIGHT) {
  const scale = Math.max(width / sw, height / sh);
  const w = width / scale, h = height / scale;
  return { sx: (sw - w) / 2, sy: from === 'top' ? 0 : (sh - h) / 2, sw: w, sh: h };
}

/** True when the picture is one flat colour all over (a page that drew nothing): sampled on a grid. */
export function looksEmpty(pixels: Uint8ClampedArray, width: number, height: number): boolean {
  let min = 255, max = 0;
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (Math.floor((y + 0.5) * height / 16) * width + Math.floor((x + 0.5) * width / 16)) * 4;
      const light = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
      if (light < min) min = light;
      if (light > max) max = light;
    }
  }
  return max - min < 12;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('unreadable'));
    el.src = src;
  });
}

function videoFrame(src: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const el = document.createElement('video');
    const fail = () => reject(new Error('unreadable'));
    const timer = setTimeout(fail, 20000);
    el.muted = true; el.playsInline = true; el.preload = 'auto';
    el.onerror = () => { clearTimeout(timer); fail(); };
    // A little way in: the very first frame is often black.
    el.onloadedmetadata = () => { el.currentTime = Math.min(1, (Number.isFinite(el.duration) ? el.duration : 0) / 4); };
    el.onseeked = () => { clearTimeout(timer); resolve(el); };
    el.src = src;
  });
}

/**
 * Draw the cover for one artifact: a JPEG data URL at the card's size, or null when this
 * artifact gives no picture (unreadable, an empty page, a browser that won't hand over the
 * pixels). Never throws.
 */
export async function drawCover(source: ShareResourceSource, candidate: CoverCandidate, signal?: AbortSignal): Promise<string | null> {
  let url: string | null = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = COVER_WIDTH; canvas.height = COVER_HEIGHT;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, COVER_WIDTH, COVER_HEIGHT);
    if (candidate.kind === 'page') {
      const text = await (await source.fetchFile(candidate.id, signal)).text();
      const picture = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pageSvg(text))}`);
      ctx.drawImage(picture, 0, 0, COVER_WIDTH, COVER_HEIGHT);
      if (looksEmpty(ctx.getImageData(0, 0, COVER_WIDTH, COVER_HEIGHT).data, COVER_WIDTH, COVER_HEIGHT)) return null;
    } else {
      const res = candidate.kind === 'browser' ? await source.fetchScreenshot(candidate.id, signal) : await source.fetchFile(candidate.id, signal);
      url = URL.createObjectURL(await res.blob());
      if (candidate.kind === 'video') {
        const frame = await videoFrame(url);
        const c = coverCrop(frame.videoWidth, frame.videoHeight);
        ctx.drawImage(frame, c.sx, c.sy, c.sw, c.sh, 0, 0, COVER_WIDTH, COVER_HEIGHT);
      } else {
        const picture = await loadImage(url);
        // A screenshot is a page: keep its top. A picture: keep its middle.
        const c = coverCrop(picture.naturalWidth, picture.naturalHeight, candidate.kind === 'browser' ? 'top' : 'middle');
        ctx.drawImage(picture, c.sx, c.sy, c.sw, c.sh, 0, 0, COVER_WIDTH, COVER_HEIGHT);
      }
    }
    if (signal?.aborted) return null;
    return canvas.toDataURL('image/jpeg', 0.88);
  } catch {
    return null;
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}
