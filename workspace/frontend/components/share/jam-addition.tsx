'use client';

import { useState } from 'react';
import { ArrowRight, CheckCircle2, LoaderCircle, Paperclip } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useFormatters, useT } from '@/lib/i18n';
import { applySelection, safetyOf, type SafetyReport } from '@/lib/jam-safety';
import { JamSafetyCheck } from './jam-safety-check';
import { JamTopicPicker, type JamTopic } from './jam-topic-picker';

/** What an agent prepared to add to a jam that exists (backend: services/jam_additions). */
export interface AdditionDraft { title: string; topics?: JamTopic[]; files: string[]; knowledge?: string }
export interface AdditionState {
  status: 'draft' | 'added';
  mode: 'add';
  draft: AdditionDraft;
  by?: { kind: 'owner' | 'guest'; name: string } | null;
  jam?: { title: string | null; url: string | null };
  /** What the jam's agent knows today (the owner of a cloud copy only): shown next to the new version. */
  currentKnowledge?: string;
  uploads?: { files?: Record<string, { bytes: number; contentType: string }> };
  added?: { topics?: number; files?: string[]; knowledge?: boolean };
}
export interface AddSelection { topics: { index: number; summary?: string }[]; files: number[]; knowledge?: string | null; safety_ignore?: string[] }

const card = 'space-y-4 rounded-2xl border bg-card p-5 sm:p-6';

/**
 * The review page for an addition: the topics and files the agent prepared (keep, leave out,
 * edit), the new version of the agent's knowledge next to the current one (owner of a cloud
 * copy), the safety check, and "Add to jam". Nothing reaches the jam before that click.
 */
