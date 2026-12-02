/**
 * Annotating a previewed page (web project or live preview) for the agent.
 *
 * The page lives in a cross-origin frame, so its pixels can't be read from the
 * DOM. Instead we take one frame of this tab with the Screen Capture API (the
 * browser asks once per annotation session), crop it to the preview, and freeze
 * that image under the annotation layer. Every note's crop then comes from
 * exactly what the person drew on.
 */
export type Box = { x: number; y: number; w: number; h: number }; // fractions of the frame, 0..1
export type Annotation = { id: string; box: Box; note: string };

/** A frozen copy of the preview: the pixels plus the size they were laid out at. */
export type Snapshot = { canvas: HTMLCanvasElement; cssWidth: number; cssHeight: number };

import { desktopHost } from './desktop-host';

type DisplayMediaOptions = DisplayMediaStreamOptions & { preferCurrentTab?: boolean; selfBrowserSurface?: 'include' | 'exclude' };

/** The desktop app screenshots its own page directly: no share prompt. */
async function captureWithHost(element: HTMLElement): Promise<Snapshot | null> {
  const capture = desktopHost()?.capture;
  if (!capture) return null;
  try {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const png = await capture({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    if (!png?.byteLength) return null;
    const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    bitmap.close();
    return { canvas, cssWidth: rect.width, cssHeight: rect.height };
  } catch {
    return null;
  }
}

export function canCaptureTab() {
  return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia;
}

const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

/**
 * One frame of this tab, cropped to `element`. Null when the person declines,
 * shares something other than this tab, or the browser can't capture.
 */
export async function captureElement(element: HTMLElement): Promise<Snapshot | null> {
  if (desktopHost()?.capture) return captureWithHost(element);
  if (!canCaptureTab()) return null;
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include',
    } as DisplayMediaOptions);
    const track = stream.getVideoTracks()[0];
    if (!track || (track.getSettings().displaySurface && track.getSettings().displaySurface !== 'browser')) return null;
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.srcObject = stream;
    await video.play();
    // The "sharing this tab" bar can resize the page as capture starts: let
    // layout settle, then measure the preview and grab the frame together.
    await nextFrame(); await nextFrame(); await new Promise(resolve => setTimeout(resolve, 120));
    const rect = element.getBoundingClientRect();
    const frameW = video.videoWidth, frameH = video.videoHeight;
    if (!frameW || !frameH || !rect.width || !rect.height) return null;
    const scale = frameW / window.innerWidth;
    // A frame whose shape doesn't match this tab is some other surface.
    if (Math.abs(frameH / scale - window.innerHeight) > window.innerHeight * 0.15) return null;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(rect.width * scale); canvas.height = Math.round(rect.height * scale);
    canvas.getContext('2d')!.drawImage(video, rect.left * scale, rect.top * scale, rect.width * scale, rect.height * scale, 0, 0, canvas.width, canvas.height);
    return { canvas, cssWidth: rect.width, cssHeight: rect.height };
  } catch {
    return null;
  } finally {
    stream?.getTracks().forEach(track => track.stop());
  }
}

/** Normalise a drag into a box inside the frame; a click becomes a small box around the point. */
export function boxFrom(a: { x: number; y: number }, b: { x: number; y: number }, minSize = 0.01): Box {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  let x = clamp(Math.min(a.x, b.x)), y = clamp(Math.min(a.y, b.y));
  let w = clamp(Math.max(a.x, b.x)) - x, h = clamp(Math.max(a.y, b.y)) - y;
  if (w < minSize && h < minSize) {
    w = 0.16; h = 0.1;
    x = clamp(a.x - w / 2); y = clamp(a.y - h / 2);
    w = Math.min(w, 1 - x); h = Math.min(h, 1 - y);
  }
  return { x, y, w, h };
}

/** The note's region with some context around it, the box itself outlined. */
export async function cropAnnotation(snapshot: Snapshot, box: Box, index: number): Promise<File> {
  const { canvas } = snapshot;
  const pad = Math.round(Math.max(canvas.width, canvas.height) * 0.03);
  const bx = box.x * canvas.width, by = box.y * canvas.height, bw = box.w * canvas.width, bh = box.h * canvas.height;
  const sx = Math.max(0, Math.floor(bx - pad)), sy = Math.max(0, Math.floor(by - pad));
  const ex = Math.min(canvas.width, Math.ceil(bx + bw + pad)), ey = Math.min(canvas.height, Math.ceil(by + bh + pad));
  const out = document.createElement('canvas');
  out.width = Math.max(1, ex - sx); out.height = Math.max(1, ey - sy);
  const ctx = out.getContext('2d')!;
  ctx.drawImage(canvas, sx, sy, out.width, out.height, 0, 0, out.width, out.height);
  ctx.strokeStyle = '#ef4444'; ctx.lineWidth = Math.max(2, Math.round(canvas.width / 400));
  ctx.strokeRect(bx - sx, by - sy, bw, bh);
  const blob = await new Promise<Blob | null>(resolve => out.toBlob(resolve, 'image/png'));
  return new File([blob ?? new Blob()], `annotation-${index + 1}.png`, { type: 'image/png' });
}

/** Where a box sits on the page, for notes sent without a screenshot. */
export function describeBox(box: Box, width?: number, height?: number) {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const size = width && height ? ` of a ${Math.round(width)}×${Math.round(height)} view` : '';
  return `area at ${pct(box.x)} from left, ${pct(box.y)} from top, ${pct(box.w)} wide, ${pct(box.h)} tall${size}`;
}

/** The message the annotations become: who it's for, what page, one numbered line per note. */
export function annotationMessage({ agent, title, url, annotations, withImages, width, height }: {
  agent?: string | null; title: string; url?: string | null; annotations: Annotation[]; withImages: boolean; width?: number; height?: number;
}) {
  const head = `${agent ? `@${agent} ` : ''}Please fix ${annotations.length === 1 ? 'this issue' : `these ${annotations.length} issues`} in ${title}${url ? ` (${url})` : ''}:`;
  const lines = annotations.map((a, i) => `${i + 1}. ${a.note.trim() || '(no note)'} — ${withImages ? `see annotation-${i + 1}.png` : describeBox(a.box, width, height)}`);
  return [head, ...lines].join('\n');
}
