'use client';

import { useState } from 'react';
import { ArrowLeft, ChevronRight, ClipboardCheck, FilePlus2, Layers, Plus, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { Button } from '@/components/ui/button';
import { usePrompt } from '@/components/ui/dialogs-provider';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { useFormatters, useT } from '@/lib/i18n';
import type { AppId, AppProps } from './apps-view';
import type { Course, Material } from './study-logic';
import { AgentPicker, DeleteButton, JobList, MaterialChip, MaterialDialog, useStudyAgent } from './study-ui';
import { useStudy } from './use-study';

export function CourseHub({ openApp }: AppProps) {
  const t = useT();
  const prompt = usePrompt();
  const { list, update, select } = useStudy();
  const [openId, setOpenId] = useState<string | null>(null);
  const courses = list('course');
  const open = courses.find(({ id }) => id === openId);
  if (open) return <CourseDetail id={open.id} course={open.doc} onBack={() => setOpenId(null)} openApp={openApp} />;

  const create = async () => {
    const name = (await prompt({ title: t('apps.newCourse'), placeholder: t('apps.courseName'), confirmText: t('common.create') }))?.trim();
    if (!name) return;
    const id = crypto.randomUUID();
    setOpenId(id);
    await update('course', id, () => ({ name, materials: [], summaries: [], createdAt: Date.now() })).catch(() => {});
  };

  return (
    <>
      <Button className="self-start" onClick={() => void create()}><Plus />{t('apps.newCourse')}</Button>
      {courses.length === 0 && (
        <Empty className="border"><EmptyHeader><EmptyTitle>{t('apps.noCourses')}</EmptyTitle><EmptyDescription>{t('apps.noCoursesHint')}</EmptyDescription></EmptyHeader></Empty>
      )}
      {courses.map(({ id, doc }) => (
        <button key={id} type="button" className="flex items-center gap-3 rounded-xl border p-4 text-left hover:bg-muted"
          // The course's materials become the ones the other two apps start from.
          onClick={() => { setOpenId(id); if (doc.materials.length) select({ materials: doc.materials }); }}>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{doc.name}</p>
            <p className="text-sm text-muted-foreground">
              {t('apps.materialCount', { count: doc.materials.length })} · {t('apps.summaryCount', { count: doc.summaries.length })}
            </p>
          </div>
          <ChevronRight className="size-4 text-muted-foreground" />
        </button>
      ))}
    </>
  );
}

function CourseDetail({ id, course, onBack, openApp }: { id: string; course: Course; onBack: () => void; openApp: (id: AppId) => void }) {
  const t = useT();
  const { formatDateTime } = useFormatters();
  const { list, update, remove, select, request } = useStudy();
  const agent = useStudyAgent();
  const [picking, setPicking] = useState(false);

  const setMaterials = (materials: Material[]) => {
    select({ materials });
    update('course', id, (now) => ({ ...(now ?? course), materials })).catch(() => {});
  };
  const summarizing = (m: Material) =>
    list('job').some(({ doc }) => doc.kind === 'summary' && doc.courseId === id && doc.materials[0].id === m.id);
  const summarize = async (material: Material) => {
    if (!agent) return;
    try {
      await request({ kind: 'summary', courseId: id, agent, title: t('apps.summaryOf', { name: material.name }), materials: [material] });
    } catch { toast.error(t('apps.requestFailed')); }
  };

  return (
    <>
      <div className="flex items-center gap-2">
        <Button size="icon-sm" variant="ghost" aria-label={t('common.back')} onClick={onBack}><ArrowLeft /></Button>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold">{course.name}</h1>
        <DeleteButton name={course.name} onDelete={() => { onBack(); remove('course', id).catch(() => {}); }} />
      </div>

      <section className="flex flex-col gap-3 rounded-xl border p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="flex-1 text-sm font-semibold">{t('apps.materials')}</h2>
          <AgentPicker />
          <Button variant="outline" onClick={() => setPicking(true)}><FilePlus2 />{t('apps.addMaterials')}</Button>
        </div>
        {course.materials.length === 0 && <p className="text-sm text-muted-foreground">{t('apps.courseEmpty')}</p>}
        {course.materials.map((m) => (
          <div key={`${m.kind}:${m.id}`} className="flex items-center gap-2">
            <div className="min-w-0 flex-1"><MaterialChip material={m} onRemove={() => setMaterials(course.materials.filter((x) => x !== m))} /></div>
            <Button size="sm" variant="ghost" disabled={!agent || summarizing(m)} onClick={() => void summarize(m)}><Sparkles />{t('apps.summarize')}</Button>
          </div>
        ))}
        {course.materials.length > 0 && (
          <div className="flex flex-wrap gap-2 border-t pt-3">
            <Button size="sm" variant="outline" onClick={() => { select({ materials: course.materials }); openApp('study-cards'); }}><Layers />{t('apps.makeCards')}</Button>
            <Button size="sm" variant="outline" onClick={() => { select({ materials: course.materials }); openApp('exam-simulator'); }}><ClipboardCheck />{t('apps.makeQuiz')}</Button>
          </div>
        )}
      </section>

      <JobList filter={(job) => job.kind === 'summary' && job.courseId === id} />
      {course.summaries.map((s) => (
        <article key={s.id} className="flex flex-col gap-3 rounded-xl border p-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {t('apps.source')}<MaterialChip material={s.source} />
            <span className="ml-auto">{formatDateTime(s.createdAt)}</span>
            <DeleteButton name={t('apps.summaryOf', { name: s.source.name })}
              onDelete={() => { update('course', id, (now) => ({ ...(now ?? course), summaries: (now ?? course).summaries.filter((x) => x.id !== s.id) })).catch(() => {}); }} />
          </div>
          <div className="text-sm"><MarkdownContent content={s.text} agentNames={[]} /></div>
        </article>
      ))}
      <MaterialDialog open={picking} onOpenChange={setPicking} value={course.materials} onSave={setMaterials} />
    </>
  );
}
