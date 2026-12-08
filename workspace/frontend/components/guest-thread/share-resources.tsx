'use client';

import { ArtifactComments, useArtifactComments, type ArtifactCommentsSetup } from './artifact-comments';
import { aboutArea, findTextRange, parseAbout, tellAnnotator, withAnnotator, type AnnotatorMessage, type Area } from '@/lib/jam-annotate';
import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Bot, CalendarClock, ChevronDown, Download, ExternalLink, Eye, EyeOff, Globe, Layers, X, MessageSquare, SquareDashedMousePointer } from 'lucide-react';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/responsive-dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { ArtifactBody, readArtifactResponse, type LoadedArtifact } from '@/components/artifacts/artifact-body';
import { ScreenshotThumbnail } from '@/components/artifacts/browser-thumbnail';
import type { AttachmentSource, MessageAttachment } from '@/components/chat/message-attachments';
import { RESOURCE_ROW, ResourceShelf } from '@/components/chat/thread-resource-shelf';
import { ResourceTile, RoutineResourceTile } from '@/components/chat/thread-resource-tiles';
import { useDragScroll } from '@/components/chat/use-drag-scroll';
import { canThumbnail, FileTypeTile } from '@/components/files/file-tiles';
import { getFileIcon } from '@/components/files/file-utils';
import { useRoutineFormat } from '@/components/routines/use-routine-format';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { TabsContent } from '@/components/ui/tabs';
import { WithTooltip } from '@/components/ui/with-tooltip';
import type { GuestThreadAgent } from '@/lib/guest-thread-api';
import { agentDisplayName, agentTypeLabel, type JamTopicSummary } from '@/lib/guest-thread';
import { useT } from '@/lib/i18n';
import { artifactCount, routineForFormat, type ShareBrowser, type ShareFile, type ShareResourceSource, type ShareResources } from '@/lib/share-resources';
import { cn } from '@/lib/utils';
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

// ── Tiles ──

/** Web pages up to this size get a live thumbnail; larger ones keep their icon. */
const PAGE_THUMBNAIL_BYTES = 1_500_000;
// The page is laid out at a desktop width and scaled down to the tile (256 × 64).
const PAGE_WIDTH = 1280, PAGE_HEIGHT = 320, PAGE_SCALE = 0.2;

function isWebPage(file: ShareFile): boolean {
  return (/text\/html/.test(file.contentType || '') || /\.html?$/i.test(file.path || file.name)) && file.size <= PAGE_THUMBNAIL_BYTES;
}

/**
 * A web page artifact as it looks: the page itself, rendered small. It is loaded only once the
 * tile is on screen, runs in a sandboxed frame without same-origin rights (as the full preview
 * does), and can't be clicked or focused: the tile around it opens the real thing.
 */
function SharePageThumbnail({ file, source, fallback }: { file: ShareFile; source: ShareResourceSource; fallback: React.ReactNode }) {
  const holder = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [page, setPage] = useState<{ key: string; html?: string; failed?: boolean }>({ key: '' });
  const key = `${source.key}:${file.id}:${file.size}`;
  useEffect(() => {
    const el = holder.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setVisible(true); }, { rootMargin: '200px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  useEffect(() => {
    if (!visible) return;
    const abort = new AbortController();
    sourceRef.current.fetchFile(file.id, abort.signal)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
      .then((html) => { if (!abort.signal.aborted) setPage({ key, html }); })
      .catch(() => { if (!abort.signal.aborted) setPage({ key, failed: true }); });
    return () => abort.abort();
  }, [visible, key, file.id]);
  const html = page.key === key ? page.html : undefined;
  return (
    <span ref={holder} className="relative block h-16 w-full overflow-hidden rounded-md border border-border/70 bg-background" data-share-page-thumbnail={html ? 'ready' : page.key === key && page.failed ? 'failed' : 'waiting'}>
      {html
        ? <iframe srcDoc={html} sandbox="allow-scripts" referrerPolicy="no-referrer" loading="lazy" tabIndex={-1} aria-hidden="true" title=""
            className="pointer-events-none absolute top-0 left-0 origin-top-left border-0 bg-white"
            style={{ width: PAGE_WIDTH, height: PAGE_HEIGHT, transform: `scale(${PAGE_SCALE})` }} />
        : fallback}
    </span>
  );
}

