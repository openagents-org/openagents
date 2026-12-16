'use client';

import { ArtifactComments, useArtifactComments, type ArtifactCommentsSetup } from './artifact-comments';
import { aboutArea, findTextRange, parseAbout, tellAnnotator, withAnnotator, type AnnotatorMessage, type Area } from '@/lib/jam-annotate';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Download, ExternalLink, Eye, EyeOff, Globe, X, MessageSquare, SquareDashedMousePointer } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ArtifactBody, readArtifactResponse, type LoadedArtifact } from '@/components/artifacts/artifact-body';
import { ScreenshotThumbnail } from '@/components/artifacts/browser-thumbnail';
import type { AttachmentSource, MessageAttachment } from '@/components/chat/message-attachments';
import { getFileIcon } from '@/components/files/file-utils';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { useT } from '@/lib/i18n';
import type { ShareFile, ShareResourceSource, ShareResources } from '@/lib/share-resources';
import { cn } from '@/lib/utils';
import { isAudioFile, isVideoFile } from './share-artifact-thumb';
import { useShareFileUrl } from './use-share-resources';

/** What the artifact viewer has open. Attachments may not be in the shelf, so the file carries its own name and type. */
export type ShareSelection =
  | { kind: 'file'; id: string; name: string; contentType: string; size?: number }
  | { kind: 'browser'; id: string; title: string; url: string };

export function fileSelection(file: Pick<ShareFile, 'id' | 'name' | 'contentType' | 'size'>): ShareSelection {
  return { kind: 'file', id: file.id, name: file.name, contentType: file.contentType, size: file.size };
}

/** An image from the thread, fetched with the link's credentials into a blob URL. */
export function ShareImage({ source, fileId, alt, className, onFailed }: {
  source: ShareResourceSource;
  fileId: string;
  alt: string;
  className?: string;
  onFailed?: () => void;
}) {
  const { url, failed } = useShareFileUrl(source, fileId);
  useEffect(() => { if (failed) onFailed?.(); }, [failed, onFailed]);
  if (failed) return null;
  if (!url) return <span className={cn('block h-20 w-32 animate-pulse rounded bg-muted', className)} aria-label={alt} role="img" />;
  return <img src={url} alt={alt} className={className} loading="lazy" />;
}

