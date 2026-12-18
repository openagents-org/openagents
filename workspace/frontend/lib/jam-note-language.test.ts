import { describe, expect, it, vi } from 'vitest';

import { inReaderLanguage, notesLanguage, offersTranslation, readerLanguage, saveChoice, savedChoice, toNoteTranslation, translatedCount } from './jam-note-language';
import { guestResourceSource, jamResourceSource } from './share-resources';

const zh = [{ id: 'a', title: '关于这个项目', summary: '这是一个把 Markdown 存进公众号草稿箱的命令行工具，一条命令就能完成。\n\n![演示](demo.html)' }];
const en = [{ id: 'a', title: 'About this project', summary: 'A small command line tool that saves Markdown into a drafts box with one command.' }];

describe('readerLanguage', () => {
  it('takes the first language the browser lists that can be translated into', () => {
    expect(readerLanguage(['en-US', 'zh-CN'])).toBe('en');
    expect(readerLanguage(['xx', 'zh-Hant-TW'])).toBe('zh');
    expect(readerLanguage(['xx'])).toBeNull();
    expect(readerLanguage(undefined)).toBeNull();
  });
});

describe('notesLanguage', () => {
  it('tells Chinese from Latin script, and says nothing on too little text', () => {
    expect(notesLanguage(zh)).toBe('zh');
    expect(notesLanguage(en)).toBe('latin');
    expect(notesLanguage([{ title: 'Hi', summary: '' }])).toBeNull();
  });
  it('does not count code, links and file names', () => {
    expect(notesLanguage([{ title: '怎么用', summary: '先安装，然后运行下面这条命令，把文章存进草稿箱里。\n\n```\nnpm install -g some-long-package-name --registry https://registry.example.com/npm/\n```\n[说明](https://example.com/a/very/long/path/to/the/documentation)' }])).toBe('zh');
  });
});

describe('offersTranslation', () => {
  it('offers only when the notes are plainly in another language', () => {
    expect(offersTranslation(zh, 'en')).toBe(true);
    expect(offersTranslation(zh, 'zh')).toBe(false);
    expect(offersTranslation(en, 'zh')).toBe(true);
    expect(offersTranslation(en, 'en')).toBe(false);
    expect(offersTranslation(en, 'es')).toBe(false);   // can't tell English from Spanish: don't ask
    expect(offersTranslation(zh, null)).toBe(false);
    expect(offersTranslation([], 'en')).toBe(false);
  });
});

describe('inReaderLanguage', () => {
  const topics = [{ id: 'a', title: '一', summary: '甲', addedBy: 'Mo' }, { id: 'b', title: '二', summary: '乙' }];
  const translation = toNoteTranslation({ lang: 'en', status: 'partial', notes: [
    { id: 'a', title: 'One', summary: 'First', translated: true }, { id: 'b', title: '二', summary: '乙', translated: false }, { id: 7 }] });
  it('lays the translated notes over the written ones and leaves the rest', () => {
    expect(inReaderLanguage(topics, translation)).toEqual([{ id: 'a', title: 'One', summary: 'First', addedBy: 'Mo' }, topics[1]]);
    expect(inReaderLanguage(topics, null)).toBe(topics);
    expect(translatedCount(topics, translation)).toBe(1);
  });
  it('reads a malformed answer as nothing translated', () => {
    expect(toNoteTranslation(null)).toEqual({ lang: '', status: 'unsupported', notes: [] });
  });
});

describe('the reader’s choice', () => {
  it('is kept, and survives storage that throws', () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } };
    expect(savedChoice(storage)).toBeNull();
    saveChoice(storage, 'original');
    expect(savedChoice(storage)).toBe('original');
    const broken = { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } };
    expect(savedChoice(broken)).toBeNull();
    expect(() => saveChoice(broken, 'translated')).not.toThrow();
  });
});

describe('fetchNoteTranslation', () => {
  const answer = { code: 0, data: { lang: 'en', status: 'done', notes: [{ id: 'a', title: 'One', summary: 'First', translated: true }] } };
  it('asks the public link for the notes in a language', async () => {
    const fetchImpl = vi.fn(async (_url: string) => new Response(JSON.stringify(answer), { status: 200 }));
    const got = await guestResourceSource('tok', { baseUrl: 'https://api.test', fetchImpl: fetchImpl as unknown as typeof fetch }).fetchNoteTranslation!('en');
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://api.test/v1/guest-links/public/tok/notes/translation?lang=en');
    expect(got.notes[0].title).toBe('One');
  });
  it('asks a jam by its address', async () => {
    const fetchImpl = vi.fn(async (_url: string) => new Response(JSON.stringify(answer), { status: 200 }));
    await jamResourceSource({ slug: 'abc', token: 't' } as never, { baseUrl: 'https://api.test', fetchImpl: fetchImpl as unknown as typeof fetch }).fetchNoteTranslation!('zh');
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://api.test/v1/guest-links/jam/notes/translation?network=abc&lang=zh');
  });
});
