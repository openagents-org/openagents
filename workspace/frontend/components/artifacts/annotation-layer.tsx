'use client';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { MessageSquarePlus, Pencil, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { attachToComposer, prefillComposer } from '@/components/chat/composer-prefill';
import { draftStore } from '@/components/chat/chat-message-cache';
import { annotationMessage, boxFrom, captureElement, cropAnnotation, type Annotation, type Box, type Snapshot } from '@/lib/annotations';
import { useT } from '@/lib/i18n';
import { useWorkspace } from '@/lib/workspace-context';

type Mode = 'idle' | 'capturing' | 'annotating';
type Point = { x: number; y: number };

/** The agent that made the artifact, to address the notes to. */
function artifactAgent(owner?: string | null, uploadedBy?: string | null) {
  for (const who of [owner, uploadedBy]) if (who?.startsWith('openagents:')) return who.slice('openagents:'.length);
  return null;
}

/**
 * Wraps a previewed page with an "Annotate" mode: freeze it, mark areas, write
 * a note for each, and hand the bundle to the thread's composer as cropped
 * screenshots plus a numbered message.
 */
export function AnnotationLayer({ children, fileId, title, url }: { children: ReactNode; fileId: string; title: string; url?: string | null }) {
  const t = useT();
  const { files = [], currentSessionId } = useWorkspace();
  const container = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>('idle');
  const [snapshot, setSnapshot] = useState<(Snapshot & { src: string }) | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ from: Point; to: Point } | null>(null);
  const [sending, setSending] = useState(false);

  // A new artifact or address starts over.
  useEffect(() => { setMode('idle'); setSnapshot(null); setAnnotations([]); setEditing(null); }, [fileId, url]);

  const start = async () => {
    setMode('capturing');
    const shot = container.current ? await captureElement(container.current) : null;
    setSnapshot(shot ? { ...shot, src: shot.canvas.toDataURL('image/png') } : null);
    setAnnotations([]); setEditing(null);
    setMode('annotating');
  };
  const cancel = () => { setMode('idle'); setSnapshot(null); setAnnotations([]); setEditing(null); setDrag(null); };

  const point = (event: ReactPointerEvent<HTMLDivElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  };
  const finishDrag = () => {
    if (!drag) return;
    const box = boxFrom(drag.from, drag.to);
    const id = crypto.randomUUID();
    // Leaving a note empty and drawing the next one drops the empty one.
    setAnnotations(list => [...list.filter(a => a.id !== editing || a.note.trim()), { id, box, note: '' }]);
    setEditing(id); setDrag(null);
  };
  const closeNote = (id: string) => {
    setAnnotations(list => list.filter(a => a.id !== id || a.note.trim()));
    setEditing(null);
  };

  const send = async () => {
    const ready = annotations.filter(a => a.note.trim());
    if (!ready.length || !currentSessionId) { toast.error(t('annotate.empty')); return; }
    setSending(true);
    try {
      const file = files.find(f => f.id === fileId);
      const shots = snapshot ? await Promise.all(ready.map((a, i) => cropAnnotation(snapshot, a.box, i))) : [];
      const message = annotationMessage({ agent: artifactAgent(file?.owner, file?.uploadedBy), title, url, annotations: ready,
        withImages: shots.length > 0, width: container.current?.clientWidth, height: container.current?.clientHeight });
      const draft = draftStore[currentSessionId]?.trim();
      prefillComposer(draft ? `${draft}\n\n${message}` : message);
      if (shots.length) attachToComposer(currentSessionId, shots);
      toast.success(t('annotate.added'));
      cancel();
    } finally { setSending(false); }
  };

  const ready = annotations.filter(a => a.note.trim()).length;
  const live: Box | null = drag ? boxFrom(drag.from, drag.to, 0) : null;
  return <div ref={container} className="relative flex min-h-0 flex-1 flex-col">
    {children}
    {/* Icon only, and inset past the page's scrollbar (up to ~17px) so it never covers it. */}
    {mode === 'idle' && <WithTooltip label={t('annotate.start')} side="left"><Button size="icon-sm" variant="secondary"
      className="absolute right-6 bottom-3 z-10 rounded-full shadow-md" aria-label={t('annotate.start')} onClick={() => void start()}>
      <Pencil />
    </Button></WithTooltip>}
    {/* Nothing is drawn over the page while capturing: it would be in the screenshot. */}
    {mode === 'annotating' && <div className="absolute inset-0 z-20 flex flex-col">
      <div className="relative min-h-0 flex-1 cursor-crosshair touch-none select-none"
        onPointerDown={event => { if (event.button !== 0 || event.target !== event.currentTarget) return; event.currentTarget.setPointerCapture?.(event.pointerId); const p = point(event); setDrag({ from: p, to: p }); }}
        onPointerMove={event => { if (drag) setDrag({ ...drag, to: point(event) }); }}
        onPointerUp={finishDrag}
        data-annotation-surface="">
        {snapshot ? <img src={snapshot.src} alt="" draggable={false} className="pointer-events-none absolute inset-0 size-full" /> : <div className="pointer-events-none absolute inset-0 bg-foreground/5" />}
        {annotations.map((a, i) => <div key={a.id} className="absolute border-2 border-red-500 bg-red-500/10"
          style={{ left: `${a.box.x * 100}%`, top: `${a.box.y * 100}%`, width: `${a.box.w * 100}%`, height: `${a.box.h * 100}%` }}
          onPointerDown={event => { event.stopPropagation(); setEditing(a.id); }}>
          <span className="absolute -top-3 -left-3 flex size-6 items-center justify-center rounded-full bg-red-500 text-xs font-semibold text-white">{i + 1}</span>
          {editing === a.id && <div className={`absolute left-0 z-30 w-64 rounded-lg border bg-popover p-2 shadow-lg ${a.box.y + a.box.h > 0.75 ? 'bottom-full mb-2' : 'top-full mt-2'}`} onPointerDown={event => event.stopPropagation()}>
            <Textarea autoFocus rows={3} value={a.note} placeholder={t('annotate.notePlaceholder')} aria-label={t('annotate.notePlaceholder')}
              onChange={event => setAnnotations(list => list.map(x => x.id === a.id ? { ...x, note: event.target.value } : x))}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); closeNote(a.id); }
                if (event.key === 'Escape') { event.preventDefault(); closeNote(a.id); }
              }} className="min-h-0 text-sm" />
            <div className="mt-1.5 flex justify-between">
              <Button size="xs" variant="ghost" onClick={() => { setAnnotations(list => list.filter(x => x.id !== a.id)); setEditing(null); }}><X />{t('annotate.remove')}</Button>
              <Button size="xs" onClick={() => closeNote(a.id)}>{t('annotate.done')}</Button>
            </div>
          </div>}
        </div>)}
        {live && <div className="pointer-events-none absolute border-2 border-dashed border-red-500"
          style={{ left: `${live.x * 100}%`, top: `${live.y * 100}%`, width: `${live.w * 100}%`, height: `${live.h * 100}%` }} />}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t bg-background px-3 py-2">
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{snapshot ? t('annotate.hint') : t('annotate.noShot')}</p>
        <Button size="sm" variant="ghost" onClick={cancel}>{t('annotate.cancel')}</Button>
        <Button size="sm" disabled={!ready || sending} onClick={() => void send()}>
          {sending ? <Spinner /> : <MessageSquarePlus />}{t('annotate.send', { count: ready })}
        </Button>
      </div>
    </div>}
  </div>;
}
