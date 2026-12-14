'use client';

import { useEffect, useRef, useState } from 'react';
import { CalendarClock, Globe, Play } from 'lucide-react';
import { ScreenshotThumbnail } from '@/components/artifacts/browser-thumbnail';
import { FileTypeTile } from '@/components/files/file-tiles';
import type { ShareFile, ShareResourceSource } from '@/lib/share-resources';
import { cn } from '@/lib/utils';
import { useShareFileUrl } from './use-share-resources';

/**
 * The small preview on an artifact's tile in a jam: the picture itself, a video's first frame,
 * a web page drawn small, a browser session's screenshot; any other file shows its type.
 * Bytes come through the link, so nothing here needs a workspace sign-in.
 */

/** Larger files keep their type tile: a tile is not worth that download. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 30 * 1024 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;
/** A web page is laid out this wide, then drawn at tile size. */
const PAGE_WIDTH = 1040;

export function isVideoFile(contentType: string | null | undefined, name: string): boolean {
  return (contentType || '').startsWith('video/') || /\.(mp4|m4v|webm|mov|ogv)$/i.test(name);
}

export function isAudioFile(contentType: string | null | undefined, name: string): boolean {
  return (contentType || '').startsWith('audio/') || /\.(mp3|wav|m4a|ogg|oga|flac|aac)$/i.test(name);
}

function thumbKind(file: Pick<ShareFile, 'name' | 'contentType' | 'size'>): 'image' | 'video' | 'page' | null {
  const type = (file.contentType || '').toLowerCase();
  if (isVideoFile(type, file.name)) return file.size <= MAX_VIDEO_BYTES ? 'video' : null;
  if (/text\/html/.test(type) || /\.html?$/i.test(file.name)) return file.size <= MAX_PAGE_BYTES ? 'page' : null;
  const image = type ? type.startsWith('image/') && !/heic|heif|tiff?/.test(type) : /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(file.name);
  return image && file.size <= MAX_IMAGE_BYTES ? 'image' : null;
}

/** True once the element has come near the visible part of the row; previews load only then. */
function useSeen<T extends Element>() {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    if (typeof IntersectionObserver === 'undefined') { setSeen(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setSeen(true); observer.disconnect(); }
    }, { rootMargin: '200px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [seen]);
  return { ref, seen };
}

const BOX = 'relative block h-full w-full overflow-hidden';
const TYPE_TILE = 'h-full w-full rounded-none border-0 shadow-none [&>span]:hidden [&>svg]:size-5 [&>svg]:translate-y-0';

export function ShareFileThumb({ source, file }: { source: ShareResourceSource; file: Pick<ShareFile, 'id' | 'name' | 'contentType' | 'size'> }) {
  const kind = thumbKind(file);
  const { ref, seen } = useSeen<HTMLSpanElement>();
  const [broken, setBroken] = useState(false);
  const [shown, setShown] = useState(false);
  const { url, failed } = useShareFileUrl(source, file.id, !!kind && kind !== 'page' && seen);
  const page = usePageText(source, file.id, kind === 'page' && seen);
  const video = isVideoFile(file.contentType, file.name);
  const stand = <FileTypeTile contentType={file.contentType} filename={file.name} className={TYPE_TILE} />;
  const live = !!kind && !broken && !failed && !page.failed;
  return (
    <span ref={ref} className={BOX} data-jam-thumb={live ? kind : 'type'}>
      {(!live || !shown) && <span className={cn('absolute inset-0 flex', live && 'animate-pulse')} aria-hidden="true">{stand}</span>}
      {live && kind === 'image' && url && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" decoding="async" onLoad={() => setShown(true)} onError={() => setBroken(true)}
          className={cn('absolute inset-0 size-full object-cover transition-opacity duration-200', shown ? 'opacity-100' : 'opacity-0')} />
      )}
      {live && kind === 'video' && url && (
        <video src={`${url}#t=0.1`} muted playsInline preload="metadata" tabIndex={-1} aria-hidden="true"
          onLoadedData={() => setShown(true)} onError={() => setBroken(true)}
          className={cn('pointer-events-none absolute inset-0 size-full bg-black object-cover transition-opacity duration-200', shown ? 'opacity-100' : 'opacity-0')} />
      )}
      {live && kind === 'page' && page.text !== null && <PageThumb text={page.text} onShown={() => setShown(true)} shown={shown} />}
      {video && (
        <span className="absolute inset-0 grid place-items-center" aria-hidden="true">
          <span className="grid size-5 place-items-center rounded-full bg-black/60 text-white"><Play className="size-2.5 translate-x-px fill-current" /></span>
        </span>
      )}
    </span>
  );
}

function usePageText(source: ShareResourceSource, fileId: string, enabled: boolean) {
  const [state, setState] = useState<{ key: string; text?: string; failed?: boolean }>({ key: '' });
  const key = enabled ? `${source.key}:${fileId}` : '';
  const sourceRef = useRef(source);
  sourceRef.current = source;
  useEffect(() => {
    if (!key) return;
    const abort = new AbortController();
    sourceRef.current.fetchFile(fileId, abort.signal)
      .then((res) => res.text())
      .then((text) => { if (!abort.signal.aborted) setState({ key, text }); })
      .catch(() => { if (!abort.signal.aborted) setState({ key, failed: true }); });
    return () => abort.abort();
  }, [key, fileId]);
  const current = state.key === key ? state : null;
  return { text: current?.text ?? null, failed: !!current?.failed };
}

/** The page in a frame with no rights (no scripts, no same-origin), laid out wide and scaled down to the tile. */
function PageThumb({ text, shown, onShown }: { text: string; shown: boolean; onShown: () => void }) {
  const host = useRef<HTMLSpanElement>(null);
  const [scale, setScale] = useState(0);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const measure = () => setScale(el.clientWidth / PAGE_WIDTH);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <span ref={host} className={cn('absolute inset-0 overflow-hidden bg-white transition-opacity duration-200', shown ? 'opacity-100' : 'opacity-0')} aria-hidden="true">
      {scale > 0 && (
        <iframe srcDoc={text} sandbox="" referrerPolicy="no-referrer" tabIndex={-1} scrolling="no" title="" onLoad={onShown}
          className="pointer-events-none absolute top-0 left-0 origin-top-left border-0"
          style={{ width: PAGE_WIDTH, height: Math.ceil((host.current?.clientHeight || 60) / scale), transform: `scale(${scale})` }} />
      )}
    </span>
  );
}

/** A browser session's tile: its screenshot, refreshed while on screen. */
export function ShareBrowserThumb({ source, id, title }: { source: ShareResourceSource; id: string; title: string }) {
  return (
    <span className={cn(BOX, 'grid place-items-center bg-muted text-muted-foreground')} data-jam-thumb="browser">
      <Globe className="size-4" aria-hidden="true" />
      <ScreenshotThumbnail cacheKey={`${source.key}:${id}:tile`} fetchScreenshot={(signal) => source.fetchScreenshot(id, signal)}
        title={title} enabled className="absolute inset-0 h-full border-0" />
    </span>
  );
}

export function ShareRoutineThumb() {
  return <span className={cn(BOX, 'grid place-items-center bg-muted text-muted-foreground')} data-jam-thumb="routine"><CalendarClock className="size-4" aria-hidden="true" /></span>;
}
