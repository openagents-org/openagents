'use client';

/** Parts the three student apps share: choosing materials and an agent, and work in progress. */

import { useRef, useState, type ReactNode } from 'react';
import { BookOpen, FilePlus2, MessageSquare, NotebookPen, Trash2, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { basename, getFileIcon, isKeepFile } from '@/components/files/file-utils';
import { useLayout } from '@/components/layout/layout-context';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/dialogs-provider';
import { Input } from '@/components/ui/input';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/responsive-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { workspaceApi } from '@/lib/api';
import { agentLabel } from '@/lib/helpers';
import { useFormatters, useT } from '@/lib/i18n';
import { useWorkspace } from '@/lib/workspace-context';
import type { Job, Material } from './study-logic';
import { useStudy } from './use-study';

const same = (a: Material, b: Material) => a.kind === b.kind && a.id === b.id;

/** Opens a material where the workspace shows it: Files or Knowledge. */
export function useOpenMaterial() {
  const { setSelectedFileId, setSelectedKnowledgeId } = useWorkspace();
  const { openView, openMobileDetail } = useLayout();
  return (material: Material) => {
    if (material.kind === 'file') setSelectedFileId(material.id);
    else setSelectedKnowledgeId(material.id);
    openView(material.kind === 'file' ? 'files' : 'knowledge');
    openMobileDetail();
  };
}

export function MaterialChip({ material, onRemove }: { material: Material; onRemove?: () => void }) {
  const t = useT();
  const open = useOpenMaterial();
  return (
    <Badge variant="secondary" className="h-7 max-w-full gap-1.5 px-2 font-normal">
      <button type="button" className="flex min-w-0 items-center gap-1.5 hover:underline" onClick={() => open(material)}>
        {material.kind === 'file' ? getFileIcon(undefined, material.name, 'size-3.5') : <BookOpen className="size-3.5" />}
        <span className="truncate">{material.name}</span>
      </button>
      {onRemove && (
        <button type="button" aria-label={t('apps.removeMaterial', { name: material.name })} onClick={onRemove}><X className="size-3" /></button>
      )}
    </Badge>
  );
}

/** Pick from the workspace's files and notes, upload new ones, or write a note. */
export function MaterialDialog({ open, onOpenChange, value, onSave }: {
  open: boolean; onOpenChange: (open: boolean) => void; value: Material[]; onSave: (materials: Material[]) => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('apps.materials')}</DialogTitle>
          <DialogDescription>{t('apps.materialsHint')}</DialogDescription>
        </DialogHeader>
        {/* Mounted per opening, so it starts from the current choice. */}
        {open && <MaterialForm value={value} onSave={(materials) => { onSave(materials); onOpenChange(false); }} />}
      </DialogContent>
    </Dialog>
  );
}

