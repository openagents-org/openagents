import { describe, expect, it } from 'vitest';
import { byLastUsed, lastUsedLabel, matchWorkspaces, usedGroup } from './workspace-last-used';

// Local time on purpose: the label counts calendar days where the reader is.
const now = new Date(2026, 11, 29, 15, 0, 0).getTime();
const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).toISOString();
const label = (value: string | null) => lastUsedLabel(value, 'en-US', 'just now', now);

describe('lastUsedLabel', () => {
  it('counts minutes and hours within a day', () => {
    expect(label(new Date(now - 20_000).toISOString())).toBe('just now');
    expect(label(new Date(now - 5 * 60_000).toISOString())).toBe('5 minutes ago');
    expect(label(new Date(now - 3 * 3_600_000).toISOString())).toBe('3 hours ago');
  });

  it('counts calendar days within a week, never rounding up to a week', () => {
    expect(label(at(2026, 12, 28, 9))).toBe('yesterday');
    expect(label(at(2026, 12, 27, 23))).toBe('2 days ago');
    // Six days and twenty hours: still six days, not "7 days ago" or "last week".
    expect(label(at(2026, 12, 23, 1))).toBe('6 days ago');
  });

  it('gives the date from a week on, with the year when it is another year', () => {
    expect(label(at(2026, 12, 22))).toBe('Dec 22');
    expect(label(at(2026, 3, 4))).toBe('Mar 4');
    expect(label(at(2025, 11, 30))).toBe('Nov 30, 2025');
  });

  it('is empty for a missing or broken date', () => {
    expect(label(null)).toBe('');
    expect(label('not a date')).toBe('');
  });
});

describe('usedGroup', () => {
  it('groups by calendar day', () => {
    expect(usedGroup(at(2026, 12, 29, 0, 5), now)).toBe('today');
    expect(usedGroup(at(2026, 12, 28, 23, 55), now)).toBe('week');
    expect(usedGroup(at(2026, 12, 23), now)).toBe('week');
    expect(usedGroup(at(2026, 12, 22), now)).toBe('month');
    expect(usedGroup(at(2026, 11, 29), now)).toBe('older');
    expect(usedGroup(null, now)).toBe('older');
  });
});

describe('byLastUsed', () => {
  it('puts the most recently used first and the undated last', () => {
    const list = [
      { slug: 'a', lastActivityAt: at(2026, 12, 1) },
      { slug: 'b', lastActivityAt: null },
      { slug: 'c', lastActivityAt: at(2026, 12, 29) },
      { slug: 'd', lastActivityAt: at(2026, 12, 1) },
    ];
    expect(byLastUsed(list).map((w) => w.slug)).toEqual(['c', 'a', 'd', 'b']);
  });
});

describe('matchWorkspaces', () => {
  const list = [
    { name: 'OA Shared WS', slug: 'oa-shared' },
    { name: 'oa ws', slug: '3f38c41b' },
    { name: 'Marketing', slug: 'mkt' },
  ];
  it('matches every word in the name or the address, in any case', () => {
    expect(matchWorkspaces(list, 'oa').map((w) => w.slug)).toEqual(['oa-shared', '3f38c41b']);
    expect(matchWorkspaces(list, 'WS shared').map((w) => w.slug)).toEqual(['oa-shared']);
    expect(matchWorkspaces(list, '3f38').map((w) => w.slug)).toEqual(['3f38c41b']);
    expect(matchWorkspaces(list, '  ')).toHaveLength(3);
    expect(matchWorkspaces(list, 'nothing')).toHaveLength(0);
  });
});