/** Download one of the thread's files under its own name. */
export async function downloadShareFile(source: ShareResourceSource, fileId: string, filename: string) {
  const res = await source.fetchFile(fileId);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Message attachments on a share page: link-scoped bytes, opened in the share viewer. */
export function shareAttachmentSource(source: ShareResourceSource, open: (selection: ShareSelection) => void): AttachmentSource {
  return {
    image: (item: MessageAttachment, props) => <ShareImage source={source} fileId={item.fileId} alt={props.alt} className={props.className} />,
    open: (item) => open({ kind: 'file', id: item.fileId, name: item.filename, contentType: item.contentType }),
    download: (item) => { void downloadShareFile(source, item.fileId, item.filename).catch(() => {}); },
    readOnly: true,
  };
}

// ── Viewer ──

/** A file action at the end of the Artifacts row: quiet text. */
const TOOL = 'inline-flex items-center rounded px-2 py-1 text-[13px] whitespace-nowrap text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:bg-muted';

/**
 * The artifact viewer: the workspace panel's header and body for one file or
 * browser session of the shared thread. Files render client-side from
 * link-scoped bytes (HTML in a sandboxed frame without same-origin); a
 * browser session is a screenshot that refreshes while open, view only.
 */
export function ShareArtifactViewer({ source, selection, onClose, guestsSee, onGuestsSeeChange, comments, toolbar, commentsDock }: {
  /** Desktop jam page: the file's comments show in the Comments tab beside the conversation (`host`)
   * instead of under the file; `show` brings that tab forward, `onCount` tells it how many are open. */
  commentsDock?: { host: HTMLElement | null; show: () => void; onCount: (open: number) => void };
  /** Desktop jam page: the file's actions sit at the end of the Artifacts row (this element) and the
   * viewer has no header of its own. Null while that row isn't there yet; absent: the usual header. */
  toolbar?: HTMLElement | null;
  source: ShareResourceSource;
  selection: ShareSelection;
  /** Comments on the open file: shown under it, for everyone in the jam. */
  comments?: ArtifactCommentsSetup | null;
  onClose: () => void;
  /** Owner page: guests see this artifact open. */
  guestsSee?: boolean;
  /** Owner page: show it to guests, or stop (it stays open for the owner). */
  onGuestsSeeChange?: (see: boolean) => void;
}) {
  const t = useT();
  const title = selection.kind === 'file' ? selection.name : (selection.title || selection.url);
  const download = selection.kind === 'file'
    ? () => { void downloadShareFile(source, selection.id, selection.name).catch(() => {}); }
    : null;
  // Comments belong to the file by name, so a newer version of it keeps them.
  const commentsOn = comments && selection.kind === 'file' ? selection.name : null;
  const commentState = useArtifactComments(comments?.client, commentsOn);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const openCount = commentState.comments.filter((c) => !c.resolved).length;
  const dockCount = commentsDock?.onCount;
  useEffect(() => {
    if (!dockCount) return;
    dockCount(commentsOn ? openCount : 0);
    return () => dockCount(0);
  }, [dockCount, commentsOn, openCount]);
  // Pointing a comment at part of the artifact: a selected passage, or a box dragged over a web page or image.
  const bodyRef = useRef<HTMLDivElement>(null);
  const canAnnotate = !!commentsOn && !!comments?.canComment;
  const fileKind = selection.kind !== 'file' ? null
    : /html/i.test(selection.contentType || '') || /\.html?$/i.test(selection.name) ? 'html'
    : (selection.contentType || '').startsWith('image/') ? 'image' : 'text';
  const [selected, setSelected] = useState<string | null>(null);
  const [seed, setSeed] = useState<{ text: string; nonce: number } | null>(null);
  const [areaMode, setAreaMode] = useState(false);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [flash, setFlash] = useState<Area | null>(null);
  const frame = () => bodyRef.current?.querySelector<HTMLIFrameElement>('iframe[data-artifact-html]') ?? null;
  const image = () => bodyRef.current?.querySelector<HTMLImageElement>('img') ?? null;
  const commentOn = (about: string) => { setSeed({ text: about, nonce: Date.now() }); setSelected(null); setCommentsOpen(true); commentsDock?.show(); };
  const fileKey = selection.kind === 'file' ? selection.id : '';
  useEffect(() => { setSelected(null); setAreaMode(false); setDrag(null); setFlash(null); }, [fileKey]);
  // What the helper inside a web page's frame reports (the jam page can't look into that frame).
  useEffect(() => {
    if (!canAnnotate || fileKind !== 'html') return;
    const onMessage = (event: MessageEvent) => {
      const message = event.data as AnnotatorMessage | null;
      if (!message || message.oaAnnotate !== true || event.source !== frame()?.contentWindow) return;
      if (message.type === 'selection' && typeof message.text === 'string') setSelected(message.text.slice(0, 500));
      else if (message.type === 'area') { setAreaMode(false); commentOn(aboutArea(message, String(message.text || ''))); }
      else if (message.type === 'area-cancelled') setAreaMode(false);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canAnnotate, fileKind, fileKey]);
  const toggleArea = () => {
    const next = !areaMode;
    setAreaMode(next); setSelected(null);
    if (fileKind === 'html') tellAnnotator(frame(), { type: 'area-mode', on: next });
  };
  // Text rendered by the jam page itself (markdown, code, plain text): the browser's own selection.
  const readSelection = () => {
    if (!canAnnotate || fileKind !== 'text') return;
    const picked = window.getSelection();
    const text = picked?.toString().replace(/\s+/g, ' ').trim() ?? '';
    setSelected(text.length > 1 && picked?.anchorNode && bodyRef.current?.contains(picked.anchorNode) ? text.slice(0, 500) : null);
  };
  // A comment's spot, shown again in the artifact.
  const showSpot = (about: string) => {
    const { text, area } = parseAbout(about);
    if (fileKind === 'html') {
      if (area) tellAnnotator(frame(), { type: 'show', ...area }); else if (text) tellAnnotator(frame(), { type: 'find', text });
    } else if (fileKind === 'image' && area) {
      setFlash(area); setTimeout(() => setFlash(null), 4000);
    } else if (text && bodyRef.current) {
      const range = findTextRange(bodyRef.current, text);
      if (!range) return;
      const picked = window.getSelection();
      picked?.removeAllRanges(); picked?.addRange(range);
      (range.startContainer.parentElement ?? bodyRef.current).scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };
  // A box over an image is drawn here; its place is kept relative to the picture.
  const imageBox = (area: Area | null) => {
    const img = image(), host = bodyRef.current;
    if (!area || !img || !host) return null;
    const a = img.getBoundingClientRect(), b = host.getBoundingClientRect();
    return { left: a.left - b.left + area.x * a.width, top: a.top - b.top + area.y * a.height, width: area.w * a.width, height: area.h * a.height };
  };
  const endDrag = () => {
    const img = image();
    if (drag && img) {
      const r = img.getBoundingClientRect();
      const left = Math.max(r.left, Math.min(drag.x0, drag.x1)), top = Math.max(r.top, Math.min(drag.y0, drag.y1));
      const right = Math.min(r.right, Math.max(drag.x0, drag.x1)), bottom = Math.min(r.bottom, Math.max(drag.y0, drag.y1));
      if (right - left > 8 && bottom - top > 8) {
        commentOn(aboutArea({ x: (left - r.left) / r.width, y: (top - r.top) / r.height, w: (right - left) / r.width, h: (bottom - top) / r.height }));
        setAreaMode(false);
      }
    }
    setDrag(null);
  };
  const flashBox = fileKind === 'image' ? imageBox(flash) : null;
  return (
    <div className={cn('flex h-full min-h-0 flex-col', toolbar === undefined ? 'bg-background' : 'bg-[var(--jam-paper,var(--card))]')} data-share-viewer={selection.kind}>
      {toolbar && createPortal(
        <>
          {onGuestsSeeChange && (
            <button type="button" role="switch" aria-checked={!!guestsSee} className={cn(TOOL, 'gap-2')} onClick={() => onGuestsSeeChange(!guestsSee)} data-guests-see={guestsSee ? 'on' : 'off'}>
              {t('shareJam.showGuests')}
              <span className={cn('relative h-[18px] w-8 shrink-0 rounded-full transition-colors', guestsSee ? 'bg-violet-700 dark:bg-violet-400' : 'bg-border')} aria-hidden="true">
                <span className={cn('absolute top-0.5 size-3.5 rounded-full bg-background transition-[left]', guestsSee ? 'left-4' : 'left-0.5')} />
              </span>
            </button>
          )}
          {!commentsDock && canAnnotate && (fileKind === 'html' || fileKind === 'image') && (
            <button type="button" className={cn(TOOL, areaMode && 'text-violet-700 dark:text-violet-300')} aria-pressed={areaMode} title={t('jamComments.selectAreaHint')} onClick={toggleArea} data-artifact-select-area={areaMode ? 'on' : 'off'}>{t('jamComments.selectArea')}</button>
          )}
          {commentsOn && (
            <button type="button" className={cn(TOOL, !commentsDock && commentsOpen && 'text-violet-700 dark:text-violet-300')} aria-expanded={commentsDock ? undefined : commentsOpen} onClick={() => { if (commentsDock) commentsDock.show(); else setCommentsOpen((v) => !v); }} data-artifact-comments-toggle="">
              {openCount > 0 ? t('jamComments.open', { count: openCount }) : t('jamComments.openEmpty')}
            </button>
          )}
          {download && <button type="button" className={TOOL} onClick={download} data-share-download="">{t('artifactPanel.download')}</button>}
          {selection.kind === 'browser' && selection.url && /^https?:\/\//i.test(selection.url) && (
            <a href={selection.url} target="_blank" rel="noopener noreferrer" className={TOOL} title={selection.url}>{t('jamPage.openPage')}</a>
          )}
          <button type="button" className={cn(TOOL, 'px-1.5')} onClick={onClose} aria-label={t('artifactPanel.close')} title={t('artifactPanel.close')} data-share-viewer-close=""><X className="size-3.5" aria-hidden="true" /></button>
        </>,
        toolbar,
      )}
      {toolbar === undefined && (
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
          {selection.kind === 'file' ? getFileIcon(selection.contentType, selection.name) : <Globe className="size-4 shrink-0 text-muted-foreground" />}
          <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={title}>{title}</span>
          {onGuestsSeeChange && (guestsSee ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" size="sm" className="shrink-0 gap-1 rounded-full" data-guests-see="on">
                  <Eye data-icon="inline-start" /><span className="hidden sm:inline">{t('shareJam.guestsSeeThis')}</span><ChevronDown className="size-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => onGuestsSeeChange(false)} data-guests-see-hide=""><EyeOff />{t('shareJam.dontShowGuests')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button variant="ghost" size="sm" className="shrink-0 text-muted-foreground" onClick={() => onGuestsSeeChange(true)} data-guests-see="off">
              <Eye data-icon="inline-start" /><span className="hidden sm:inline">{t('shareJam.showGuests')}</span>
            </Button>
          ))}
          {canAnnotate && (fileKind === 'html' || fileKind === 'image') && (
            <WithTooltip label={t('jamComments.selectAreaHint')}>
              <Button variant={areaMode ? 'secondary' : 'ghost'} size="sm" className="shrink-0 gap-1.5" aria-pressed={areaMode} onClick={toggleArea} data-artifact-select-area={areaMode ? 'on' : 'off'}>
                <SquareDashedMousePointer data-icon="inline-start" /><span className="hidden sm:inline">{t('jamComments.selectArea')}</span>
              </Button>
            </WithTooltip>
          )}
          {commentsOn && (
            <Button variant={commentsOpen ? 'secondary' : 'ghost'} size="sm" className="shrink-0 gap-1.5" aria-expanded={commentsOpen} aria-label={openCount > 0 ? t('jamComments.open', { count: openCount }) : t('jamComments.openEmpty')} onClick={() => setCommentsOpen((v) => !v)} data-artifact-comments-toggle="">
              <MessageSquare data-icon="inline-start" />
              <span className="hidden sm:inline">{openCount > 0 ? t('jamComments.open', { count: openCount }) : t('jamComments.openEmpty')}</span>
              {openCount > 0 && <span className="tabular-nums sm:hidden">{openCount}</span>}
            </Button>
          )}
          {download && (
            <WithTooltip label={t('artifactPanel.download')}>
              <Button variant="ghost" size="icon-sm" onClick={download} aria-label={t('artifactPanel.download')} data-share-download=""><Download /></Button>
            </WithTooltip>
          )}
          {selection.kind === 'browser' && selection.url && /^https?:\/\//i.test(selection.url) && (
            <WithTooltip label={selection.url}>
              <Button variant="ghost" size="icon-sm" asChild aria-label={selection.url}>
                <a href={selection.url} target="_blank" rel="noopener noreferrer"><ExternalLink /></a>
              </Button>
            </WithTooltip>
          )}
          <WithTooltip label={t('artifactPanel.close')}>
            <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t('artifactPanel.close')} data-share-viewer-close=""><X /></Button>
          </WithTooltip>
        </header>
      )}
      {canAnnotate && (selected || areaMode) && (
        <div className="flex shrink-0 items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs" data-artifact-annotate-bar={areaMode ? 'area' : 'selection'}>
          {areaMode ? <span className="min-w-0 flex-1 text-muted-foreground">{t('jamComments.areaHint')}</span> : <>
            <span className="min-w-0 flex-1 truncate text-muted-foreground" data-artifact-selected="">{t('jamComments.selected', { text: selected ?? '' })}</span>
            <Button size="xs" onClick={() => commentOn(selected ?? '')} data-artifact-comment-selection=""><MessageSquare data-icon="inline-start" />{t('jamComments.commentOnThis')}</Button>
          </>}
          <Button size="icon-xs" variant="ghost" aria-label={t('common.cancel')} onClick={() => { if (areaMode) toggleArea(); else setSelected(null); }}><X /></Button>
        </div>
      )}
      <div className="relative min-h-0 flex-1" ref={bodyRef} onMouseUp={readSelection} onKeyUp={readSelection}>
        {selection.kind === 'file'
          ? <ShareFileBody key={`${source.key}:${selection.id}`} source={source} selection={selection} onDownload={download!} annotate={canAnnotate} />
          : (
            <div className="flex h-full flex-col">
              <div className="min-h-0 flex-1 overflow-auto bg-muted/30 p-3">
                <ScreenshotThumbnail key={selection.id} cacheKey={`${source.key}:${selection.id}:viewer`} fetchScreenshot={(signal) => source.fetchScreenshot(selection.id, signal)}
                  title={title} enabled refreshMs={5000} className="h-auto rounded-md border bg-background" imageClassName="h-auto object-contain" />
              </div>
              <p className="shrink-0 truncate border-t px-3 py-2 text-xs text-muted-foreground" title={selection.url}>{selection.url}</p>
            </div>
          )}
        {/* Dragging a box over a picture (a web page's own helper does this inside its frame). */}
        {areaMode && fileKind === 'image' && (
          <div className="absolute inset-0 z-10 cursor-crosshair touch-none bg-violet-600/5" data-artifact-area-layer=""
            onPointerDown={(e) => { e.currentTarget.setPointerCapture?.(e.pointerId); setDrag({ x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY }); }}
            onPointerMove={(e) => setDrag((now) => (now ? { ...now, x1: e.clientX, y1: e.clientY } : now))}
            onPointerUp={endDrag}>
            {drag && bodyRef.current && (() => {
              const host = bodyRef.current.getBoundingClientRect();
              return <div className="pointer-events-none absolute rounded-sm border-2 border-violet-600 bg-violet-600/15" style={{
                left: Math.min(drag.x0, drag.x1) - host.left, top: Math.min(drag.y0, drag.y1) - host.top, width: Math.abs(drag.x1 - drag.x0), height: Math.abs(drag.y1 - drag.y0) }} />;
            })()}
          </div>
        )}
        {flashBox && <div className="pointer-events-none absolute z-10 rounded border-2 border-violet-600 bg-violet-600/20" style={flashBox} data-artifact-area-flash="" />}
      </div>
      {commentsOn && comments && commentsDock?.host && createPortal(
        <div className="flex min-h-0 flex-1 flex-col" data-artifact-comments-panel="docked">
          <ArtifactComments artifact={commentsOn} setup={comments} state={commentState} seed={seed} onShow={showSpot}
            pickArea={canAnnotate && (fileKind === 'html' || fileKind === 'image') ? { on: areaMode, toggle: toggleArea } : null} />
        </div>,
        commentsDock.host,
      )}
      {commentsOn && commentsOpen && comments && !commentsDock && (
        <div className="flex h-[44%] min-h-48 shrink-0 flex-col border-t bg-muted/20" data-artifact-comments-panel="">
          <ArtifactComments artifact={commentsOn} setup={comments} state={commentState} seed={seed} onShow={showSpot} />
        </div>
      )}
    </div>
  );
}

