'use client';

import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronRight, Layers, Timer, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/dialogs-provider';
import { useFormatters, useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { AppProps } from './apps-view';
import {
  answerQuestion, attemptDeadline, attemptScore, finishAttempt, openAttempt, questionCard, startAttempt,
  type Attempt, type Quiz,
} from './study-logic';
import { DeleteButton, GeneratePanel, JobList, NumberPicker } from './study-ui';
import { useStudy } from './use-study';

/** The deck missed questions are collected in. */
const MISSED_DECK = 'missed';

export function ExamSimulator({ openApp }: AppProps) {
  const t = useT();
  const { list, request, remove } = useStudy();
  const [openId, setOpenId] = useState<string | null>(null);
  const [count, setCount] = useState(10);
  const [minutes, setMinutes] = useState(10);
  const quizzes = list('quiz');
  const open = quizzes.find(({ id }) => id === openId);
  if (open) return <QuizDetail key={open.id} id={open.id} quiz={open.doc} onBack={() => setOpenId(null)} openApp={openApp} />;

  return (
    <>
      <GeneratePanel action={t('apps.makeQuiz')}
        options={<>
          <NumberPicker value={count} onChange={setCount} options={[5, 10, 20]} label={(n) => t('apps.questionCount', { count: n })} />
          <NumberPicker value={minutes} onChange={setMinutes} options={[5, 10, 20, 30, 60]} label={(n) => t('apps.minutes', { count: n })} />
        </>}
        onGenerate={(materials, agent) => request({ kind: 'quiz', count, minutes, agent, materials, title: t('apps.quizFrom', { name: materials[0].name }) })} />
      <JobList filter={(job) => job.kind === 'quiz'} />
      {quizzes.map(({ id, doc }) => {
        const last = doc.attempts.findLast((a) => a.finishedAt !== null);
        return (
          <div key={id} className="flex items-center gap-1 rounded-xl border p-2 pl-4">
            <button type="button" className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left" onClick={() => setOpenId(id)}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{doc.title}</p>
                <p className="text-sm text-muted-foreground">
                  {t('apps.questionCount', { count: doc.questions.length })} · {t('apps.minutes', { count: doc.minutes })}
                </p>
              </div>
              {openAttempt(doc) ? <Badge>{t('apps.inProgress')}</Badge>
                : last && <Badge variant="secondary">{attemptScore(doc, last)} / {doc.questions.length}</Badge>}
              <ChevronRight className="size-4 text-muted-foreground" />
            </button>
            <DeleteButton name={doc.title} onDelete={() => { remove('quiz', id).catch(() => {}); }} />
          </div>
        );
      })}
    </>
  );
}

function QuizDetail({ id, quiz, onBack, openApp }: { id: string; quiz: Quiz; onBack: () => void } & AppProps) {
  const t = useT();
  const { formatDateTime } = useFormatters();
  const { update } = useStudy();
  const finished = quiz.attempts.filter((a) => a.finishedAt !== null).reverse();
  const [shown, setShown] = useState(0);
  const current = openAttempt(quiz);
  const change = (next: (quiz: Quiz) => Quiz) => { update('quiz', id, (now) => next(now ?? quiz)).catch(() => {}); };
  const start = () => { setShown(0); change((q) => startAttempt(q)); };

  return (
    <>
      <div className="flex items-center gap-2">
        <Button size="icon-sm" variant="ghost" aria-label={t('common.back')} onClick={onBack}><ArrowLeft /></Button>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold">{quiz.title}</h1>
      </div>
      {current ? <TakeQuiz quiz={quiz} attempt={current} change={change} /> : <>
        <section className="flex flex-wrap items-center gap-3 rounded-xl border p-4">
          <p className="flex-1 text-sm text-muted-foreground">
            {t('apps.questionCount', { count: quiz.questions.length })} · {t('apps.minutes', { count: quiz.minutes })}
          </p>
          <Button onClick={start}>{t(finished.length ? 'apps.retake' : 'apps.startQuiz')}</Button>
        </section>
        {finished.length > 1 && (
          <div className="flex flex-wrap gap-2">
            {finished.map((a, i) => (
              <Button key={a.startedAt} size="sm" variant={i === shown ? 'secondary' : 'ghost'} onClick={() => setShown(i)}>
                {formatDateTime(a.finishedAt)} · {attemptScore(quiz, a)}/{quiz.questions.length}
              </Button>
            ))}
          </div>
        )}
        {finished[shown] && <Results quizId={id} quiz={quiz} attempt={finished[shown]} openApp={openApp} />}
      </>}
    </>
  );
}

function TakeQuiz({ quiz, attempt, change }: { quiz: Quiz; attempt: Attempt; change: (next: (quiz: Quiz) => Quiz) => void }) {
  const t = useT();
  const confirm = useConfirm();
  const deadline = attemptDeadline(quiz, attempt);
  const [now, setNow] = useState(Date.now);
  const left = Math.max(0, Math.ceil((deadline - now) / 1000));

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  // Time also runs out while the quiz is closed: it is then handed in on return.
  const expired = left === 0;
  useEffect(() => {
    if (expired) change((q) => finishAttempt(q));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `change` is new each render; expiry happens once
  }, [expired]);

  const unanswered = attempt.answers.filter((a) => a === null).length;
  const submit = async () => {
    if (unanswered && !(await confirm({ title: t('apps.submitQuiz'), description: t('apps.unanswered', { count: unanswered }), confirmText: t('apps.submitQuiz') }))) return;
    change((q) => finishAttempt(q));
  };

  return (
    <>
      <div role="timer" className={cn('sticky top-0 z-10 flex items-center gap-2 rounded-xl border bg-background p-3 text-sm tabular-nums', left <= 60 && 'text-destructive')}>
        <Timer className="size-4" />{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
        <span className="ml-auto text-muted-foreground">{attempt.answers.length - unanswered} / {attempt.answers.length}</span>
      </div>
      {quiz.questions.map((q, i) => (
        <fieldset key={i} disabled={expired} className="flex flex-col gap-2 rounded-xl border p-4">
          <legend className="sr-only">{q.question}</legend>
          <p className="font-medium" aria-hidden>{i + 1}. {q.question}</p>
          {q.options.map((option, n) => (
            <label key={n} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm hover:bg-muted', attempt.answers[i] === n && 'border-primary bg-muted')}>
              <input type="radio" name={`question-${i}`} className="mt-1 accent-primary" checked={attempt.answers[i] === n}
                onChange={() => change((quizNow) => answerQuestion(quizNow, i, n))} />
              {option}
            </label>
          ))}
        </fieldset>
      ))}
      <Button size="lg" onClick={() => void submit()}>{t('apps.submitQuiz')}</Button>
    </>
  );
}

function Results({ quizId, quiz, attempt, openApp }: { quizId: string; quiz: Quiz; attempt: Attempt } & AppProps) {
  const t = useT();
  const { get, update } = useStudy();
  const missed = quiz.questions.map((_, i) => i).filter((i) => attempt.answers[i] !== quiz.questions[i].answer);
  const saved = new Set(get('deck', MISSED_DECK)?.cards.map((c) => c.id));
  const unsaved = missed.filter((i) => !saved.has(`${quizId}-${i}`));
  const addCards = (indexes: number[]) => {
    update('deck', MISSED_DECK, (deck) => {
      const cards = deck?.cards ?? [];
      const added = indexes.map((i) => questionCard(quizId, quiz, i)).filter((c) => !cards.some((x) => x.id === c.id));
      return { title: deck?.title ?? t('apps.missedDeck'), createdAt: deck?.createdAt ?? Date.now(), cards: [...cards, ...added] };
    }).catch(() => {});
  };

  return (
    <>
      <section className="flex flex-wrap items-center gap-3 rounded-xl bg-muted p-4">
        <p className="flex-1 text-2xl font-semibold tabular-nums">{t('apps.score', { score: attemptScore(quiz, attempt), total: quiz.questions.length })}</p>
        {unsaved.length > 0 && <Button onClick={() => addCards(unsaved)}><Layers />{t('apps.addAllMissed', { count: unsaved.length })}</Button>}
        {missed.length > 0 && !unsaved.length && <Button variant="outline" onClick={() => openApp('study-cards')}><Layers />{t('apps.openCards')}</Button>}
      </section>
      {quiz.questions.map((q, i) => {
        const given = attempt.answers[i];
        const wrong = given !== q.answer;
        return (
          <article key={i} className="flex flex-col gap-2 rounded-xl border p-4 text-sm">
            <p className="flex items-start gap-2 font-medium">
              {wrong ? <X className="mt-0.5 size-4 shrink-0 text-destructive" /> : <Check className="mt-0.5 size-4 shrink-0 text-emerald-600" />}
              {i + 1}. {q.question}
            </p>
            {wrong && <p className="text-destructive">{t('apps.yourAnswer')} {given === null ? t('apps.noAnswer') : q.options[given]}</p>}
            <p>{t('apps.rightAnswer')} {q.options[q.answer]}</p>
            {q.explanation && <p className="text-muted-foreground">{q.explanation}</p>}
            {wrong && (
              <Button size="sm" variant="outline" className="self-start" disabled={saved.has(`${quizId}-${i}`)} onClick={() => addCards([i])}>
                {saved.has(`${quizId}-${i}`) ? <><Check />{t('apps.cardAdded')}</> : <><Layers />{t('apps.makeCard')}</>}
              </Button>
            )}
          </article>
        );
      })}
    </>
  );
}