function ShareFileTile({ file, source, pressed, onOpen }: { file: ShareFile; source: ShareResourceSource; pressed: boolean; onOpen: () => void }) {
  const [broken, setBroken] = useState(false);
  const thumb = !broken && canThumbnail({ id: file.id, filename: file.path || file.name, contentType: file.contentType, size: file.size });
  const icon = <FileTypeTile contentType={file.contentType} filename={file.name} className="h-16 w-full rounded-md shadow-none" />;
  if (isWebPage(file)) {
    return <ResourceTile label={file.name} hint={file.path || file.name} pressed={pressed} onOpen={onOpen} preview={<SharePageThumbnail file={file} source={source} fallback={icon} />} />;
  }
  return (
    <ResourceTile label={file.name} hint={file.path || file.name} pressed={pressed} onOpen={onOpen} preview={
      thumb
        ? <span className="block h-16 w-full overflow-hidden rounded-md border border-border/70 bg-muted"><ShareImage source={source} fileId={file.id} alt="" className="size-full object-cover" onFailed={() => setBroken(true)} /></span>
        : <FileTypeTile contentType={file.contentType} filename={file.name} className="h-16 w-full rounded-md shadow-none" />
    } />
  );
}

function ShareBrowserTile({ tab, source, pressed, onOpen }: { tab: ShareBrowser; source: ShareResourceSource; pressed: boolean; onOpen: () => void }) {
  const t = useT();
  const label = tab.title || tab.url;
  return (
    <ResourceTile label={label} hint={tab.url} pressed={pressed} onOpen={onOpen} preview={
      <span className="relative flex h-16 w-full flex-col items-center justify-center gap-1 overflow-hidden rounded-md bg-muted text-muted-foreground">
        <Globe className="size-6" />
        <span className="max-w-full truncate px-2 text-xs">{t('threadResources.liveBrowser')}</span>
        <ScreenshotThumbnail cacheKey={`${source.key}:${tab.id}:${tab.url}`} fetchScreenshot={(signal) => source.fetchScreenshot(tab.id, signal)}
          title={label} enabled className="absolute inset-0 h-full border-0" />
      </span>
    } />
  );
}

const NO_TOPICS: JamTopicSummary[] = [];
const NO_NAMES: string[] = [];
/** The first words of a Markdown summary, without its markup, for a tile. */
function plainLine(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, ' ').replace(/^[\s|:-]+$/gm, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#*_`>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/**
 * The workspace's thread shelf for a shared thread: artifacts (files and
 * browser sessions), the thread's agents, and its routines, read-only.
 * Hidden while the thread has no artifacts or routines (its agents are
 * already in the header and sidebar).
 */
