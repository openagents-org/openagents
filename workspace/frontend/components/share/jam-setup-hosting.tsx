'use client';

import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Clock, Cloud, CreditCard, FolderLock, Laptop, LoaderCircle, MessagesSquare, Paperclip, RotateCcw, ShieldAlert, Sparkles, BookOpenText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { getApiBaseUrl } from '@/lib/api-base';
import { request } from '@/lib/guest-thread-api';
import { useT, type MessageKey } from '@/lib/i18n';

export type Hosting = 'local' | 'cloud';

/** A jam's cloud copy as the server describes it (jam_cloud/copies.describe). */
export interface CopyView {
  id: string;
  status: 'waiting_for_pack' | 'checking' | 'ready' | 'failed' | 'off';
  error: string | null;
  agentName: string;
  packVersion: number | null;
  progress: { missingFiles: string[]; missingSkills: string[]; knowledge: boolean; wantsKnowledge: boolean } | null;
}

const OPTIONS: { value: Hosting; Icon: typeof Laptop; title: MessageKey; pitch: MessageKey; facts: MessageKey[] }[] = [
  { value: 'cloud', Icon: Cloud, title: 'jamSetup.hostingCloud', pitch: 'jamSetup.hostingCloudPitch',
    facts: ['jamSetup.hostingCloudAvailable', 'jamSetup.hostingCloudReach', 'jamSetup.hostingCloudPays'] },
  { value: 'local', Icon: Laptop, title: 'jamSetup.hostingLocal', pitch: 'jamSetup.hostingLocalPitch',
    facts: ['jamSetup.hostingLocalAvailable', 'jamSetup.hostingLocalReach', 'jamSetup.hostingLocalPays'] },
];
const FACT_ICONS = [Clock, FolderLock, CreditCard];

/** The first decision on the page: the person's own agent, live, or a copy that runs in the cloud. */
export function HostingChoice({ value, change, stacked = false }: {
  value: Hosting; change: (value: Hosting) => void;
  /** One under the other, for a narrow column. */
  stacked?: boolean;
}) {
  const t = useT();
  function onKey(event: React.KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const next: Hosting = value === 'local' ? 'cloud' : 'local';
    change(next);
    (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-hosting="${next}"]`)?.focus();
  }
  return <div role="radiogroup" aria-labelledby="jam-hosting-heading" className="space-y-3" onKeyDown={onKey}>
    <h3 id="jam-hosting-heading" className="text-sm font-medium">{t('jamSetup.hostingHeading')}</h3>
    <div className={stacked ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-2'}>
      {OPTIONS.map(({ value: option, Icon, title, pitch, facts }) => {
        const chosen = value === option;
        return <button key={option} type="button" role="radio" aria-checked={chosen} tabIndex={chosen ? 0 : -1} data-hosting={option}
          onClick={() => change(option)}
          className={`relative flex flex-col rounded-xl border bg-background p-4 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600 ${chosen ? 'border-violet-600 bg-violet-50/60 ring-1 ring-violet-600' : 'hover:border-foreground/30'}`}>
          <span className={`absolute right-4 top-4 grid size-5 place-items-center rounded-full border ${chosen ? 'border-violet-700 bg-violet-700 text-white' : 'bg-background'}`} aria-hidden>
            {chosen && <Check size={12} strokeWidth={3} />}</span>
          <span className="flex items-center gap-2 pr-8 font-semibold"><Icon size={18} className={chosen ? 'text-violet-700' : 'text-muted-foreground'} />{t(title)}</span>
          <span className="mt-1.5 block text-sm text-muted-foreground">{t(pitch)}</span>
          <span className="mt-3 grid gap-1.5 text-xs">
            {facts.map((fact, i) => { const FactIcon = FACT_ICONS[i]; return <span key={fact} className="flex items-start gap-2"><FactIcon size={13} className="mt-0.5 shrink-0 text-muted-foreground" />{t(fact)}</span>; })}
          </span>
        </button>;
      })}
    </div>
  </div>;
}

/** The knowledge summary in one line: the agent's own sentence, or the first line that says something. */
export function knowledgeGist(knowledge: string, sentence?: string | null): string {
  const given = (sentence || '').replace(/\s+/g, ' ').trim();
  if (given) return given.length > 200 ? given.slice(0, 199).trimEnd() + '…' : given;
  const line = knowledge.split('\n').map(l => l.replace(/^[#>*\-\s]+/, '').replace(/[*_`]/g, '').trim())
    .find(l => l.length > 12 && !/^(role|how the work is done|conventions|decisions already made|how the files fit together|pitfalls)\.?$/i.test(l)) || '';
  return line.length > 160 ? line.slice(0, 159).trimEnd() + '…' : line;
}

