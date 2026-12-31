'use client';

import { useRef, useState, type ComponentType } from 'react';
import { ArrowLeft, Check, ChevronRight, ClipboardCheck, FolderOpen, Layers, Plus, type LucideIcon } from 'lucide-react';
import { useLayout } from '@/components/layout/layout-context';
import { OccupationDialog } from '@/components/settings/occupation-dialog';
import { motion } from 'motion/react';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/dialogs-provider';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { desktopHost } from '@/lib/desktop-host';
import { useT, type MessageKey } from '@/lib/i18n';
import { useOccupation } from '@/lib/occupation';
import { cn } from '@/lib/utils';
import { CourseHub } from './course-hub';
import { DeleteIcon } from './delete-icon';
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

const GRID = 'grid gap-4 sm:grid-cols-2 lg:grid-cols-3';
const CARD = 'relative flex flex-col items-start gap-2 rounded-xl border bg-background p-4';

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
  const confirm = useConfirm();
  const [tab, setTab] = useState<'mine' | 'market'>('mine');
  // The desktop app can also remove a card by dragging it to the corner.
  const canDrag = desktopHost() !== null;
  const [drag, setDrag] = useState<'off' | 'away' | 'over'>('off');
  const dragged = useRef(false);
  const bin = useRef<HTMLDivElement>(null);
  // The pointer decides, not the card: in a small window a card can rest under the bin.
  const overBin = ({ x, y }: { x: number; y: number }) => {
    const box = bin.current?.getBoundingClientRect();
    return Boolean(box && x > box.left - 16 && y > box.top - 16);
  };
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
  const askRemove = async (app: (typeof APPS)[number]) => {
    if (await confirm({
      title: t('apps.removeApp', { name: t(app.name) }), description: t('apps.removeHint'), confirmText: t('apps.remove'), destructive: true,
    })) void uninstall(app.id);
  };
  const mine = APPS.filter((app) => installed.includes(app.id));
  const missing = APPS.filter((app) => !installed.includes(app.id));
  return (
    <div className="relative h-full">
      <div className={cn('h-full overflow-x-hidden', drag === 'off' ? 'overflow-y-auto' : 'overflow-y-hidden')}>
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 p-4 sm:p-6">
          <div>
            <h1 className="text-xl font-semibold">{t('apps.title')}</h1>
            <p className="text-sm text-muted-foreground">{t('apps.description')}</p>
          </div>
          <Tabs value={tab} onValueChange={(value) => setTab(value as typeof tab)} className="gap-4">
            <TabsList>
              <TabsTrigger value="mine">{t('apps.mine')}</TabsTrigger>
              <TabsTrigger value="market">{t('apps.market')}</TabsTrigger>
            </TabsList>
            <TabsContent value="mine" className="flex flex-col gap-4">
              {mine.length === 0 && (
                <Empty>
                  <EmptyHeader><EmptyTitle>{t('apps.mineEmpty')}</EmptyTitle></EmptyHeader>
                  <EmptyContent><Button onClick={() => setTab('market')}>{t('apps.browseMarket')}</Button></EmptyContent>
                </Empty>
              )}
              <div className={GRID}>
                {mine.map((app) => (
                  <motion.article key={app.id} drag={canDrag} dragSnapToOrigin dragMomentum={false}
                    whileDrag={{ scale: 1.03, zIndex: 10, cursor: 'grabbing' }}
                    onPointerDownCapture={() => { dragged.current = false; }}
                    onDragStart={() => { dragged.current = true; setDrag('away'); }}
                    onDrag={(_, { point }) => setDrag(overBin(point) ? 'over' : 'away')}
                    onDragEnd={() => { if (drag === 'over') void askRemove(app); setDrag('off'); }}
                    // A drag that began on a button is not a press of it.
                    onClickCapture={(event) => { if (dragged.current) event.stopPropagation(); dragged.current = false; }}
                    className={cn(CARD, canDrag && 'cursor-grab select-none')}>
                    <AppInfo app={app} />
                    <div className="flex w-full items-center justify-between">
                      <Button variant="outline" onClick={() => setOpenId(app.id)}>{t('common.open')}</Button>
                      <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-destructive"
                        aria-label={`${t('apps.remove')} ${t(app.name)}`} onClick={() => void askRemove(app)}><DeleteIcon className="size-4" /></Button>
                    </div>
                  </motion.article>
                ))}
              </div>
              {canDrag && mine.length > 0 && <p className="text-xs text-muted-foreground">{t('apps.dragHint')}</p>}
            </TabsContent>
            <TabsContent value="market" className="flex flex-col gap-4">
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
              <div className={GRID}>
                {APPS.map((app) => (
                  <article key={app.id} className={CARD}>
                    <AppInfo app={app} />
                    {installed.includes(app.id)
                      ? <Button variant="outline" onClick={() => setOpenId(app.id)}>{t('common.open')}</Button>
                      : <Button onClick={() => void install([app.id])}><Plus />{t('apps.add')}</Button>}
                  </article>
                ))}
              </div>
            </TabsContent>
          </Tabs>
          <OccupationDialog open={changingJob} onClose={() => setChangingJob(false)} current={job} />
        </div>
      </div>
      {drag !== 'off' && (
        <div ref={bin} aria-hidden className={cn(
          'pointer-events-none absolute right-6 bottom-6 z-20 flex size-16 origin-bottom-right items-center justify-center rounded-full border shadow-lg transition duration-150 animate-in fade-in zoom-in-75',
          drag === 'over' ? 'scale-150 border-transparent bg-destructive text-white' : 'bg-background text-muted-foreground',
        )}>
          <DeleteIcon className="size-6" />
        </div>
      )}
    </div>
  );
}

function AppInfo({ app }: { app: (typeof APPS)[number] }) {
  const t = useT();
  return (
    <>
      <span className={cn('flex size-10 items-center justify-center rounded-xl', app.tint)}><app.icon className="size-5" /></span>
      <h3 className="font-semibold">{t(app.name)}</h3>
      <p className="flex-1 text-sm text-muted-foreground">{t(app.purpose)}</p>
    </>
  );
}
