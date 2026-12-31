/** The student apps' data and rules: no React, no network. */

/** Something to study from: a workspace file, or a note in Knowledge. */
export interface Material { kind: 'file' | 'knowledge'; id: string; name: string }

/** The materials and agent the student last picked, shared by the three apps. */
export interface Selection { materials: Material[]; agent?: string }

export interface Summary { id: string; source: Material; text: string; createdAt: number }
export interface Course { name: string; materials: Material[]; summaries: Summary[]; createdAt: number }

export interface Card { id: string; front: string; back: string; due: number; /** Days until the next review after "Got it". */ interval: number }
export interface Deck { title: string; cards: Card[]; createdAt: number }

export interface Question { question: string; options: string[]; answer: number; explanation: string }
export interface Attempt { startedAt: number; finishedAt: number | null; answers: (number | null)[] }
export interface Quiz { title: string; minutes: number; questions: Question[]; attempts: Attempt[]; createdAt: number }

/** Work asked of an agent and not back yet. The result is saved under the job's own id. */
export type Job = { thread: string; agent: string; title: string; materials: Material[]; startedAt: number } & (
  | { kind: 'summary'; courseId: string }
  | { kind: 'deck'; count: number }
  | { kind: 'quiz'; count: number; minutes: number }
);

export interface StudyDocs { course: Course; deck: Deck; quiz: Quiz; job: Job }
export type StudyKind = keyof StudyDocs;

const DAY = 24 * 60 * 60 * 1000;
/** A missed card comes back in the same sitting. */
const AGAIN_DELAY = 10 * 60 * 1000;
const MAX_INTERVAL = 180;
const MAX_ATTEMPTS = 20;

/** "Got it" pushes a card out 1, 2, 4, … days; "Again" brings it back in minutes and starts over. */
export function reviewCard(card: Card, gotIt: boolean, now = Date.now()): Card {
  if (!gotIt) return { ...card, interval: 0, due: now + AGAIN_DELAY };
  const interval = Math.min(MAX_INTERVAL, card.interval ? card.interval * 2 : 1);
  return { ...card, interval, due: now + interval * DAY };
}

export const dueCards = (deck: Deck, now = Date.now()) =>
  deck.cards.filter((card) => card.due <= now).sort((a, b) => a.due - b.due);

export const attemptDeadline = (quiz: Quiz, attempt: Attempt) => attempt.startedAt + quiz.minutes * 60_000;

export const attemptScore = (quiz: Quiz, attempt: Attempt) =>
  quiz.questions.filter((q, i) => attempt.answers[i] === q.answer).length;

/** The attempt still being taken, if any: always the newest. */
export const openAttempt = (quiz: Quiz): Attempt | null => {
  const last = quiz.attempts.at(-1);
  return last && last.finishedAt === null ? last : null;
};

export function startAttempt(quiz: Quiz, now = Date.now()): Quiz {
  if (openAttempt(quiz)) return quiz;
  const attempt: Attempt = { startedAt: now, finishedAt: null, answers: quiz.questions.map(() => null) };
  return { ...quiz, attempts: [...quiz.attempts, attempt].slice(-MAX_ATTEMPTS) };
}

const changeOpen = (quiz: Quiz, change: (attempt: Attempt) => Attempt): Quiz =>
  openAttempt(quiz) ? { ...quiz, attempts: [...quiz.attempts.slice(0, -1), change(quiz.attempts.at(-1)!)] } : quiz;

/** Answers after time is up do not count. */
export const answerQuestion = (quiz: Quiz, index: number, option: number, now = Date.now()): Quiz =>
  changeOpen(quiz, (a) => now >= attemptDeadline(quiz, a) ? a
    : { ...a, answers: a.answers.map((old, i) => (i === index ? option : old)) });

export const finishAttempt = (quiz: Quiz, now = Date.now()): Quiz =>
  changeOpen(quiz, (a) => ({ ...a, finishedAt: Math.min(now, attemptDeadline(quiz, a)) }));

/** The review card a missed question becomes; the same question always makes the same card. */
export function questionCard(quizId: string, quiz: Quiz, index: number, now = Date.now()): Card {
  const q = quiz.questions[index];
  return {
    id: `${quizId}-${index}`, front: q.question, due: now, interval: 0,
    back: [q.options[q.answer], q.explanation].filter(Boolean).join('\n\n'),
  };
}

// ── Asking an agent ─────────────────────────────────────────────────────────

const REPLY_RULES = 'Reply in this thread with one JSON object and nothing else: no introduction, no code comments, no file. '
  + 'Write in the language of the materials. Use only what the materials say. '
  + 'If you cannot open a material, do not make anything up: say so in plain words instead of JSON.';

export function buildPrompt(job: Job, knowledgeSlugs: Record<string, string>): string {
  const sources = job.materials.map((m) =>
    m.kind === 'knowledge' ? `- “${m.name}” → @knowledge:${knowledgeSlugs[m.id] ?? m.id}` : `- “${m.name}” (attached file)`).join('\n');
  const ask = job.kind === 'summary'
    ? 'Summarize this lecture for a student: the key ideas, definitions and anything likely to be examined. '
      + 'Format: {"summary": "<Markdown text>"}'
    : job.kind === 'deck'
      ? `Write ${job.count} flashcards from these materials. Each front is one question or term; each back is a short answer. `
        + 'Format: {"cards": [{"front": "…", "back": "…"}]}'
      : `Write ${job.count} multiple-choice questions from these materials, each with 4 different options and exactly one right answer. `
        + 'Vary which option is right. "answer" is the right option\'s position, counting from 0. "explanation" says why it is right. '
        + 'Format: {"questions": [{"question": "…", "options": ["…", "…", "…", "…"], "answer": 0, "explanation": "…"}]}';
  return `${ask}\n\nMaterials:\n${sources}\n\n${REPLY_RULES}`;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The JSON object in a reply, with or without prose or a code fence around it. */
function replyObject(reply: string): Record<string, unknown> | null {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(reply.slice(start, end + 1));
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** What an agent's reply holds for a job, or null when it is not (yet) a usable result. Malformed entries are dropped. */
export function parseSummary(reply: string): string | null {
  return text(replyObject(reply)?.summary) || null;
}

export function parseCards(reply: string, now = Date.now()): Card[] | null {
  const raw = replyObject(reply)?.cards;
  if (!Array.isArray(raw)) return null;
  const cards = raw.flatMap((c, i): Card[] => {
    const front = text(c?.front);
    const back = text(c?.back);
    return front && back ? [{ id: String(i), front, back, due: now, interval: 0 }] : [];
  });
  return cards.length ? cards : null;
}

export function parseQuestions(reply: string): Question[] | null {
  const raw = replyObject(reply)?.questions;
  if (!Array.isArray(raw)) return null;
  const questions = raw.flatMap((q): Question[] => {
    const question = text(q?.question);
    const options: string[] = Array.isArray(q?.options) ? q.options.map(text) : [];
    const valid = question && options.length >= 2 && options.every(Boolean) && new Set(options).size === options.length
      && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < options.length;
    return valid ? [{ question, options, answer: q.answer, explanation: text(q.explanation) }] : [];
  });
  return questions.length ? questions : null;
}