/**
 * What a cloud copy is built from: its knowledge summary, as one sentence that opens to the
 * full text, and the skills by name. Shown only for a cloud copy. The files are chosen in the
 * Artifacts gallery, so they aren't repeated here.
 */
export function PackReview({ editable = true, knowledge, setKnowledge, gist, skills, skillNotes, skillsOffered, selectedSkills, toggleSkill }: {
  editable?: boolean;
  knowledge: string; setKnowledge: (value: string) => void;
  /** The agent's one-sentence description of its knowledge summary. */
  gist?: string | null;
  skills: string[]; skillNotes: Record<string, string>;
  /** The agent said which skills it has (an empty list then means it has none). */
  skillsOffered: boolean;
  selectedSkills: boolean[]; toggleSkill: (index: number) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const line = knowledgeGist(knowledge, gist);
  const row = 'grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1 py-2.5 text-sm sm:grid-cols-[1.25rem_6.5rem_minmax(0,1fr)_auto]';
  return <section className="border-t pt-4" data-jam-pack="cloud" aria-labelledby="jam-pack-heading">
    <h3 id="jam-pack-heading" className="text-sm font-medium">{t('jamSetup.packHeading')}</h3>
    <ul className="mt-1 divide-y">
      <li data-jam-pack-knowledge={open ? 'open' : 'closed'}>
        <div className={row}><BookOpenText size={15} className="mt-0.5 text-muted-foreground" />
          <span className="font-medium">{t('jamSetup.packKnowledge')}</span>
          <span className="col-span-2 col-start-2 row-start-2 break-words text-muted-foreground sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:truncate" data-jam-pack-knowledge-gist="">{knowledge.trim() ? line || t('jamSetup.packKnowledgeHint') : t('jamSetup.packNoKnowledge')}</span>
          {(knowledge.trim() || editable) && <Button type="button" variant="ghost" size="xs" className="col-start-3 row-start-1 -my-0.5 shrink-0 text-muted-foreground sm:col-start-4" aria-expanded={open}
            onClick={() => setOpen(v => !v)} data-jam-pack-knowledge-toggle="">
            {open ? <ChevronUp data-icon="inline-start" /> : <ChevronDown data-icon="inline-start" />}{t(open ? 'jamSetup.packCollapse' : 'jamSetup.packExpand')}</Button>}
        </div>
        {open && <Textarea value={knowledge} onChange={e => setKnowledge(e.target.value)} readOnly={!editable} maxLength={100000} rows={10}
          placeholder={t('jamSetup.packKnowledgePlaceholder')} aria-label={t('jamSetup.packKnowledge')}
          className="mb-3 font-mono text-xs leading-relaxed" data-jam-pack-knowledge-text="" />}
      </li>
      <li className={row} data-jam-pack-skills=""><Sparkles size={15} className="mt-0.5 text-muted-foreground" />
        <span className="font-medium">{t('jamSetup.packSkills')}</span>
        {skills.length > 0
          ? <ul className="col-span-2 col-start-2 flex flex-wrap gap-x-4 gap-y-1.5 pt-0.5 sm:col-start-3">
              {skills.map((name, i) => <li key={name}><label className="flex items-center gap-2 text-xs" title={skillNotes[name] || undefined}>
                <input type="checkbox" className="size-4 shrink-0" data-jam-pack-skill={name} checked={selectedSkills[i] ?? false} onChange={() => toggleSkill(i)} />
                <span className="break-all font-mono">{name}</span></label></li>)}
            </ul>
          : <p className="col-span-2 col-start-2 text-muted-foreground sm:col-start-3" data-jam-pack-no-skills="">{t(skillsOffered ? 'jamSetup.packNoSkills' : 'jamSetup.packSkillsNotListed')}</p>}
      </li>
    </ul>
    <p className="mt-2 flex items-start gap-2 text-xs leading-relaxed text-muted-foreground" role="note">
      <ShieldAlert size={13} className="mt-0.5 shrink-0" /><span>{t('jamSetup.packWarning')} <span data-jam-pack-not-carried="">{t('jamSetup.packNotCarried')}</span></span></p>
  </section>;
}

const DONE: CopyView['status'][] = ['ready', 'failed', 'off'];

/** After Create jam: how far the cloud copy is (the agent hands over the pack, then it is checked). */
export function CloudCopyStatus({ agentName, initial, load, jam, quiet = false }: {
  agentName: string; initial: CopyView | null;
  /** Reads the copy again from the setup status. */
  load: () => Promise<CopyView | null>;
  jam: { slug: string; token: string };
  /** Once the copy is ready, say so in one line without a box: nothing is left to do or watch. */
  quiet?: boolean;
}) {
  const t = useT();
  const [copy, setCopy] = useState<CopyView | null>(initial);
  const [watch, setWatch] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState('');
  const status = copy?.status ?? 'waiting_for_pack';
  const settled = DONE.includes(status);
  useEffect(() => {
    if (settled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try { const next = await load(); if (active) setCopy(next); } catch { /* shown as it was; asked again */ }
      if (active) timer = setTimeout(check, 3000);
    }
    timer = setTimeout(check, 3000);
    return () => { active = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled, watch]);
  async function retry() {
    if (retrying) return;
    setRetrying(true); setRetryError('');
    try {
      const result = await request<{ copy: CopyView }>(`${getApiBaseUrl()}/v1/jam/copy/pack/seal?network=${encodeURIComponent(jam.slug)}`,
        { method: 'POST', headers: { 'X-Workspace-Token': jam.token } });
      setCopy(result.copy);
      setWatch(x => x + 1);
    } catch (e) { setRetryError(e instanceof Error ? e.message : t('jamSetup.networkError')); } finally { setRetrying(false); }
  }
  const progress = copy?.progress;
  const missing = status !== 'waiting_for_pack' || !progress ? [] : [
    ...(progress.missingFiles.length ? [t('jamSetup.copyMissingFiles', { names: progress.missingFiles.join(', ') })] : []),
    ...(progress.missingSkills.length ? [t('jamSetup.copyMissingSkills', { names: progress.missingSkills.join(', ') })] : []),
    ...(progress.wantsKnowledge && !progress.knowledge ? [t('jamSetup.copyMissingKnowledge')] : []),
  ];
  const label: MessageKey = status === 'ready' ? 'jamSetup.copyReady' : status === 'checking' ? 'jamSetup.copyChecking'
    : status === 'failed' ? 'jamSetup.copyFailed' : status === 'off' ? 'jamSetup.copyOff' : 'jamSetup.copyWaiting';
  if (quiet && status === 'ready') {
    return <p className="flex items-start gap-2.5 text-sm text-muted-foreground" role="status" data-copy-status={status}>
      <span className="mt-1.5 size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
      <span><strong className="font-semibold text-foreground">@{agentName}</strong> · {t(label)}. {t('jamSetup.copyReadyHint')}</span></p>;
  }
  return <div className="space-y-2 rounded-lg bg-muted px-4 py-3 text-sm" role="status" data-copy-status={status}>
    <p className="flex items-start gap-2">
      {status === 'ready' ? <Check size={16} className="mt-0.5 shrink-0 text-primary" /> : settled ? <Cloud size={16} className="mt-0.5 shrink-0" /> : <LoaderCircle size={16} className="mt-0.5 shrink-0 animate-spin" />}
      <span><strong>@{agentName}</strong> · {t(label)}</span></p>
    {status === 'waiting_for_pack' && <p className="text-xs text-muted-foreground">{t('jamSetup.copyWaitingHint')}</p>}
    {missing.length > 0 && <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground" data-copy-missing="">{missing.map(line => <li key={line} className="break-words">{line}</li>)}</ul>}
    {status === 'ready' && <p className="text-xs text-muted-foreground">{t('jamSetup.copyReadyHint')}</p>}
    {status === 'failed' && <>
      {copy?.error && <p className="break-words text-xs text-destructive">{copy.error}</p>}
      {retryError && <p className="text-xs text-destructive" role="alert">{retryError}</p>}
      <Button type="button" size="sm" variant="outline" disabled={retrying} onClick={retry}>
        {retrying ? <LoaderCircle className="animate-spin" /> : <RotateCcw />}{t('jamSetup.copyRetry')}</Button>
    </>}
  </div>;
}
