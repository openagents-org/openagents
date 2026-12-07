'use client';

import { useMemo, useState } from 'react';
import { LayoutGrid, List, CornerUpLeft, FileCode2, FileText, Image as ImageIcon, Paperclip, Search, Table2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { JamFilePreview, JamFileThumbnail } from './jam-file-preview';
import { Input } from '@/components/ui/input';
import { fileReference, type JamMessage } from '@/lib/jam-exchanges';
import { useT, type MessageKey } from '@/lib/i18n';

function fileGroup(name: string): keyof typeof kinds {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif', 'avif'].includes(ext)) return 'Images';
  if (['csv', 'tsv', 'xls', 'xlsx', 'json', 'jsonl'].includes(ext)) return 'Data';
  if (['js', 'ts', 'sh', 'py', 'css', 'html', 'yaml', 'yml'].includes(ext)) return 'Code';
  return 'Documents';
}

// `label` names the filter option; `single` describes one file in the list view.
const kinds: Record<'Images' | 'Data' | 'Code' | 'Documents', { icon: typeof ImageIcon; color: string; label: MessageKey; single: MessageKey }> = {
  Images: { icon: ImageIcon, color: 'bg-teal-500/10 text-teal-700 dark:text-teal-300', label: 'jamSetup.kindImages', single: 'jamSetup.kindImage' },
  Data: { icon: Table2, color: 'bg-amber-500/10 text-amber-700 dark:text-amber-300', label: 'jamSetup.kindData', single: 'jamSetup.kindData' },
  Code: { icon: FileCode2, color: 'bg-blue-500/10 text-blue-700 dark:text-blue-300', label: 'jamSetup.kindCode', single: 'jamSetup.kindCode' },
  Documents: { icon: FileText, color: 'bg-violet-500/10 text-violet-700 dark:text-violet-300', label: 'jamSetup.kindDocuments', single: 'jamSetup.kindDocument' },
};
const ALL_TYPES = 'All types';

interface Props {
  active: boolean;
  files: string[];
  messages: JamMessage[];
  selected: boolean[];
  change: (indices: number[], include: boolean) => void;
  showSource: (index: number) => void;
}

export function JamArtifactPicker({ active, files, messages, selected, change, showSource, hint }: Props & {
  /** Where the files are now (in the private draft), replacing "uploaded after you create the jam". */
  hint?: string;
}) {
  const t = useT();
  const [layout, setLayout] = useState<'Gallery' | 'List'>('Gallery');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState(ALL_TYPES);
  const records = useMemo(() => files.map((file, index) => {
    const pattern = fileReference(file);
    return { file, index, group: fileGroup(file), mention: messages.findIndex(message => pattern.test(message.text)) };
  }), [files, messages]);
  const available = [...new Set(records.map(record => record.group))];
  const visible = records.filter(record => (kind === ALL_TYPES || record.group === kind) &&
    record.file.toLowerCase().includes(query.trim().toLowerCase()));
  const gallery = visible.map(record => record.file);
  const count = visible.filter(record => selected[record.index]).length;
  const all = count > 0 && count === visible.length;

  if (!files.length) return <section className="grid justify-items-center gap-2 px-6 py-12 text-center">
    <Paperclip size={20} className="text-muted-foreground" /><h2 className="text-sm font-medium">{t('jamSetup.noArtifacts')}</h2>
    <p className="text-xs text-muted-foreground">{t('jamSetup.noArtifactsBody')}</p>
  </section>;

  const filtered = Boolean(query.trim() || kind !== ALL_TYPES);
  return <section aria-label={t('jamSetup.artifactsLabel')}>
    <div className="space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-36 flex-1">
          <Search size={15} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label={t('jamSetup.searchArtifacts')} placeholder={t('jamSetup.searchFiles')} className="h-9 pl-9 shadow-none"
            value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} />
        </div>
        {available.length > 1 && <select value={kind} onChange={e => setKind(e.target.value)} aria-label={t('jamSetup.fileType')}
          className="rounded-lg border bg-background px-2 text-xs font-medium"><option value={ALL_TYPES}>{t('jamSetup.allTypes')}</option>
          {available.map(group => <option key={group} value={group}>{t(kinds[group].label)}</option>)}</select>}
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground" data-jam-files-hint="">{hint ?? t('jamSetup.uploadHint')}</p>
    </div>
    <div className="flex min-h-10 items-center justify-between border-y bg-muted/35 px-4 text-xs text-muted-foreground sm:px-5">
      <div className="mr-2 flex items-center gap-2">
        <div role="group" aria-label={t('jamSetup.layoutLabel')} className="flex rounded-md border bg-background p-0.5">
          {(['Gallery', 'List'] as const).map(mode => {
            const Icon = mode === 'Gallery' ? LayoutGrid : List;
            const label = t(mode === 'Gallery' ? 'jamSetup.layoutGallery' : 'jamSetup.layoutList');
            return <button key={mode} type="button" title={label} aria-label={t(mode === 'Gallery' ? 'jamSetup.layoutGalleryView' : 'jamSetup.layoutListView')} aria-pressed={layout === mode}
              className={`flex items-center gap-1.5 rounded px-2 py-1 ${layout === mode ? 'bg-muted text-foreground' : 'hover:text-foreground'}`}
              onClick={() => setLayout(mode)}><Icon size={14} /><span className="hidden sm:inline">{label}</span></button>;
          })}
        </div>
      <span>{t('jamSetup.fileCount', { count: visible.length, selected: count })}</span></div>
      {!!visible.length && <Button type="button" variant="ghost" size="xs" onClick={() => change(visible.map(item => item.index), !all)}>
        {t(all ? (filtered ? 'jamSetup.clearMatches' : 'jamSetup.clearAll') : (filtered ? 'jamSetup.selectMatches' : 'jamSetup.selectAll'))}
      </Button>}
    </div>
    <div className={layout === 'Gallery' && visible.length ? "grid grid-cols-[repeat(auto-fill,minmax(min(100%,8rem),1fr))] gap-2.5 p-3 sm:grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] sm:gap-3 sm:p-4" : "divide-y"}>
      {visible.map(({ file, group, index, mention }) => {
        const { icon: Icon, color } = kinds[group];
        if (layout === 'Gallery') return <div key={file} className={`min-w-0 overflow-hidden rounded-xl border bg-card ${selected[index] ? 'border-violet-500/60 ring-1 ring-violet-500/30' : ''}`}>
          <JamFilePreview file={file} gallery={gallery}>
            <span className={`flex aspect-[1.9] w-full items-center justify-center overflow-hidden bg-muted/60 ${group === 'Images' ? '' : 'px-3 pt-3'}`}>
              {active && <JamFileThumbnail file={file} />}
            </span>
          </JamFilePreview>
          <div className="flex min-h-12 items-center gap-2 border-t px-2.5 py-2">
            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
              <input type="checkbox" checked={selected[index]} className="size-4 shrink-0" onChange={() => change([index], !selected[index])} />
              <span className="line-clamp-2 min-w-0 break-all text-xs font-medium" title={file}>{file}</span>
            </label>
            {mention >= 0 && <Button type="button" size="icon-xs" variant="ghost" title={t('jamSetup.showSource')} aria-label={t('jamSetup.showSourceFor', { name: file })} onClick={() => showSource(mention)}><CornerUpLeft /></Button>}
          </div>
        </div>;
        return <div key={file} className={`flex items-center gap-2 px-4 py-3 sm:px-5 ${selected[index] ? 'bg-violet-500/[.045]' : ''}`}>
          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
            <input type="checkbox" checked={selected[index]} className="size-4 shrink-0" onChange={() => change([index], !selected[index])} />
            <span className={`grid size-9 shrink-0 place-items-center rounded-lg ${color}`}><Icon size={17} /></span>
            <span className="min-w-0"><span className="block break-all text-sm font-medium">{file}</span>
              <span className="block text-xs text-muted-foreground">{t(kinds[group].single)}</span>
            </span>
          </label>
          <JamFilePreview file={file} />
          {mention >= 0 && <Button type="button" variant="ghost" size="xs" aria-label={t('jamSetup.showSourceFor', { name: file })} onClick={() => showSource(mention)}>
            <CornerUpLeft size={12} /><span className="hidden sm:inline">{t('jamSetup.source')}</span></Button>}
        </div>;
      })}
      {!visible.length && <div className="grid justify-items-center gap-2 px-5 py-8"><p className="text-sm">{t('jamSetup.noMatchingFiles')}</p>
        <Button type="button" size="xs" variant="outline" onClick={() => { setQuery(''); setKind(ALL_TYPES); }}>{t('jamSetup.clearFilters')}</Button></div>}
    </div>
  </section>;
}