export function ShareResourceShelf({ resources, agents, source, selected, onOpen, defaultCollapsed = false, topics = NO_TOPICS, show }: {
  resources: ShareResources;
  /** What the session covered, as the agent summarised it: the Knowledge tab. */
  topics?: JamTopicSummary[];
  /** Open this tab (and unfold the shelf) when it changes: the conversation's "N topics" line points here. */
  show?: { section: string; nonce: number } | null;
  /** Start as just the tab row (phones: keep the conversation on screen). */
  defaultCollapsed?: boolean;
  agents: GuestThreadAgent[];
  source: ShareResourceSource;
  selected: ShareSelection | null;
  onOpen: (selection: ShareSelection) => void;
}) {
  const t = useT();
  const { formatSchedule } = useRoutineFormat();
  const [section, setSection] = useState('artifacts');
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [topicOpen, setTopicOpen] = useState<JamTopicSummary | null>(null);
  const browserRow = useRef<HTMLUListElement>(null);
  const topicRow = useRef<HTMLUListElement>(null);
  useEffect(() => { if (show) { setSection(show.section); setCollapsed(false); } }, [show]);
  const artifactDrag = useDragScroll();
  const agentDrag = useDragScroll();
  const artifactRow = useRef<HTMLUListElement>(null);
  const agentRow = useRef<HTMLUListElement>(null);
  const routineRow = useRef<HTMLUListElement>(null);
  const artifacts = artifactCount(resources);
  const files = resources.files.length;
  const browsers = resources.browsers.length;
  const routines = resources.routines;
  if (!artifacts && !routines.length && !topics.length) return null;

  // Artifacts, then the pages the agent has open, then what the jam knows, then who is here.
  const has: Record<string, number> = { artifacts: files, browser: browsers, knowledge: topics.length, agents: agents.length, routines: routines.length };
  const active = has[section] ? section : (['artifacts', 'browser', 'knowledge', 'routines', 'agents'].find((name) => has[name]) ?? 'artifacts');
  const count = has[active] ?? 0;
  const rows: Record<string, React.RefObject<HTMLUListElement | null>> = { artifacts: artifactRow, browser: browserRow, knowledge: topicRow, agents: agentRow, routines: routineRow };
  const scroll = (direction: number) => rows[active]?.current?.scrollBy({ left: direction * 336, behavior: 'smooth' });
  const tabs = [
    // No empty Artifacts tab next to tabs that have something in them.
    ...(files || !(browsers || topics.length || routines.length) ? [{ value: 'artifacts', label: t('artifactPanel.title'), icon: <Layers />, count: files }] : []),
    ...(browsers ? [{ value: 'browser', label: t('jamShelf.browser'), icon: <Globe />, count: browsers }] : []),
    ...(topics.length ? [{ value: 'knowledge', label: t('jamShelf.knowledge'), icon: <BookOpen />, count: topics.length }] : []),
    ...(agents.length ? [{ value: 'agents', label: t('threadResources.agents'), icon: <Bot />, count: agents.length }] : []),
    ...(routines.length ? [{ value: 'routines', label: t('routines.title'), icon: <CalendarClock />, count: routines.length }] : []),
  ];
  return (
    <div data-share-resources="">
      <ResourceShelf tabs={tabs} active={active} onActiveChange={setSection} collapsed={collapsed} onCollapsedChange={setCollapsed} showArrows={count > 1 && !collapsed} onScroll={scroll}>
        <TabsContent value="artifacts" className="mt-0 min-w-0">
          <ul {...artifactDrag} ref={artifactRow} aria-label={t('artifactPanel.title')} className={RESOURCE_ROW}>
            {resources.files.map((file) => (
              <ShareFileTile key={file.id} file={file} source={source} pressed={selected?.kind === 'file' && selected.id === file.id} onOpen={() => onOpen(fileSelection(file))} />
            ))}
          </ul>
          {!files && <p className="py-2 text-xs text-muted-foreground">{t('threadResources.empty')}</p>}
        </TabsContent>
        {/* The pages the agent has open, each a live view. */}
        <TabsContent value="browser" className="mt-0 min-w-0">
          <ul ref={browserRow} aria-label={t('jamShelf.browser')} className={RESOURCE_ROW} data-share-browser-tabs="">
            {resources.browsers.map((tab) => (
              <ShareBrowserTile key={tab.id} tab={tab} source={source} pressed={selected?.kind === 'browser' && selected.id === tab.id}
                onOpen={() => onOpen({ kind: 'browser', id: tab.id, title: tab.title, url: tab.url })} />
            ))}
          </ul>
        </TabsContent>
        {/* What the session covered. Never the agent's own knowledge summary: that stays with its owner. */}
        <TabsContent value="knowledge" className="mt-0 min-w-0">
          <ul ref={topicRow} aria-label={t('jamShelf.knowledge')} className={RESOURCE_ROW} data-share-topics="">
            {topics.map((topic) => (
              <li key={topic.id} className="w-64 shrink-0 snap-start">
                <button type="button" className="flex h-full w-full flex-col gap-1 rounded-lg border bg-background p-2 text-left hover:bg-muted/50" onClick={() => {
                  // The topic's content is in the conversation: go there. (Without it on the page, open it here.)
                  const block = document.getElementById(`jam-topic-${topic.id}`);
                  if (block) block.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  else setTopicOpen(topic);
                }} data-share-topic={topic.id}>
                  <span className="flex items-center gap-1.5 text-xs font-medium leading-4"><BookOpen className="size-3.5 shrink-0 text-muted-foreground" /><span className="truncate">{topic.title}</span></span>
                  <span className="line-clamp-2 break-words text-xs leading-4 text-muted-foreground">{plainLine(topic.summary)}</span>
                </button>
              </li>
            ))}
          </ul>
        </TabsContent>
        <TabsContent value="agents" className="mt-0 min-w-0">
          <ul {...agentDrag} ref={agentRow} aria-label={t('threadResources.agents')} className={RESOURCE_ROW}>
            {agents.map((agent) => (
              <li key={agent.name} className="flex w-64 shrink-0 snap-start items-center gap-2 rounded-lg border bg-background p-2" data-agent-tile={agent.name}>
                <span className="shrink-0"><AgentAvatar name={agent.name} size={28} status={agent.online ? 'online' : 'offline'} showStatus /></span>
                <span className="min-w-0 flex-1 py-0.5">
                  <span className="block truncate text-xs font-medium leading-4">{agentDisplayName(agent)}</span>
                  <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">{[agent.broughtBy ? t('jamAgents.broughtBy', { name: agent.broughtBy }) : null, agentTypeLabel(agent.type), agent.online ? t('guestThread.online') : t('guestThread.offline')].filter(Boolean).join(' · ')}</span>
                </span>
              </li>
            ))}
          </ul>
        </TabsContent>
        <TabsContent value="routines" className="mt-0 min-w-0">
          <ul ref={routineRow} className={RESOURCE_ROW} aria-label={t('routines.title')}>
            {routines.map((r) => (
              <RoutineResourceTile key={r.id} name={r.name} detail={r.status === 'paused' ? t('routines.paused') : formatSchedule(routineForFormat(r))} />
            ))}
          </ul>
        </TabsContent>
      </ResourceShelf>
      <Dialog open={!!topicOpen} onOpenChange={(open) => { if (!open) setTopicOpen(null); }}>
        <DialogContent className="sm:max-w-2xl" data-share-topic-dialog="">
          <DialogHeader>
            <DialogTitle>{topicOpen?.title}</DialogTitle>
            <DialogDescription className="sr-only">{t('jamShelf.knowledge')}</DialogDescription>
          </DialogHeader>
          <DialogBody className="max-h-[70dvh] overflow-y-auto text-sm leading-relaxed [&_.markdown-content>*:last-child]:mb-0">
            {topicOpen && <MarkdownContent content={topicOpen.summary} agentNames={NO_NAMES} textOnlyImages />}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ── Viewer ──

/**
 * The artifact viewer: the workspace panel's header and body for one file or
 * browser session of the shared thread. Files render client-side from
 * link-scoped bytes (HTML in a sandboxed frame without same-origin); a
 * browser session is a screenshot that refreshes while open, view only.
 */
export function ShareArtifactViewer({ source, selection, onClose, guestsSee, onGuestsSeeChange, comments }: {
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
  const commentOn = (about: string) => { setSeed({ text: about, nonce: Date.now() }); setSelected(null); setCommentsOpen(true); };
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
    <div className="flex h-full min-h-0 flex-col bg-background" data-share-viewer={selection.kind}>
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
          <Button variant={commentsOpen ? 'secondary' : 'ghost'} size="sm" className="shrink-0 gap-1.5" aria-expanded={commentsOpen} onClick={() => setCommentsOpen((v) => !v)} data-artifact-comments-toggle="">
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
      {commentsOn && commentsOpen && comments && (
        <div className="flex h-[44%] min-h-48 shrink-0 flex-col border-t bg-muted/20" data-artifact-comments-panel="">
          <ArtifactComments artifact={commentsOn} setup={comments} state={commentState} seed={seed} onShow={showSpot} />
        </div>
      )}
    </div>
  );
}

function ShareFileBody({ source, selection, onDownload, annotate = false }: {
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
