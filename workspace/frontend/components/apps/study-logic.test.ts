import { describe, expect, it } from 'vitest';
import {
  answerQuestion, attemptScore, buildPrompt, dueCards, finishAttempt, openAttempt, parseCards, parseQuestions,
  parseSummary, questionCard, reviewCard, startAttempt, type Card, type Job, type Quiz,
} from './study-logic';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const card: Card = { id: '0', front: 'f', back: 'b', due: NOW, interval: 0 };
const quiz: Quiz = {
  title: 'Q', minutes: 10, attempts: [], createdAt: NOW,
  questions: [
    { question: 'one', options: ['a', 'b'], answer: 1, explanation: 'because' },
    { question: 'two', options: ['a', 'b'], answer: 0, explanation: '' },
  ],
};

describe('review schedule', () => {
  it('spaces known cards out and brings missed ones back first', () => {
    const once = reviewCard(card, true, NOW);
    const twice = reviewCard(once, true, NOW);
    expect([once.due - NOW, twice.due - NOW]).toEqual([DAY, 2 * DAY]);
    const missed = reviewCard(twice, false, NOW);
    expect(missed.due).toBeLessThan(once.due);
    expect(reviewCard(missed, true, NOW).interval).toBe(1);
    const deck = { title: 'd', createdAt: NOW, cards: [{ ...once, id: '1' }, { ...missed, id: '2' }] };
    expect(dueCards(deck, NOW)).toEqual([]);
    expect(dueCards(deck, NOW + 2 * DAY).map((c) => c.id)).toEqual(['2', '1']);
  });
});

describe('quiz attempts', () => {
  it('scores the answers given and closes the attempt', () => {
    let q = startAttempt(quiz, NOW);
    expect(startAttempt(q, NOW + 5)).toBe(q);
    q = finishAttempt(answerQuestion(q, 0, 1, NOW + 1000), NOW + 2000);
    expect(openAttempt(q)).toBeNull();
    expect(attemptScore(q, q.attempts[0])).toBe(1);
    expect(q.attempts[0]).toMatchObject({ answers: [1, null], finishedAt: NOW + 2000 });
  });
  it('ignores answers after time is up, and ends the attempt at the deadline', () => {
    const late = NOW + 11 * 60_000;
    const q = finishAttempt(answerQuestion(startAttempt(quiz, NOW), 0, 1, late), late);
    expect(q.attempts[0]).toMatchObject({ answers: [null, null], finishedAt: NOW + 10 * 60_000 });
  });
  it('turns a question into one stable card', () => {
    expect(questionCard('q1', quiz, 0, NOW)).toEqual({ id: 'q1-0', front: 'one', back: 'b\n\nbecause', due: NOW, interval: 0 });
    expect(questionCard('q1', quiz, 1, NOW).back).toBe('a');
  });
});

describe('agent replies', () => {
  it('reads JSON inside a code fence or prose', () => {
    expect(parseSummary('Here:\n```json\n{"summary": "## A\\n```js\\nx={}\\n```"}\n```')).toBe('## A\n```js\nx={}\n```');
    expect(parseCards('{"cards":[{"front":" a ","back":"b"},{"front":"","back":"x"},null]}', NOW))
      .toEqual([{ id: '0', front: 'a', back: 'b', due: NOW, interval: 0 }]);
  });
  it('drops questions without exactly one valid answer', () => {
    const ok = { question: 'q', options: ['a', 'b'], answer: 0, explanation: 'e' };
    const bad = [{ ...ok, answer: 2 }, { ...ok, answer: '0' }, { ...ok, options: ['a', 'a'] }, { ...ok, options: ['a', ''] }, null];
    expect(parseQuestions(JSON.stringify({ questions: [...bad, ok] }))).toEqual([ok]);
    expect(parseQuestions(JSON.stringify({ questions: bad }))).toBeNull();
  });
  it('treats anything else as not a result', () => {
    for (const reply of ['', 'I cannot open the file.', '{broken', '{"cards": {}}', 'use {x} here'])
      expect([parseSummary(reply), parseCards(reply), parseQuestions(reply)]).toEqual([null, null, null]);
  });
});

it('names every material in the request', () => {
  const job: Job = {
    kind: 'deck', count: 12, thread: 't', agent: 'a', title: 'T', startedAt: NOW,
    materials: [{ kind: 'file', id: 'f', name: 'L1.pdf' }, { kind: 'knowledge', id: 'k', name: 'Notes' }],
  };
  const prompt = buildPrompt(job, { k: 'my-notes' });
  for (const part of ['12 flashcards', 'L1.pdf', '@knowledge:my-notes']) expect(prompt).toContain(part);
});
