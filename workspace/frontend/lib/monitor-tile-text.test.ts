import { describe, it, expect } from 'vitest';
import { elapsedShort, parseTileStep, shortCommand, tileReplyParagraphs } from './monitor-tile-text';

describe('monitor tile text', () => {
  it('drops the folder change in front of a command', () => {
    expect(shortCommand('cd ~/works/shop && npx vitest run src/checkout 2>&1 | tail -8')).toBe('npx vitest run src/checkout 2>&1 | tail -8');
    expect(shortCommand('cd /tmp/a; cd "b c" && git status')).toBe('git status');
    expect(shortCommand('cd /tmp/a')).toBe('cd /tmp/a');
    expect(shortCommand('grep -rn cd src')).toBe('grep -rn cd src');
  });
  it('tells a tool step from the agent speaking', () => {
    expect(parseTileStep('Bash › cd ~/x && npm test', 'status')).toEqual({ kind: 'tool', tool: 'Bash', label: 'npm test' });
    expect(parseTileStep('Edit › src/a.ts', 'status')).toEqual({ kind: 'tool', tool: 'Edit', label: 'src/a.ts' });
    expect(parseTileStep("**Using tool:** `Read`\n{'file_path': '/a/b.ts'}", 'status')).toEqual({ kind: 'tool', tool: 'Read', label: '/a/b.ts' });
    expect(parseTileStep('**Running:** `cd a && ls`', 'status')).toEqual({ kind: 'tool', tool: 'Bash', label: 'ls' });
    expect(parseTileStep('The test passes now. Running the **full** suite.', 'status')).toEqual({ kind: 'note', tool: '', label: 'The test passes now. Running the full suite.' });
    expect(parseTileStep('thinking...', 'thinking').kind).toBe('thinking');
    expect(parseTileStep('**Thinking:**\nCheck the pool size', 'thinking')).toEqual({ kind: 'note', tool: '', label: 'Check the pool size' });
  });
  it('turns a reply into plain paragraphs without markdown marks', () => {
    const reply = 'Per seat, with **three agents** free.\n\n## Why\n\n| Competitor | Model |\n|---|---|\n| A | per seat |\n\n- one\n- [two](https://x.test)\n\n```\ncode line\n```';
    expect(tileReplyParagraphs(reply)).toEqual([
      'Per seat, with three agents free.',
      'Why',
      'Competitor · Model\nA · per seat',
      '• one\n• two',
      'code line',
    ]);
    expect(tileReplyParagraphs('')).toEqual([]);
    expect(tileReplyParagraphs('snake_case_name and 2 * 3 * 4')).toEqual(['snake_case_name and 2 * 3 * 4']);
  });
  it('says how long in the shortest form', () => {
    expect([5_000, 60_000, 4 * 60_000 + 30_000, 3_600_000, 3_900_000].map(elapsedShort)).toEqual(['5s', '1m', '4m', '1h', '1h 5m']);
  });
});