function MaterialForm({ value, onSave }: { value: Material[]; onSave: (materials: Material[]) => void }) {
  const t = useT();
  const { files, knowledge, refreshFiles, createKnowledge } = useWorkspace();
  const [picked, setPicked] = useState(value);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ title: string; content: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const listed: Material[] = [
    ...files.filter((f) => !isKeepFile(f.filename)).map((f) => ({ kind: 'file' as const, id: f.id, name: basename(f.filename) })),
    ...knowledge.map((k) => ({ kind: 'knowledge' as const, id: k.id, name: k.title })),
  ];
  // Just uploaded ones show before the workspace lists them.
  const all = [...picked.filter((p) => !listed.some((m) => same(m, p))), ...listed];
  const shown = all.filter((m) => m.name.toLowerCase().includes(query.trim().toLowerCase()));

  const upload = async (chosen: File[]) => {
    setBusy(true);
    for (const file of chosen) {
      try {
        const saved = await workspaceApi.uploadFile(file, undefined, { folder: 'Courses' });
        setPicked((now) => [...now, { kind: 'file', id: saved.id, name: basename(saved.filename) }]);
      } catch { toast.error(t('apps.uploadFailed', { name: file.name })); }
    }
    await refreshFiles();
    setBusy(false);
  };

  const saveNote = async () => {
    if (!note) return;
    setBusy(true);
    try {
      const entry = await createKnowledge({ title: note.title.trim(), content: note.content, visibility: 'private' });
      setPicked((now) => [...now, { kind: 'knowledge', id: entry.id, name: entry.title }]);
      setNote(null);
    } catch { toast.error(t('apps.saveFailed')); }
    setBusy(false);
  };

  if (note) return (
    <>
      <DialogBody className="flex flex-col gap-3">
        <Input autoFocus placeholder={t('apps.noteTitle')} aria-label={t('apps.noteTitle')} value={note.title}
          onChange={(e) => setNote({ ...note, title: e.target.value })} />
        <Textarea rows={10} placeholder={t('apps.noteContent')} aria-label={t('apps.noteContent')} value={note.content}
          onChange={(e) => setNote({ ...note, content: e.target.value })} />
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={() => setNote(null)}>{t('common.cancel')}</Button>
        <Button disabled={busy || !note.title.trim() || !note.content.trim()} onClick={() => void saveNote()}>{t('common.save')}</Button>
      </DialogFooter>
    </>
  );

  return (
    <>
      <DialogBody className="flex flex-col gap-3">
        <div className="flex gap-2">
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('apps.searchMaterials')} aria-label={t('apps.searchMaterials')} />
          <input ref={input} type="file" multiple hidden accept=".pdf,.txt,.md,.doc,.docx,.ppt,.pptx"
            onChange={(e) => { const chosen = [...(e.target.files ?? [])]; e.target.value = ''; void upload(chosen); }} />
          <Button variant="outline" disabled={busy} onClick={() => input.current?.click()}>{busy ? <Spinner /> : <Upload />}{t('apps.upload')}</Button>
          <Button variant="outline" disabled={busy} onClick={() => setNote({ title: '', content: '' })}><NotebookPen />{t('apps.writeNote')}</Button>
        </div>
        <div className="flex max-h-72 flex-col overflow-y-auto rounded-md border">
          {shown.length === 0 && <p className="p-4 text-center text-sm text-muted-foreground">{t('apps.noMaterials')}</p>}
          {shown.map((m) => (
            <label key={`${m.kind}:${m.id}`} className="flex shrink-0 cursor-pointer items-center gap-2.5 px-3 py-2 text-sm hover:bg-muted">
              <Checkbox checked={picked.some((p) => same(p, m))}
                onCheckedChange={(on) => setPicked(on === true ? [...picked, m] : picked.filter((p) => !same(p, m)))} />
              {m.kind === 'file' ? getFileIcon(undefined, m.name, 'size-4 shrink-0') : <BookOpen className="size-4 shrink-0" />}
              <span className="truncate">{m.name}</span>
            </label>
          ))}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button disabled={busy} onClick={() => onSave(picked)}>{t('apps.useMaterials', { count: picked.length })}</Button>
      </DialogFooter>
    </>
  );
}

/** The agent that does the work: the student's last choice while it is there, else one that is online. */
export function useStudyAgent(): string | null {
  const { agents } = useWorkspace();
  const { selection } = useStudy();
  const usable = agents.filter((a) => !a.builtin && a.canStartThread !== false);
  return (usable.find((a) => a.agentName === selection.agent) ?? usable.find((a) => a.status === 'online') ?? usable[0])?.agentName ?? null;
}