export function ShareFileBody({ source, selection, onDownload, annotate = false }: {
  source: ShareResourceSource;
  selection: Extract<ShareSelection, { kind: 'file' }>;
  onDownload: () => void;
  /** People here may comment: a web page's preview gets the helper that reports what they select. */
  annotate?: boolean;
}) {
  const [loaded, setLoaded] = useState<LoadedArtifact | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    let objectUrl: string | undefined;
    source.fetchFile(selection.id, abort.signal)
      .then((res) => readArtifactResponse(res, { contentType: selection.contentType, filename: selection.name, size: selection.size }, abort.signal))
      .then((result) => {
        if (!result) return;
        objectUrl = result.url;
        if (abort.signal.aborted) { if (objectUrl) URL.revokeObjectURL(objectUrl); return; }
        setLoaded(result);
      })
      .catch(() => { if (!abort.signal.aborted) setLoaded({ failed: true }); });
    return () => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [source, selection.id, selection.contentType, selection.name, selection.size]);
  if (!loaded) return <div className="flex h-full items-center justify-center"><Spinner className="size-5 text-muted-foreground" /></div>;
  // A web project needs the workspace's project host; on a share page it is a download.
  const body = loaded.type === 'project' ? { failed: false, type: 'application/octet-stream' }
    : annotate && loaded.type === 'html' && typeof loaded.text === 'string' ? { ...loaded, text: withAnnotator(loaded.text) } : loaded;
  // Video and sound play here (the workspace's viewer offers them as a download).
  if (!body.failed && body.url && isVideoFile(body.type, selection.name)) {
    return (
      <div className="flex h-full items-center justify-center bg-black" data-artifact-video="">
        <video key={body.url} src={body.url} controls playsInline preload="metadata" className="max-h-full max-w-full" aria-label={selection.name} />
      </div>
    );
  }
  if (!body.failed && body.url && isAudioFile(body.type, selection.name)) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-artifact-audio="">
        <p className="text-sm text-muted-foreground">{selection.name}</p>
        <audio key={body.url} src={body.url} controls preload="metadata" className="w-full max-w-md" aria-label={selection.name} />
      </div>
    );
  }
  return <ArtifactBody loaded={body} filename={selection.name} onDownload={onDownload} />;
}

/** The selection's identity, for keys and comparisons. */
export function selectionKey(selection: ShareSelection | null): string {
  return selection ? `${selection.kind}:${selection.id}` : '';
}

/** Keep the open browser session's title/URL current as the shelf refreshes. */
export function useFreshSelection(selection: ShareSelection | null, resources: ShareResources): ShareSelection | null {
  return useMemo(() => {
    if (selection?.kind !== 'browser') return selection;
    const tab = resources.browsers.find((b) => b.id === selection.id);
    return tab ? { kind: 'browser', id: tab.id, title: tab.title, url: tab.url } : selection;
  }, [selection, resources.browsers]);
}
