import { expect, it } from 'vitest';

import { splitNote } from '@/components/jam/jam-note';

it('places an artifact where a line names one of the jam’s files, and leaves other pictures as text', () => {
  const parts = splitNote('Intro line.\n\n![The dashboard](Q1-Budget.html)\n\nAfter it.\n![elsewhere](https://x.test/a.png)\n```\n![code](q1-budget.html)\n```', ['q1-budget.html', 'clip.mp4']);
  expect(parts.map((p) => p.kind)).toEqual(['text', 'embed', 'text']);
  expect(parts[1]).toEqual({ kind: 'embed', name: 'q1-budget.html', caption: 'The dashboard' });
  expect((parts[2] as { text: string }).text).toContain('![elsewhere]');
  expect((parts[2] as { text: string }).text).toContain('![code](q1-budget.html)');
  expect(splitNote('Only text.', [])).toEqual([{ kind: 'text', text: 'Only text.' }]);
});