export function AgentPicker() {
  const t = useT();
  const { agents } = useWorkspace();
  const { openView } = useLayout();
  const { select } = useStudy();
  const agent = useStudyAgent();
  if (!agent) return <Button variant="outline" onClick={() => openView('connect')}>{t('nav.connectAgent')}</Button>;
  return (
    <Select value={agent} onValueChange={(name) => select({ agent: name })}>
      <SelectTrigger aria-label={t('apps.agent')} className="max-w-52"><SelectValue /></SelectTrigger>
      <SelectContent>
        {agents.filter((a) => !a.builtin && a.canStartThread !== false).map((a) => (
          <SelectItem key={a.agentName} value={a.agentName}>
            <AgentAvatar name={a.agentName} size={18} /><span className="truncate">{agentLabel(a)}</span>
            {a.status !== 'online' && <span className="text-xs text-muted-foreground">{t('apps.offline')}</span>}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function NumberPicker({ value, options, onChange, label }: {
  value: number; options: number[]; onChange: (value: number) => void; label: (count: number) => string;
}) {
  return (
    <Select value={String(value)} onValueChange={(v) => onChange(Number(v))}>
      <SelectTrigger aria-label={label(value)}><SelectValue /></SelectTrigger>
      <SelectContent>{options.map((n) => <SelectItem key={n} value={String(n)}>{label(n)}</SelectItem>)}</SelectContent>
    </Select>
  );
}

/** The panel Study Cards and Exam Simulator generate from: the shared materials and agent, plus the app's own options. */
export function GeneratePanel({ options, action, onGenerate }: {
  options: ReactNode; action: string; onGenerate: (materials: Material[], agent: string) => Promise<void>;
}) {
  const t = useT();
  const { selection, select } = useStudy();
  const agent = useStudyAgent();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const { materials } = selection;
  const generate = async () => {
    if (!agent) return;
    setBusy(true);
    try { await onGenerate(materials, agent); } catch { toast.error(t('apps.requestFailed')); }
    setBusy(false);
  };
  return (
    <section className="flex flex-col gap-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-center gap-2">
        {materials.map((m) => (
          <MaterialChip key={`${m.kind}:${m.id}`} material={m} onRemove={() => select({ materials: materials.filter((x) => !same(x, m)) })} />
        ))}
        <Button size="sm" variant="outline" onClick={() => setPicking(true)}><FilePlus2 />{t('apps.chooseMaterials')}</Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {options}
        <AgentPicker />
        <Button disabled={busy || !agent || !materials.length} onClick={() => void generate()}>{busy && <Spinner />}{action}</Button>
      </div>
      <MaterialDialog open={picking} onOpenChange={setPicking} value={materials} onSave={(next) => select({ materials: next })} />
    </section>
  );
}

/** Work an agent has not returned yet. */
export function JobList({ filter }: { filter: (job: Job) => boolean }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const { list, remove, jobNotes } = useStudy();
  const { setCurrentSessionId } = useWorkspace();
  const { openView, openMobileDetail } = useLayout();
  return list('job').filter(({ doc }) => filter(doc)).map(({ id, doc }) => (
    <div key={id} role="status" className="flex items-center gap-3 rounded-xl border border-dashed p-3 text-sm">
      <Spinner className="shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{doc.title}</p>
        <p className="truncate text-xs text-muted-foreground">{jobNotes[id] || t('apps.working', { agent: doc.agent, time: timeAgo(doc.startedAt) })}</p>
      </div>
      <Button size="sm" variant="ghost" onClick={() => { setCurrentSessionId(doc.thread); openView('threads'); openMobileDetail(); }}>
        <MessageSquare />{t('apps.openThread')}
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label={t('apps.stopWaiting')} title={t('apps.stopWaiting')} onClick={() => { remove('job', id).catch(() => {}); }}><X /></Button>
    </div>
  ));
}

export function DeleteButton({ name, onDelete }: { name: string; onDelete: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  return (
    <Button size="icon-sm" variant="ghost" aria-label={t('apps.delete', { name })} title={t('apps.delete', { name })}
      onClick={async () => {
        if (await confirm({ title: t('apps.delete', { name }), description: t('apps.deleteHint'), destructive: true })) onDelete();
      }}><Trash2 /></Button>
  );
}