export function JamAddition({ state, safety, save }: {
  state: AdditionState;
  safety?: { report: SafetyReport | null; state: 'checking' | 'ready' | 'failed'; recheck: () => void };
  save: (selection: AddSelection) => Promise<void>;
}) {
  const t = useT();
  const { formatFileSize } = useFormatters();
  const { draft } = state;
  const topics = draft.topics ?? [];
  const uploaded = state.uploads?.files ?? {};
  const [text, setText] = useState(() => topics.map((topic) => topic.summary));
  const [kept, setKept] = useState(() => topics.map(() => true));
  const [files, setFiles] = useState(() => draft.files.map(() => true));
  const offersKnowledge = draft.knowledge !== undefined && state.currentKnowledge !== undefined;
  const [useKnowledge, setUseKnowledge] = useState(true);
  const [knowledge, setKnowledge] = useState(draft.knowledge ?? '');
  const [showCurrent, setShowCurrent] = useState(false);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(() => new Set());
  const [refusal, setRefusal] = useState<{ report: SafetyReport; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (state.status === 'added') {
    const added = state.added ?? {};
    const parts = [
      added.topics ? t('jamAdd.doneTopics', { count: added.topics }) : '',
      added.files?.length ? t('jamAdd.doneFiles', { count: added.files.length }) : '',
      added.knowledge ? t('jamAdd.doneKnowledge') : '',
    ].filter(Boolean);
    return (
      <div className={card} data-jam-addition="added">
        <p className="flex items-center gap-2 text-lg font-semibold"><CheckCircle2 className="text-emerald-600" />{t('jamAdd.doneTitle', { title: state.jam?.title || draft.title })}</p>
        {parts.length > 0 && <p className="text-sm text-muted-foreground">{parts.join(' · ')}</p>}
        {state.jam?.url && <Button asChild><a href={state.jam.url}>{t('jamAdd.openJam')}<ArrowRight /></a></Button>}
        <p className="text-xs text-muted-foreground">{t('jamAdd.doneTellAgent')}</p>
      </div>
    );
  }

  const keptTopics = kept.flatMap((on, i) => (on ? [i] : []));
  const keptFiles = files.flatMap((on, i) => (on && uploaded[draft.files[i]] ? [i] : []));
  const sendKnowledge = offersKnowledge && useKnowledge;
  const edited = JSON.stringify([text, knowledge]);
  const refused = refusal && refusal.text === edited ? refusal.report : null;
  const included = (where: string): boolean => {
    const colon = where.indexOf(':');
    const [kind, rest] = colon < 0 ? [where, ''] : [where.slice(0, colon), where.slice(colon + 1)];
    if (kind === 'topic') return keptTopics.includes(Number(rest)) && (refused ? true : text[Number(rest)] === topics[Number(rest)]?.summary);
    if (kind === 'file') return keptFiles.some((i) => draft.files[i] === rest);
    if (kind === 'knowledge') return sendKnowledge && (refused ? true : knowledge === (draft.knowledge ?? ''));
    return false;   // the jam's own title is not part of what is added
  };
  const base = refused ?? safety?.report ?? null;
  const report = base ? applySelection(base, included, ignored) : null;
  const checking = !!safety && safety.state === 'checking' && !refused;
  const nothing = !keptTopics.length && !keptFiles.length && !sendKnowledge;
  const emptyTopic = keptTopics.some((i) => !text[i].trim());
  const blocker = nothing ? t('jamAdd.blockerNothing') : emptyTopic ? t('jamSetup.blockerTopicEmpty') : report?.blocked ? t('jamSafety.blocker') : '';

  async function add() {
    if (busy || blocker || checking) return;
    setBusy(true); setError('');
    try {
      await save({
        topics: keptTopics.map((index) => ({ index, ...(text[index].trim() !== topics[index].summary.trim() ? { summary: text[index].trim() } : {}) })),
        files: keptFiles, knowledge: sendKnowledge ? knowledge : null,
        ...(ignored.size ? { safety_ignore: [...ignored] } : {}),
      });
    } catch (e) {
      const found = safetyOf(e);
      if (found) setRefusal({ report: found, text: edited }); else setError(e instanceof Error ? e.message : t('jamSetup.networkError'));
    } finally { setBusy(false); }
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4" data-jam-addition="draft">
      <div className={card}>
        <div>
          <h1 className="break-words text-2xl font-semibold tracking-tight">{t('jamAdd.title', { title: state.jam?.title || draft.title })}</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">{t('jamAdd.lead', { name: state.by?.name || t('jamSetup.you') })}</p>
        </div>
      </div>

      {topics.length > 0 && (
        <section className="overflow-hidden rounded-2xl border bg-card" aria-label={t('jamAdd.topics')}>
          <h2 className="border-b px-5 py-3 text-sm font-semibold">{t('jamAdd.topics')} <span className="font-normal text-muted-foreground">{keptTopics.length}/{topics.length}</span></h2>
          <JamTopicPicker topics={topics} text={text} kept={kept}
            toggle={(i) => setKept((now) => now.map((v, at) => (at === i ? !v : v)))}
            change={(i, summary) => setText((now) => now.map((v, at) => (at === i ? summary : v)))} />
        </section>
      )}

      {draft.files.length > 0 && (
        <section className={card} aria-label={t('jamAdd.files')}>
          <h2 className="text-sm font-semibold">{t('jamAdd.files')}</h2>
          <ul className="divide-y" data-jam-addition-files="">
            {draft.files.map((name, i) => {
              const here = uploaded[name];
              return (
                <li key={name} className="flex items-center gap-3 py-2 text-sm">
                  <input type="checkbox" className="size-4 shrink-0 accent-violet-700" checked={files[i] && !!here} disabled={!here}
                    onChange={() => setFiles((now) => now.map((v, at) => (at === i ? !v : v)))} aria-label={name} data-jam-addition-file={i} />
                  <Paperclip size={14} className="shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 break-all">{name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{here ? formatFileSize(here.bytes) : t('jamAdd.fileWaiting')}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {offersKnowledge && (
        <section className={card} aria-label={t('jamAdd.knowledge')} data-jam-addition-knowledge="">
          <label className="flex cursor-pointer items-start justify-between gap-3">
            <span>
              <span className="block text-sm font-semibold">{t('jamAdd.knowledge')}</span>
              <span className="block text-xs text-muted-foreground">{t('jamAdd.knowledgeLead')}</span>
            </span>
            <Switch checked={useKnowledge} onCheckedChange={setUseKnowledge} aria-label={t('jamAdd.knowledge')} data-jam-addition-knowledge-switch="" />
          </label>
          {useKnowledge && <>
            <Textarea value={knowledge} rows={12} maxLength={100000} className="font-mono text-xs" onChange={(e) => setKnowledge(e.target.value)}
              aria-label={t('jamAdd.knowledgeNew')} data-jam-addition-knowledge-text="" />
            <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setShowCurrent((v) => !v)} data-jam-addition-knowledge-current-toggle="">
              {t(showCurrent ? 'jamAdd.knowledgeHideCurrent' : 'jamAdd.knowledgeShowCurrent')}
            </button>
            {showCurrent && <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/50 p-3 font-mono text-xs" data-jam-addition-knowledge-current="">{state.currentKnowledge || t('jamAdd.knowledgeEmpty')}</pre>}
            <p className="text-xs text-muted-foreground">{t('jamAdd.knowledgeNote')}</p>
          </>}
        </section>
      )}

      <div className={card}>
        {(safety || refused) && <JamSafetyCheck report={report} state={refused ? 'ready' : safety?.state ?? 'ready'} onRecheck={refused ? undefined : safety?.recheck} className="border-t-0 pt-0"
          onIgnore={(finding, on) => setIgnored((now) => { const next = new Set(now); if (on) next.add(finding.id); else next.delete(finding.id); return next; })} />}
        {blocker && <p className="text-xs text-destructive" data-jam-addition-blocker="">{blocker}</p>}
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <Button className="h-11 w-full rounded-xl bg-violet-700 text-white hover:bg-violet-800" disabled={busy || !!blocker || checking} onClick={() => void add()} data-jam-addition-add="">
          {busy || checking ? <LoaderCircle className="animate-spin" /> : null}{checking ? t('jamSafety.checking') : t('jamAdd.add')}<ArrowRight />
        </Button>
        <p className="text-center text-xs text-muted-foreground">{t('jamAdd.note')}</p>
      </div>
    </div>
  );
}
