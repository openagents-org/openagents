'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquare, X } from 'lucide-react';

import { aboutArea, findTextRange, parseAbout, type Area } from '@/lib/jam-annotate';
import { useT } from '@/lib/i18n';
import { ArtifactComments, useArtifactComments, type ArtifactCommentsSetup } from './artifact-comments';

/** The name the notes go by among a jam's commented artifacts (files go by their file name). */
export const NOTES_ARTIFACT = 'Notes';

type Drag = { x0: number; y0: number; x1: number; y1: number };

/** The words of the page that lie inside a box drawn on it, so the comment says what it is about. */
export function textInBox(page: HTMLElement, box: { left: number; top: number; right: number; bottom: number }): string {
  const found: string[] = [];
  for (const el of page.querySelectorAll<HTMLElement>('h2, h3, h4, p, li, th, td, figcaption, pre')) {
    if (el.closest('[data-jam-note-index], [data-jam-note-embed]')) continue;
    // (A list item or cell that holds paragraphs is read through them, once.)
    if (el.querySelector('p, li')) continue;
    const r = el.getBoundingClientRect();
    const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
    if (r.width && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) found.push((el.textContent || '').replace(/\s+/g, ' ').trim());
    if (found.join(' ').length > 440) break;
  }
  // What is placed in the note runs in a frame the page can't read: a box over it names the file.
  const files: string[] = [];
  for (const el of page.querySelectorAll<HTMLElement>('[data-jam-note-embed]')) {
    const r = el.getBoundingClientRect();
    if (r.width && r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top) files.push(el.getAttribute('data-jam-note-embed') || '');
  }
  const words = found.filter(Boolean).join(' ').slice(0, 440 - files.join(', ').length - 6);
  return [files.filter(Boolean).length ? `in ${files.filter(Boolean).join(', ')}` : '', words].filter(Boolean).join(': ');
}

/**
 * Comments on the page of notes, as on a file: about a passage selected in a note, or about an
 * area drawn over the page (a chart placed in it, a table, a few paragraphs). The comments show
 * in the Comments tab beside the conversation (`dock.host`); a comment's spot can be shown again.
 */
