'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Code2, Eye, FolderOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { InlineImagesContext, svgDataUrl } from '@/components/chat/inline-images';
import { FileTypeTile } from '@/components/files/file-tiles';
import { parseDelimited, SheetStage } from '@/components/files/sheet-stage';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { JAM_SHEET } from '@/components/jam/jam-work';

interface FileSource {
  sampleBase?: string; local: Map<string, File>; remember: (file: File) => void;
  /** Files the agent uploaded to the private draft, and how to read one. */
  uploaded: ReadonlySet<string>; load?: (file: string) => Promise<Blob>;
}
const Source = createContext<FileSource | null>(null);
const NONE: ReadonlySet<string> = new Set();

export function JamFileSource({ sampleBase, uploaded = NONE, load, children }: {
  sampleBase?: string; uploaded?: ReadonlySet<string>; load?: (file: string) => Promise<Blob>; children: ReactNode;
}) {
  const [local, setLocal] = useState(() => new Map<string, File>());
  function remember(file: File) { setLocal(previous => new Map(previous).set(file.name, file)); }
  // Read each uploaded file once, however many previews show it.
  const cache = useRef(new Map<string, Promise<Blob>>());
  const read = useCallback((file: string): Promise<Blob> => {
    const picked = local.get(file);
    if (picked) return Promise.resolve(picked);
    if (!load || !uploaded.has(file)) return Promise.reject(new Error('not uploaded'));
    let pending = cache.current.get(file);
    if (!pending) {
      pending = load(file);
      cache.current.set(file, pending);
      pending.catch(() => cache.current.delete(file));
    }
    return pending;
  }, [load, local, uploaded]);
  // A summary's `![…](chart.png)` shows the uploaded (or picked) file of that name.
  const names = useMemo(() => new Set([...uploaded, ...local.keys()]), [uploaded, local]);
  const inline = useMemo(() => ({ names, load: read }), [names, read]);
  return <Source.Provider value={{ sampleBase, local, remember, uploaded, load: load ? read : undefined }}>
    <InlineImagesContext.Provider value={inline}>{children}</InlineImagesContext.Provider>
  </Source.Provider>;
}

/** Read one of the draft's files as bytes: picked on the page, uploaded to the private draft, or a sample. */
export function useJamFileReader(): (file: string) => Promise<Blob> {
  const source = useContext(Source);
  return useCallback(async (file: string) => {
    if (!source) throw new Error('no file source');
    const local = source.local.get(file);
    if (local) return local;
    if (source.load && source.uploaded.has(file)) return source.load(file);
    if (!source.sampleBase) throw new Error('not uploaded');
    const response = await fetch(source.sampleBase + '/' + encodeURIComponent(file));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
  }, [source]);
}

type Preview = { kind: 'text'; text: string; clipped: boolean } | { kind: 'page'; html: string } | { kind: 'image' | 'pdf'; url: string } | { kind: 'error'; message: string };
const textLimit = 128 * 1024;
// A web page is shown as the page, not its source, up to this size (the jam's own thumbnail has the same limit).
const pageLimit = 1_500_000;
const pages = /^html?$/i;
const PAGE_WIDTH = 1024;

/**
 * A web page file, rendered. The frame is sealed: the page's own scripts run (so an interactive
 * page works), but with no access to this page, the setup link or the sign-in.
 */
function PageFrame({ html, title, className, style, interactive = true }: { html: string; title: string; className?: string; style?: CSSProperties; interactive?: boolean }) {
  return <iframe srcDoc={html} sandbox="allow-scripts" referrerPolicy="no-referrer" title={title} tabIndex={interactive ? 0 : -1} aria-hidden={interactive ? undefined : true}
    className={className} style={style} data-jam-page-frame="" />;
}

/** The page scaled to its tile's width. */
function PageThumbnail({ html }: { html: string }) {
  const holder = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const scale = width / PAGE_WIDTH;
  return <span ref={holder} className="relative block h-full w-full overflow-hidden bg-white" data-jam-page-thumbnail="">
    {scale > 0 && <PageFrame html={html} title="" interactive={false} className="pointer-events-none absolute left-0 top-0 origin-top-left border-0 bg-white"
      style={{ width: PAGE_WIDTH, height: Math.ceil(PAGE_WIDTH / 1.9), transform: `scale(${scale})` }} />}
  </span>;
}

