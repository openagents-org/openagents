'use client';

import { useState, type ComponentType } from 'react';
import { ArrowLeft, Check, ChevronRight, ClipboardCheck, FolderOpen, Layers, Plus, type LucideIcon } from 'lucide-react';
import { useLayout } from '@/components/layout/layout-context';
import { OccupationDialog } from '@/components/settings/occupation-dialog';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import { useT, type MessageKey } from '@/lib/i18n';
import { useOccupation } from '@/lib/occupation';
import { cn } from '@/lib/utils';
import { CourseHub } from './course-hub';
import { ExamSimulator } from './exam-simulator';
import { StudyCards } from './study-cards';
import { StudyProvider, useStudy } from './use-study';

export type AppId = 'course-hub' | 'study-cards' | 'exam-simulator';
/** What an app gets from the App Center: the way to another app, if it has been added. */
export interface AppProps { openApp: (id: AppId) => void }

const APPS: { id: AppId; name: MessageKey; purpose: MessageKey; icon: LucideIcon; tint: string; view: ComponentType<AppProps> }[] = [
  { id: 'course-hub', name: 'apps.courseHub', purpose: 'apps.courseHubPurpose', icon: FolderOpen, view: CourseHub,
    tint: 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300' },
  { id: 'study-cards', name: 'apps.studyCards', purpose: 'apps.studyCardsPurpose', icon: Layers, view: StudyCards,
    tint: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' },
  { id: 'exam-simulator', name: 'apps.examSimulator', purpose: 'apps.examSimulatorPurpose', icon: ClipboardCheck, view: ExamSimulator,
    tint: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' },
];

/** The App Center, and the app opened from it. */
export function AppsView() {
  return <StudyProvider><Apps /></StudyProvider>;
}

function Apps() {
  const t = useT();
  const { loading, failed, signedIn, reload, installed, install, uninstall } = useStudy();
  const { openNewThreadWith } = useLayout();
  const job = useOccupation();
  const [changingJob, setChangingJob] = useState(false);
  const [openId, setOpenId] = useState<AppId | null>(null);

  if (loading) return <div className="flex h-full items-center justify-center"><Spinner /></div>;
  if (failed) return (
    <Empty className="h-full">
      <EmptyHeader><EmptyTitle>{t('apps.loadFailed')}</EmptyTitle></EmptyHeader>
      <EmptyContent><Button variant="outline" onClick={() => void reload()}>{t('common.retry')}</Button></EmptyContent>
    </Empty>
  );
  if (!signedIn) return (
    <Empty className="h-full">
      <EmptyHeader><EmptyTitle>{t('apps.signInTitle')}</EmptyTitle><EmptyDescription>{t('apps.signInHint')}</EmptyDescription></EmptyHeader>
    </Empty>
  );

  const open = APPS.find((app) => app.id === openId);
  const openApp = (id: AppId) => { void install([id]); setOpenId(id); };
  if (open) return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <Button size="sm" variant="ghost" onClick={() => setOpenId(null)}><ArrowLeft />{t('views.apps')}</Button>
        <h2 className="truncate text-sm font-semibold">{t(open.name)}</h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Keyed: each app starts on its own first page. */}
        <div key={open.id} className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 sm:p-6"><open.view openApp={openApp} /></div>
      </div>
    </div>
  );

  const { id: jobId, icon: JobIcon, label, starters } = job.occupation;
  const missing = APPS.filter((app) => !installed.includes(app.id));
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 p-4 sm:p-6">
        <div>
          <h1 className="text-xl font-semibold">{t('apps.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('apps.description')}</p>
        </div>
        <section className="flex flex-col gap-3 rounded-xl bg-muted p-4">
          <div className="flex flex-wrap items-center gap-3">
            <JobIcon className="size-6 shrink-0" />
            <div className="min-w-48 flex-1">
              <h2 className="text-sm font-semibold">{t('occupation.template', { occupation: t(label) })}</h2>
              {jobId === 'student' && <p className="text-sm text-muted-foreground">{t('apps.studentTemplateHint')}</p>}
            </div>
            <Button variant="ghost" onClick={() => setChangingJob(true)}>{t(job.chosen ? 'occupation.change' : 'occupation.choose')}</Button>
            {jobId === 'student' && (
              <Button disabled={!missing.length} onClick={() => void install(missing.map((app) => app.id))}>
                {missing.length ? <><Plus />{t('apps.addTemplate')}</> : <><Check />{t('apps.added')}</>}
              </Button>
            )}
          </div>
          {t(starters).split('\n').map((text) => (
            <Button key={text} variant="outline" className="h-auto min-h-9 justify-between py-2 text-start whitespace-normal"
              onClick={() => openNewThreadWith(text)}>
              {text}<ChevronRight className="text-muted-foreground" />
            </Button>
          ))}
        </section>
        <OccupationDialog open={changingJob} onClose={() => setChangingJob(false)} current={job} />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {APPS.map((app) => (
            <article key={app.id} className="flex flex-col items-start gap-2 rounded-xl border p-4">
              <span className={cn('flex size-10 items-center justify-center rounded-xl', app.tint)}><app.icon className="size-5" /></span>
              <h3 className="font-semibold">{t(app.name)}</h3>
              <p className="flex-1 text-sm text-muted-foreground">{t(app.purpose)}</p>
              {installed.includes(app.id)
                ? (
                  <div className="flex gap-2">
                    <Button variant="outline" onClick={() => setOpenId(app.id)}>{t('common.open')}</Button>
                    <Button variant="ghost" aria-label={t('apps.removeApp', { name: t(app.name) })}
                      onClick={() => { void uninstall(app.id); toast(t('apps.removed', { name: t(app.name) })); }}>{t('common.remove')}</Button>
                  </div>
                )
                : <Button onClick={() => void install([app.id])}><Plus />{t('apps.add')}</Button>}
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}
