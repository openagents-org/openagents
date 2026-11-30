import { describe, expect, it } from 'vitest';
import { excerptAround, fileReference, plainPreview, groupExchanges, matchExchanges, type JamMessage } from './jam-exchanges';

const messages: JamMessage[] = [
  { author: 'agent', text: 'An existing session' },
  { author: 'owner', text: 'Check the reconnect.', time: 'Nov 20 · 09:00' },
  { author: 'agent', text: 'Checked the trace.' },
  { author: 'agent', text: 'No duplicate replies.' },
  { author: 'owner', text: 'What about expiration?', time: 'Nov 21 · 10:00' },
  { author: 'owner', text: 'Also check guest access.', time: 'Nov 21 · 10:01' },
];
const groups = groupExchanges(messages);

describe('jam session exchanges', () => {
  it('preserves original indices for leading replies, multi-reply exchanges and unanswered questions', () => {
    expect(groups.map(group => group.indices)).toEqual([[0], [1, 2, 3], [4], [5]]);
    expect(groupExchanges([])).toEqual([]);
  });
  it('applies selection and author search to the same message before returning its exchange', () => {
    const selected = messages.map((_, i) => i === 2);
    expect(matchExchanges(groups, messages, selected, 'TRACE', 'selected', 'Nov 20')).toEqual([groups[1]]);
    expect(matchExchanges(groups, messages, selected, 'duplicate', 'selected', '')).toEqual([]);
    expect(matchExchanges(groups, messages, selected, 'trace', 'owner', '')).toEqual([]);
    expect(matchExchanges(groups, messages, selected, 'trace', 'agent', 'Nov 21')).toEqual([]);
  });
  it('links complete filenames while preserving punctuation in the name', () => {
    const pattern = fileReference('trace[1].json');
    expect(pattern.test('See logs/trace[1].json.')).toBe(true);
    expect(pattern.test('See old-trace[1].json')).toBe(false);
    expect(pattern.test('See trace[1].json.bak')).toBe(false);
    expect(pattern.test('See trace1.json')).toBe(false);
  });
  it('keeps a match visible deep inside a long message', () => {
    const text = 'Earlier context. '.repeat(80) + 'The guest did not receive duplicate replies.';
    expect(excerptAround(text, 'duplicate')).toContain('duplicate replies');
    expect(excerptAround(text, 'duplicate')).toMatch(/^…/);
    expect(excerptAround('Short answer.', '')).toBe('Short answer.');
  });
});

describe('plainPreview', () => {
  it('reads Markdown as one plain line', () => {
    expect(plainPreview('Done: see `support-handoff.md` and **the screenshots**.\n\n- Cursor saved\n- Replays skipped\n1. First\n## Notes\n> quoted [link](https://x.test)'))
      .toBe('Done: see support-handoff.md and the screenshots. Cursor saved Replays skipped First Notes quoted link');
    expect(plainPreview('```ts\nconst a = 1;\n```')).toBe('const a = 1;');
    expect(plainPreview('2 * 3 * 4 and snake_case_name')).toBe('2 * 3 * 4 and snake_case_name');
    expect(plainPreview('a**2 + b**2, __init__ and __main__')).toBe('a**2 + b**2, __init__ and __main__');
    expect(plainPreview('2024. A year')).toBe('2024. A year');
    expect(plainPreview('```py\n# comment\nx = 1\n```')).toBe('# comment x = 1');
    expect(plainPreview('[a](b(c)) and __very bold__')).toBe('a and very bold');
  });
  it('stays fast on pathological input', () => {
    const started = Date.now();
    plainPreview('**a '.repeat(20000));
    plainPreview('\n'.repeat(50000));
    expect(Date.now() - started).toBeLessThan(500);
  });
  it('shows a match that is only in the Markdown, as written', () => {
    expect(excerptAround('See [the docs](https://example.com/guide)', 'example.com')).toContain('example.com');
    expect(excerptAround('See `report.md`', 'report')).toBe('See report.md');
  });
});
