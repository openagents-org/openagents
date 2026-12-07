'use client';

import { useEffect, useState } from 'react';
import { Check, Clock, Cloud, CreditCard, FolderLock, Laptop, LoaderCircle, MessagesSquare, Paperclip, RotateCcw, ShieldAlert, Sparkles, BookOpenText } from 'lucide-react';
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
  { value: 'local', Icon: Laptop, title: 'jamSetup.hostingLocal', pitch: 'jamSetup.hostingLocalPitch',
    facts: ['jamSetup.hostingLocalAvailable', 'jamSetup.hostingLocalReach', 'jamSetup.hostingLocalPays'] },
  { value: 'cloud', Icon: Cloud, title: 'jamSetup.hostingCloud', pitch: 'jamSetup.hostingCloudPitch',
    facts: ['jamSetup.hostingCloudAvailable', 'jamSetup.hostingCloudReach', 'jamSetup.hostingCloudPays'] },
];
const FACT_ICONS = [Clock, FolderLock, CreditCard];

/** The first decision on the page: the person's own agent, live, or a copy that runs in the cloud. */
export function HostingChoice({ value, change }: { value: Hosting; change: (value: Hosting) => void }) {
  const t = useT();
  function onKey(event: React.KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const next: Hosting = value === 'local' ? 'cloud' : 'local';
    change(next);
    (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-hosting="${next}"]`)?.focus();
  }
  return <div role="radiogroup" aria-labelledby="jam-hosting-heading" className="space-y-3" onKeyDown={onKey}>
    <h2 id="jam-hosting-heading" className="text-base font-semibold tracking-tight">{t('jamSetup.hostingHeading')}</h2>
    <div className="grid gap-3 sm:grid-cols-2">
      {OPTIONS.map(({ value: option, Icon, title, pitch, facts }) => {
        const chosen = value === option;
        return <button key={option} type="button" role="radio" aria-checked={chosen} tabIndex={chosen ? 0 : -1} data-hosting={option}
          onClick={() => change(option)}
          className={`relative rounded-2xl border bg-card p-4 text-left shadow-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600 sm:p-5 ${chosen ? 'border-violet-600 ring-1 ring-violet-600' : 'hover:border-foreground/30'}`}>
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

/**
 * How the agent works, as it wrote it down, and for a cloud copy the skills and files it gets.
 * The knowledge summary comes first: it is what makes a copy behave like the original. For an
 * agent that stays on the owner's computer only the summary shows; it is kept so the agent can
 * move to the cloud later.
 */
export function PackReview({ cloud, files, editable = true, knowledge, setKnowledge, includeKnowledge, setIncludeKnowledge, skills, skillNotes, skillsOffered, selectedSkills, toggleSkill, showFiles, skillFiles }: {
  /** Skills handed to the draft as whole folders: the files each one carries. */
  skillFiles?: Record<string, string[]>;
  cloud: boolean; files: number; editable?: boolean;
  knowledge: string; setKnowledge: (value: string) => void; includeKnowledge: boolean; setIncludeKnowledge: (value: boolean) => void;
  skills: string[]; skillNotes: Record<string, string>;
  /** The agent said which skills it has (an empty list then means it has none). */
  skillsOffered: boolean;
  selectedSkills: boolean[]; toggleSkill: (index: number) => void;
  showFiles: () => void;
}) {
  const t = useT();
  const row = 'flex items-start gap-2.5 py-2.5 text-sm';
  const off = cloud && !includeKnowledge;
  return <section className="rounded-2xl border bg-card p-4 shadow-sm sm:p-5" data-jam-pack={cloud ? 'cloud' : 'local'} aria-labelledby="jam-pack-heading">
    <h2 id="jam-pack-heading" className="text-base font-semibold tracking-tight">{t(cloud ? 'jamSetup.packHeading' : 'jamSetup.packHeadingLocal')}</h2>
    <p className="mt-1 text-sm text-muted-foreground">{t(cloud ? 'jamSetup.packBody' : 'jamSetup.packBodyLocal')}</p>
    <ul className="mt-2 divide-y">
      <li className="py-2.5 text-sm" data-jam-pack-knowledge="">
        <div className="flex items-start gap-2.5"><BookOpenText size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">{t('jamSetup.packKnowledge')}<span className="block text-xs text-muted-foreground">{t('jamSetup.packKnowledgeHint')}</span></span>
          {/* A cloud copy can go without it; for a local agent it is only being saved. */}
          {cloud && <Switch checked={includeKnowledge} onCheckedChange={setIncludeKnowledge} aria-label={t('jamSetup.packKnowledge')} data-jam-pack-knowledge-switch="" />}
        </div>
        {knowledge.trim() || editable
          ? <Textarea value={knowledge} onChange={e => setKnowledge(e.target.value)} readOnly={!editable} maxLength={100000} rows={8} disabled={off}
              placeholder={t('jamSetup.packKnowledgePlaceholder')} aria-label={t('jamSetup.packKnowledge')}
              className={`ml-6 mt-2 w-[calc(100%-1.5rem)] font-mono text-xs leading-relaxed ${off ? 'opacity-50' : ''}`} data-jam-pack-knowledge-text="" />
          : null}
        {!knowledge.trim() && <p className="ml-6 mt-1.5 text-xs text-muted-foreground" data-jam-pack-no-knowledge="">{t('jamSetup.packNoKnowledge')}</p>}
      </li>
      {cloud && <li className="py-2.5 text-sm" data-jam-pack-skills="">
        <span className="flex items-center gap-2.5"><Sparkles size={15} className="shrink-0 text-muted-foreground" />{t('jamSetup.packSkills')}</span>
        {skills.length > 0
          ? <ul className="ml-6 mt-1.5 grid gap-1.5">
              {skills.map((name, i) => <li key={name}><label className="flex items-start gap-2 text-xs">
                <input type="checkbox" className="mt-0.5 size-4 shrink-0" data-jam-pack-skill={name} checked={selectedSkills[i] ?? false} onChange={() => toggleSkill(i)} />
                <span className="min-w-0"><span className="break-all font-mono">{name}</span>
                  {skillNotes[name] && <span className="block break-words text-muted-foreground" data-jam-pack-skill-note={name}>{skillNotes[name]}</span>}
                  {(skillFiles?.[name]?.length ?? 0) > 0 && <span className="block break-words text-muted-foreground" data-jam-pack-skill-files={name} title={skillFiles![name].join('\n')}>
                    {t('jamSetup.packSkillFiles', { count: skillFiles![name].length })}{skillFiles![name].length > 1 ? `: ${skillFiles![name].filter(f => f !== 'SKILL.md').slice(0, 4).join(', ')}${skillFiles![name].length > 5 ? '…' : ''}` : ''}</span>}</span></label></li>)}
            </ul>
          : <p className="ml-6 mt-1.5 text-xs text-muted-foreground" data-jam-pack-no-skills="">{t(skillsOffered ? 'jamSetup.packNoSkills' : 'jamSetup.packSkillsNotListed')}</p>}
      </li>}
      {cloud && <li className={row}><Paperclip size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
        <button type="button" className="min-w-0 flex-1 text-left underline underline-offset-2 hover:text-foreground" onClick={showFiles}>{t('jamSetup.packFiles', { count: files })}</button></li>}
    </ul>
    {cloud && <p className="mt-2 text-xs leading-relaxed text-muted-foreground" data-jam-pack-not-carried="">{t('jamSetup.packNotCarried')}</p>}
    <p className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs leading-relaxed text-amber-900 dark:bg-amber-950/40 dark:text-amber-200" role="note">
      <ShieldAlert size={14} className="mt-0.5 shrink-0" />{t(cloud ? 'jamSetup.packWarning' : 'jamSetup.packWarningLocal')}</p>
  </section>;
}

const DONE: CopyView['status'][] = ['ready', 'failed', 'off'];

/** After Create jam: how far the cloud copy is (the agent hands over the pack, then it is checked). */
export function CloudCopyStatus({ agentName, initial, load, jam }: {
  agentName: string; initial: CopyView | null;
  /** Reads the copy again from the setup status. */
  load: () => Promise<CopyView | null>;
  jam: { slug: string; token: string };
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
