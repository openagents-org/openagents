import { describe, expect, it } from 'vitest';

import { splitNote } from '@/components/jam/jam-note';

it('places an artifact where a line names one of the jam’s files, and leaves other pictures as text', () => {
  const parts = splitNote('Intro line.\n\n![The dashboard](Q1-Budget.html)\n\nAfter it.\n![elsewhere](https://x.test/a.png)\n```\n![code](q1-budget.html)\n```', ['q1-budget.html', 'clip.mp4']);
  expect(parts.map((p) => p.kind)).toEqual(['text', 'embed', 'text']);
  expect(parts[1]).toEqual({ kind: 'embed', name: 'q1-budget.html', caption: 'The dashboard' });
  expect((parts[2] as { text: string }).text).toContain('![elsewhere]');
  expect((parts[2] as { text: string }).text).toContain('![code](q1-budget.html)');
  expect(splitNote('Only text.', [])).toEqual([{ kind: 'text', text: 'Only text.' }]);
});

describe('noteInView', () => {
  const tops = [{ id: 'a', top: -400 }, { id: 'b', top: 60 }, { id: 'c', top: 700 }];
  it('is the last note whose heading has reached the top of the page', async () => {
    const { noteInView } = await import('@/components/jam/jam-note');
    expect(noteInView(tops, 80)).toBe('b');
    expect(noteInView([{ id: 'a', top: 20 }, { id: 'b', top: 500 }], 80)).toBe('a');
    expect(noteInView([{ id: 'a', top: 200 }], 80)).toBe('a');
    expect(noteInView([], 80)).toBeNull();
  });
  it('is the last note at the end of the page, even when its heading cannot reach the top', async () => {
    const { noteInView } = await import('@/components/jam/jam-note');
    expect(noteInView(tops, 80, true)).toBe('c');
  });
});