export function NoteComments({ setup, dock, children }: {
  setup: ArtifactCommentsSetup;
  dock: { host: HTMLElement | null; show: () => void; onCount: (open: number) => void };
  children: ReactNode;
}) {
  const t = useT();
  const state = useArtifactComments(setup.client, NOTES_ARTIFACT);
  const openCount = state.comments.filter((c) => !c.resolved).length;
  const onCount = dock.onCount;
  useEffect(() => { onCount(openCount); return () => onCount(0); }, [onCount, openCount]);

  const bodyRef = useRef<HTMLDivElement>(null);
  const page = () => bodyRef.current?.querySelector<HTMLElement>('[data-jam-note-page]') ?? null;
  const canAnnotate = setup.canComment;
  const [selected, setSelected] = useState<{ text: string; left: number; top: number } | null>(null);
  const [seed, setSeed] = useState<{ text: string; nonce: number } | null>(null);
  const [areaMode, setAreaMode] = useState(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [flash, setFlash] = useState<Area | null>(null);
  const commentOn = (about: string) => { setSeed({ text: about, nonce: Date.now() }); setSelected(null); dock.show(); };

  // A passage selected in a note's own text (what is placed in a note has its own viewer to comment in).
  const readSelection = () => {
    if (!canAnnotate || areaMode) return;
    const picked = window.getSelection(), host = bodyRef.current, sheet = page();
    const text = picked?.toString().replace(/\s+/g, ' ').trim() ?? '';
    const node = picked?.anchorNode;
    const inside = !!node && !!sheet?.contains(node) && !(node.parentElement?.closest('[data-jam-note-index], [data-jam-note-embed]'));
    if (!host || !picked || picked.rangeCount === 0 || text.length < 2 || !inside) { setSelected(null); return; }
    const at = picked.getRangeAt(0).getBoundingClientRect(), box = host.getBoundingClientRect();
    setSelected({ text: text.slice(0, 500), left: Math.max(0, Math.min(at.left - box.left, box.width - 170)), top: at.bottom - box.top + 6 });
  };
  useEffect(() => {
    if (!areaMode) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setAreaMode(false); setDrag(null); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [areaMode]);
  const toggleArea = () => { setAreaMode((now) => !now); setSelected(null); setDrag(null); };

  // A box drawn over the page: its place is kept relative to the page of notes.
  const endDrag = () => {
    const sheet = page();
    if (drag && sheet) {
      const r = sheet.getBoundingClientRect();
      const left = Math.max(r.left, Math.min(drag.x0, drag.x1)), top = Math.max(r.top, Math.min(drag.y0, drag.y1));
      const right = Math.min(r.right, Math.max(drag.x0, drag.x1)), bottom = Math.min(r.bottom, Math.max(drag.y0, drag.y1));
      if (right - left > 8 && bottom - top > 8) {
        commentOn(aboutArea({ x: (left - r.left) / r.width, y: (top - r.top) / r.height, w: (right - left) / r.width, h: (bottom - top) / r.height },
          textInBox(sheet, { left, top, right, bottom })));
        setAreaMode(false);
      }
    }
    setDrag(null);
  };
  const boxOnPage = (area: Area | null) => {
    const sheet = page(), host = bodyRef.current;
    if (!area || !sheet || !host) return null;
    const a = sheet.getBoundingClientRect(), b = host.getBoundingClientRect();
    return { left: a.left - b.left + area.x * a.width, top: a.top - b.top + area.y * a.height, width: area.w * a.width, height: area.h * a.height };
  };
  // A comment's spot, shown again on the page.
  const showSpot = (about: string) => {
    const { text, area } = parseAbout(about);
    const sheet = page();
    if (!sheet) return;
    if (area) {
      setFlash(area); setTimeout(() => setFlash(null), 4000);
      const r = sheet.getBoundingClientRect();
      const desk = sheet.closest<HTMLElement>('[data-jam-desk]');
      desk?.scrollBy({ top: r.top + area.y * r.height - desk.getBoundingClientRect().top - 90, behavior: 'smooth' });
    } else if (text) {
      const range = findTextRange(sheet, text);
      if (!range) return;
      const picked = window.getSelection();
      picked?.removeAllRanges(); picked?.addRange(range);
      (range.startContainer.parentElement ?? sheet).scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };
  const flashBox = boxOnPage(flash);
  return (
    <div className="relative" ref={bodyRef} onMouseUp={readSelection} onKeyUp={readSelection} data-jam-note-comments="">
      {areaMode && (
        <div className="pointer-events-none sticky top-0 z-30 flex h-0 justify-center" data-artifact-annotate-bar="area">
          <div className="pointer-events-auto mt-1 flex h-8 items-center gap-2 rounded-full border bg-background py-1 pr-1 pl-3.5 text-xs text-muted-foreground shadow-md">
            {t('jamComments.areaHint')}
            <button type="button" aria-label={t('common.cancel')} onClick={toggleArea} className="grid size-6 place-items-center rounded-full hover:bg-muted hover:text-foreground"><X className="size-3.5" /></button>
          </div>
        </div>
      )}
      {children}
      {canAnnotate && selected && !areaMode && (
        <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => commentOn(selected.text)} style={{ left: selected.left, top: selected.top }} data-artifact-comment-selection=""
          className="absolute z-20 inline-flex items-center gap-1.5 rounded-full border border-violet-700/50 bg-background px-3 py-1 text-[12.5px] font-medium text-violet-800 shadow-md outline-none hover:bg-violet-50 focus-visible:ring-2 focus-visible:ring-violet-600/60 dark:border-violet-400/50 dark:text-violet-200 dark:hover:bg-violet-400/10">
          <MessageSquare className="size-3.5" aria-hidden="true" />{t('jamComments.commentOnThis')}
        </button>
      )}
      {/* Dragging a box over the page of notes, whatever lies there: text, a table, a chart placed in the note. */}
      {areaMode && (
        <div className="absolute inset-0 z-20 cursor-crosshair touch-none bg-violet-600/5" data-artifact-area-layer=""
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
      {flashBox && <div className="pointer-events-none absolute z-20 rounded border-2 border-violet-600 bg-violet-600/20" style={flashBox} data-artifact-area-flash="" />}
      {dock.host && createPortal(
        <div className="flex min-h-0 flex-1 flex-col" data-artifact-comments-panel="docked">
          <ArtifactComments artifact={NOTES_ARTIFACT} setup={setup} state={state} seed={seed} onShow={showSpot}
            pickArea={canAnnotate ? { on: areaMode, toggle: toggleArea } : null} />
        </div>,
        dock.host,
      )}
    </div>
  );
}
