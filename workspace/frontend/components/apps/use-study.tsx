'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { workspaceApi } from '@/lib/api';
import { eventToMessage } from '@/lib/types';
import { useWorkspace } from '@/lib/workspace-context';
import { useT } from '@/lib/i18n';
import {
  buildPrompt, parseCards, parseQuestions, parseSummary,
  type Job, type Selection, type StudyDocs, type StudyKind,
} from './study-logic';

const POLL_MS = 4000;
const EMPTY_SELECTION: Selection = { materials: [] };

type Docs = Record<string, unknown>;
type JobRequest = Job extends infer J ? J extends Job ? Omit<J, 'thread' | 'startedAt'> : never : never;

const docKey = (kind: StudyKind, id: string) => `study.${kind}.${id}`;

interface Study {
  loading: boolean;
  /** Nothing is kept for someone without an account, so the apps stay closed to them. */
  signedIn: boolean;
  failed: boolean;
  reload: () => Promise<void>;
  installed: string[];
  install: (ids: string[]) => Promise<void>;
  /** Takes an app out of the workspace; what was made with it stays, for adding it again. */
  uninstall: (id: string) => Promise<void>;
  selection: Selection;
  select: (change: Partial<Selection>) => void;
  /** Newest first. */
  list: <K extends StudyKind>(kind: K) => { id: string; doc: StudyDocs[K] }[];
  get: <K extends StudyKind>(kind: K, id: string) => StudyDocs[K] | undefined;
  update: <K extends StudyKind>(kind: K, id: string, change: (doc: StudyDocs[K] | undefined) => StudyDocs[K]) => Promise<void>;
  remove: (kind: StudyKind, id: string) => Promise<void>;
  /** Ask the agent; the result appears by itself, also after a reload. */
  request: (job: JobRequest) => Promise<void>;
  /** What the agent last said about a job without delivering it, by job id. */
  jobNotes: Record<string, string>;
}

const StudyContext = createContext<Study | null>(null);

export function useStudy(): Study {
  const study = useContext(StudyContext);
  if (!study) throw new Error('useStudy must be used within <StudyProvider>');
  return study;
}