const images = /^(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const texts = /^(md|markdown|txt|json|jsonl|csv|tsv|log|ya?ml|toml|xml|html?|css|[cm]?[jt]sx?|py|sh|sql|rs|go|java|ini|conf|diff|patch)$/i;

/** `fill`: laid out to fill its container (the setup page's desk) instead of a dialog. */
function Contents({ file, fill = false }: { file: string; fill?: boolean }) {
  const t = useT();
  const source = useContext(Source)!;
  const local = source.local.get(file);
  // Uploaded to the private draft by the agent: read from there, nothing to pick.
  const remote = source.load && source.uploaded.has(file) ? source.load : undefined;
  const [problem, setProblem] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [source_, setSource] = useState(false);
  const ext = file.split('.').pop()?.toLowerCase() || '';
  useEffect(() => {
    if (!local && !remote && !source.sampleBase) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function read() {
      let blob: Blob;
      if (local) blob = local;
      else if (remote) blob = await remote(file);
      else {
        const response = await fetch(source.sampleBase + '/' + encodeURIComponent(file), { signal: controller.signal });
        if (!response.ok) throw new Error(t('jamSetup.sampleFailed'));
        blob = await response.blob();
      }
      if (controller.signal.aborted) return;
      if (images.test(ext) || ext === 'pdf') {
        if (ext === 'pdf' && !(await blob.slice(0, 5).text()).startsWith('%PDF-')) throw new Error(t('jamSetup.notPdf'));
        if (controller.signal.aborted) return;
        if (ext === 'svg') {
          // An SVG can carry script. As a same-origin blob: URL it would run
          // on this site if opened in a new tab; a data: URL can't be opened
          // as a page, and inside <img> it never runs.
          setPreview({ kind: 'image', url: await svgDataUrl(blob) });
          return;
        }
        objectUrl = URL.createObjectURL(blob.slice(0, blob.size, ext === 'pdf' ? 'application/pdf' : blob.type));
        setPreview({ kind: ext === 'pdf' ? 'pdf' : 'image', url: objectUrl });
      } else if (pages.test(ext) && blob.size <= pageLimit) {
        const html = await blob.text();
        if (!controller.signal.aborted) setPreview({ kind: 'page', html });
      } else if (texts.test(ext) || blob.type.startsWith('text/')) {
        const text = await blob.slice(0, textLimit).text();
        if (!controller.signal.aborted) setPreview({ kind: 'text', text, clipped: blob.size > textLimit });
      } else throw new Error(t('jamSetup.noPreview'));
    }
    read().catch(e => { if (!controller.signal.aborted) setPreview({ kind: 'error', message: e.message || t('jamSetup.readFailed') }); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [ext, file, local, remote, source.sampleBase, t]);

  if (!local && !remote && !source.sampleBase) {
    // The file name is bold inside the sentence, wherever the language puts it.
    const [before, after = ''] = t('jamSetup.chooseLocalCopy').split('{file}');
    return <div className={cn('space-y-3 rounded-xl border border-dashed p-5', fill && 'm-4 sm:m-6')} data-jam-file-missing="">
    <FolderOpen className="size-5 text-muted-foreground" /><p className="text-sm">{before}<strong className="break-all">{file}</strong>{after}</p>
    <input type="file" aria-label={t('jamSetup.chooseLocalLabel')} className="max-w-full text-xs file:mr-3 file:cursor-pointer file:rounded-md file:border file:px-3 file:py-2" onChange={e => {
      const picked = e.target.files?.[0];
      if (!picked) return;
      if (picked.name !== file) { setProblem(t('jamSetup.wrongFile')); e.target.value = ''; return; }
      source.remember(picked);
    }} />{problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
  </div>;
  }
  const padded = fill ? 'p-4 sm:p-6' : undefined;
  if (!preview) return <p role="status" className={cn(padded, fill && 'text-sm text-muted-foreground')}>{t('jamSetup.loadingPreview')}</p>;
  if (preview.kind === 'error') return <p role="alert" className={cn(padded, fill && 'text-sm text-muted-foreground')}>{preview.message}</p>;
  if (preview.kind === 'image') return <img src={preview.url} alt={file} className={fill ? 'mx-auto max-h-full max-w-full object-contain p-4' : 'mx-auto max-h-[58dvh] max-w-full rounded-lg object-contain'} onError={() => setPreview({ kind: 'error', message: t('jamSetup.imageFailed') })} />;
  if (preview.kind === 'pdf') return <iframe src={preview.url} title={file} className={fill ? 'h-full min-h-[24rem] w-full' : 'h-[58dvh] w-full rounded-lg border'} />;
  if (preview.kind === 'page' && fill) return <div className="flex h-full min-h-[24rem] flex-col" data-jam-page-preview={source_ ? 'source' : 'page'}>
    {source_ ? <pre className="min-h-0 flex-1 overflow-auto whitespace-pre bg-muted p-4 text-xs leading-relaxed">{preview.html.slice(0, textLimit)}</pre>
      : <PageFrame html={preview.html} title={file} className="min-h-0 w-full flex-1 bg-white" />}
    <div className="flex shrink-0 justify-end border-t px-2 py-1"><Button type="button" variant="ghost" size="xs" className="text-muted-foreground" onClick={() => setSource(v => !v)} data-jam-page-source-toggle="">
      {source_ ? <Eye data-icon="inline-start" /> : <Code2 data-icon="inline-start" />}{t(source_ ? 'jamSetup.viewPage' : 'jamSetup.viewSource')}</Button></div>
  </div>;
  if (preview.kind === 'page') return <div className="space-y-2" data-jam-page-preview={source_ ? 'source' : 'page'}>
    <div className="flex justify-end"><Button type="button" variant="ghost" size="xs" className="text-muted-foreground" onClick={() => setSource(v => !v)} data-jam-page-source-toggle="">
      {source_ ? <Eye data-icon="inline-start" /> : <Code2 data-icon="inline-start" />}{t(source_ ? 'jamSetup.viewPage' : 'jamSetup.viewSource')}</Button></div>
    {source_ ? <pre className="max-h-[62dvh] overflow-auto whitespace-pre rounded-lg bg-muted p-4 text-xs leading-relaxed">{preview.html.slice(0, textLimit)}</pre>
      : <PageFrame html={preview.html} title={file} className="h-[62dvh] w-full rounded-lg border bg-white" />}
  </div>;
  if (preview.kind !== 'text') return null;
  return <div className={padded}>{preview.clipped && <p className="mb-3 text-xs text-muted-foreground">{t('jamSetup.clipped')}</p>}
    {ext === 'csv' || ext === 'tsv' ? <div className="overflow-x-auto"><SheetStage content={preview.text} delimiter={ext === 'csv' ? ',' : '\t'} /></div>
      : ext === 'md' || ext === 'markdown' ? <div className="break-words"><MarkdownContent content={preview.text} agentNames={[]} textOnlyImages /></div>
      : <pre className="overflow-x-auto whitespace-pre rounded-lg bg-muted p-4 text-xs leading-relaxed">{preview.text}</pre>}</div>;
}

/**
 * The same preview the dialog shows, laid on the setup page's desk: a card that fills the
 * space it is given (a web page runs in the same sealed frame, at full height).
 */
export function JamFileInline({ file, note, className }: {
  file: string;
  /** Beside the file name ("not shared"); with no note the card has no header. */
  note?: ReactNode;
  className?: string;
}) {
  return <section aria-label={file} className={cn('mx-auto flex h-full min-h-[24rem] w-full max-w-[960px] flex-col overflow-hidden', JAM_SHEET, className)} data-jam-file-inline={file}>
    {note && <header className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b px-4 py-2 text-xs text-muted-foreground">
      <span className="min-w-0 truncate font-mono text-foreground">{file}</span>{note}</header>}
    <div className="min-h-0 flex-1 overflow-auto"><Contents key={file} file={file} fill /></div>
  </section>;
}

export { svgDataUrl };

export function JamFileThumbnail({ file }: { file: string }) {
  const source = useContext(Source)!;
  const local = source.local.get(file);
  const ext = file.split('.').pop()?.toLowerCase() || '';
  const sample = source.sampleBase && source.sampleBase + '/' + encodeURIComponent(file);
  const remote = !local && source.load && source.uploaded.has(file) ? source.load : undefined;
  const [image, setImage] = useState('');
  const [failed, setFailed] = useState(false);
  const [excerpt, setExcerpt] = useState('');
  const [page, setPage] = useState('');
  useEffect(() => {
    setFailed(false);
    if (images.test(ext) && local) {
      if (ext === 'svg') {
        let active = true;
        void svgDataUrl(local).then(url => { if (active) setImage(url); }).catch(() => setFailed(true));
        return () => { active = false; };
      }
      const url = URL.createObjectURL(local);
      setImage(url);
      return () => URL.revokeObjectURL(url);
    }
    if (images.test(ext) && remote) {
      let active = true;
      let made: string | undefined;
      remote(file).then(async blob => {
        if (!active) return;
        if (ext === 'svg') { const data = await svgDataUrl(blob); if (active) setImage(data); return; }
        made = URL.createObjectURL(blob);
        setImage(made);
      }).catch(() => { if (active) setFailed(true); });
      return () => { active = false; if (made) URL.revokeObjectURL(made); };
    }
    if (!texts.test(ext) || (!local && !sample && !remote)) return;
    const controller = new AbortController();
    async function read() {
      let blob = local as Blob | undefined;
      if (!blob && remote) blob = await remote(file);
      else if (!blob && sample) {
        const response = await fetch(sample, { signal: controller.signal });
        if (!response.ok) return;
        blob = await response.blob();
      }
      if (blob && pages.test(ext) && blob.size <= pageLimit) {
        const html = await blob.text();
        if (!controller.signal.aborted) setPage(html);
        return;
      }
      const text = await blob?.slice(0, 2400).text();
      if (!controller.signal.aborted) setExcerpt(text || '');
    }
    read().catch(() => {});
    return () => controller.abort();
  }, [ext, file, local, remote, sample]);
  const src = images.test(ext) ? image || sample : ext === 'pdf' && sample ? sample + '.png' : undefined;
  if (src && !failed) return <img src={src} alt="" loading="lazy" onError={() => setFailed(true)}
    className="h-full w-full object-contain p-2 transition-transform motion-safe:group-hover:scale-[1.03]" />;
  if (page) return <PageThumbnail html={page} />;
  if (excerpt) {
    if (ext === 'csv' || ext === 'tsv') return <span className="block w-full overflow-hidden rounded border bg-background text-[9px]">
      {parseDelimited(excerpt, ext === 'csv' ? ',' : '\t').slice(0, 5).map((row, i) => <span key={i} className={`grid grid-cols-3 border-b last:border-0 ${i === 0 ? 'bg-muted font-semibold' : ''}`}>
        {row.slice(0, 3).map((value, j) => <span className="truncate border-r p-1.5" key={j}>{value}</span>)}</span>)}</span>;
    if (ext === 'md' || ext === 'markdown') {
      const [heading, ...lines] = excerpt.trim().split('\n');
      return <span className="block h-full w-full overflow-hidden rounded-t-md border bg-background p-3 shadow-xs"><strong className="line-clamp-2 text-xs">{heading.replace(/^#+\s*/, '')}</strong>
        <span className="mt-2 line-clamp-4 whitespace-pre-line text-[10px] leading-relaxed text-muted-foreground">{lines.join('\n').trim()}</span></span>;
    }
    return <span className="block h-full w-full overflow-hidden whitespace-pre rounded-md border bg-background p-2.5 font-mono text-[10px] leading-relaxed">{excerpt}</span>;
  }
  // No bytes to show yet (they're uploaded after the jam is created): the same
  // type tile the jam's artifact shelf uses.
  return <FileTypeTile contentType={undefined} filename={file} className="h-full max-h-24 w-full max-w-36 rounded-md shadow-none" />;
}

export function JamFilePreview({ file, children, gallery, className }: {
  file: string; children?: ReactNode; gallery?: string[];
  /** Replaces the trigger's own look (the setup list's "View"). */
  className?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState(file);
  const position = gallery?.indexOf(current) ?? -1;
  function step(delta: number) {
    const next = gallery?.[position + delta];
    if (next) setCurrent(next);
  }
  return <Dialog open={open} onOpenChange={value => { if (value) setCurrent(file); setOpen(value); }}><DialogTrigger asChild>
    {children ? <button type="button" aria-label={t('jamSetup.previewFile', { name: file })} className={className ?? (gallery ? 'group block w-full text-left focus-visible:ring-2 focus-visible:ring-inset' : 'inline-flex min-w-0 items-center gap-2 text-left hover:underline')}>{children}</button>
      : <Button type="button" size="sm" variant="outline" aria-label={t('jamSetup.previewFile', { name: file })}><Eye /><span>{t('jamSetup.preview')}</span></Button>}
  </DialogTrigger><DialogContent className="sm:max-w-3xl" onKeyDown={event => {
    if (!gallery || event.target instanceof HTMLInputElement) return;
    // Arrow keys scroll wide code and tables; only page when focus isn't in one.
    if (event.target instanceof Element && event.target.closest('pre, table, .overflow-x-auto')) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); step(event.key === 'ArrowLeft' ? -1 : 1);
    }
  }}>
    <DialogHeader><DialogTitle className="break-all">{current}</DialogTitle><DialogDescription>{t('jamSetup.artifactPreview')}</DialogDescription></DialogHeader>
    <DialogBody>{open && <Contents key={current} file={current} />}</DialogBody>
    {gallery && gallery.length > 1 && <div className="flex items-center justify-between border-t px-5 py-3">
      <Button type="button" variant="outline" size="sm" disabled={position <= 0} onClick={() => step(-1)}><ChevronLeft />{t('jamSetup.previous')}</Button>
      <span aria-live="polite" className="text-xs tabular-nums text-muted-foreground">{t('jamSetup.position', { index: position + 1, total: gallery.length })}</span>
      <Button type="button" variant="outline" size="sm" disabled={position >= gallery.length - 1} onClick={() => step(1)}>{t('jamSetup.next')}<ChevronRight /></Button>
    </div>}
  </DialogContent></Dialog>;
}