/** The student apps' documents: loaded once, changed optimistically, saved in order. */
export function StudyProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const { currentUser, files, knowledge } = useWorkspace();
  const [docs, setDocs] = useState<Docs>({});
  const [installed, setInstalled] = useState<string[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'failed' | 'signedOut'>('loading');
  const [jobNotes, setJobNotes] = useState<Record<string, string>>({});
  // The latest documents, readable before React renders them.
  const docsRef = useRef<Docs>({});
  // Saves run one after another, so an older version never lands last.
  const saves = useRef<Promise<unknown>>(Promise.resolve());

  const commit = useCallback((next: Docs) => { docsRef.current = next; setDocs(next); }, []);

  const reload = useCallback(async () => {
    try {
      let pending;
      let study: Awaited<ReturnType<typeof workspaceApi.listStudyDocuments>>;
      let apps: Awaited<ReturnType<typeof workspaceApi.getPersonalSetting<{ installed: string[] }>>>;
      // A read that raced a save would undo it on screen: read again.
      do {
        pending = saves.current;
        await pending.catch(() => {});
        [study, apps] = await Promise.all([
          workspaceApi.listStudyDocuments(), workspaceApi.getPersonalSetting<{ installed: string[] }>('apps'),
        ]);
      } while (pending !== saves.current);
      commit(study.items);
      setInstalled(apps.value?.installed ?? []);
      setState(study.persisted ? 'ready' : 'signedOut');
    } catch {
      setState((s) => (s === 'loading' ? 'failed' : s));
    }
  }, [commit]);

  // Runs again each time the view is shown, which picks up other devices' changes.
  useEffect(() => { void reload(); }, [reload]);

  const save = useCallback(<T,>(write: () => Promise<T>): Promise<T> => {
    const run = saves.current.catch(() => {}).then(write);
    saves.current = run;
    run.catch(() => { toast.error(t('apps.saveFailed')); void reload(); });
    return run;
  }, [reload, t]);

  const put = useCallback((key: string, value: unknown) => {
    commit({ ...docsRef.current, [key]: value });
    return save(() => workspaceApi.putPersonalSetting(key, value));
  }, [commit, save]);

  const get = useCallback(<K extends StudyKind>(kind: K, id: string) =>
    docsRef.current[docKey(kind, id)] as StudyDocs[K] | undefined, []);

  const update = useCallback<Study['update']>((kind, id, change) => put(docKey(kind, id), change(get(kind, id))), [get, put]);

  const remove = useCallback((kind: StudyKind, id: string) => {
    const { [docKey(kind, id)]: _gone, ...rest } = docsRef.current;
    commit(rest);
    return save(() => workspaceApi.deleteStudyDocument(docKey(kind, id)));
  }, [commit, save]);

  const list = useCallback(<K extends StudyKind>(kind: K) => {
    const prefix = docKey(kind, '');
    const at = (doc: StudyDocs[StudyKind]) => ('createdAt' in doc ? doc.createdAt : doc.startedAt);
    return Object.entries(docs)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, doc]) => ({ id: key.slice(prefix.length), doc: doc as StudyDocs[K] }))
      .sort((a, b) => at(b.doc) - at(a.doc));
  }, [docs]);

  const putInstalled = useCallback(async (next: string[]) => {
    if (next.length === installed.length) return;
    setInstalled(next);
    await save(() => workspaceApi.putPersonalSetting('apps', { installed: next })).catch(() => setInstalled(installed));
  }, [installed, save]);
  const install = useCallback((ids: string[]) => putInstalled([...new Set([...installed, ...ids])]), [installed, putInstalled]);
  const uninstall = useCallback((id: string) => putInstalled(installed.filter((app) => app !== id)), [installed, putInstalled]);

  const selection = (docs['study.selection'] as Selection | undefined) ?? EMPTY_SELECTION;
  const select = useCallback((change: Partial<Selection>) => {
    const current = (docsRef.current['study.selection'] as Selection | undefined) ?? EMPTY_SELECTION;
    put('study.selection', { ...current, ...change }).catch(() => {});
  }, [put]);

  const request = useCallback<Study['request']>(async (wanted) => {
    // The materials are private to the student, so the thread that names them is too.
    const thread = await workspaceApi.createChannel({
      title: wanted.title, titleManuallySet: true, creatorId: currentUser.id,
      master: wanted.agent, participants: [wanted.agent], visibility: 'private',
    });
    const job = { ...wanted, thread: thread.sessionId, startedAt: Date.now() } as Job;
    const id = crypto.randomUUID();
    await put(docKey('job', id), job);
    try {
      await workspaceApi.sendMessage(
        job.thread, buildPrompt(job, Object.fromEntries(knowledge.map((k) => [k.id, k.slug]))),
        currentUser.name, [job.agent],
        job.materials.filter((m) => m.kind === 'file').map((m) => ({
          fileId: m.id, filename: m.name, url: workspaceApi.getFileUrl(m.id),
          contentType: files.find((f) => f.id === m.id)?.contentType ?? 'application/octet-stream',
        })),
        currentUser.id,
      );
    } catch (error) {
      await remove('job', id).catch(() => {});
      throw error;
    }
  }, [currentUser.id, currentUser.name, files, knowledge, put, remove]);

  /** Saves what a reply holds for the job. False when it holds no result. */
  const deliver = useCallback(async (id: string, job: Job, reply: string): Promise<boolean> => {
    const createdAt = Date.now();
    // Saved under the job's id, so two open tabs collecting it make one result.
    if (job.kind === 'summary') {
      const text = parseSummary(reply);
      if (!text) return false;
      if (get('course', job.courseId)) {
        await update('course', job.courseId, (course) => ({
          ...course!,
          summaries: [{ id, source: job.materials[0], text, createdAt }, ...course!.summaries.filter((s) => s.id !== id)],
        }));
      }
    } else if (job.kind === 'deck') {
      const cards = parseCards(reply);
      if (!cards) return false;
      await update('deck', id, (deck) => deck ?? { title: job.title, cards, createdAt });
    } else {
      const questions = parseQuestions(reply);
      if (!questions) return false;
      await update('quiz', id, (quiz) => quiz ?? { title: job.title, minutes: job.minutes, questions, attempts: [], createdAt });
    }
    await remove('job', id);
    // Its thread has done its work; it stays readable among the archived ones.
    await workspaceApi.updateChannel(job.thread, { status: 'archived' }).catch(() => {});
    return true;
  }, [get, remove, update]);

  const jobIds = list('job').map(({ id }) => id).join(' ');
  useEffect(() => {
    if (!jobIds) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const collect = async (id: string) => {
      const job = get('job', id);
      if (!job) return;
      const { events } = await workspaceApi.loadMessageHistory(job.thread, { limit: 20 });
      const replies = events.map(eventToMessage).filter((m) => m.senderType === 'agent' && m.messageType === 'chat' && m.content.trim());
      for (const reply of replies) {
        if (!active || !get('job', id)) return;
        if (await deliver(id, job, reply.content)) return;
      }
      if (active && replies[0]) setJobNotes((notes) => ({ ...notes, [id]: replies[0].content }));
    };
    const poll = async () => {
      // One job's failure (offline, a deleted thread) must not hold up the others.
      await Promise.allSettled(jobIds.split(' ').map(collect));
      if (active) timer = setTimeout(poll, POLL_MS);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [jobIds, get, deliver]);

  const value = useMemo<Study>(() => ({
    loading: state === 'loading', signedIn: state !== 'signedOut', failed: state === 'failed',
    reload, installed, install, uninstall, selection, select, list, get, update, remove, request, jobNotes,
  }), [state, reload, installed, install, uninstall, selection, select, list, get, update, remove, request, jobNotes]);

  return <StudyContext.Provider value={value}>{children}</StudyContext.Provider>;
}
