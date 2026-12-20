import { describe, expect, it } from 'vitest';
import { changeFrom, dailySeries, formatCost, formatTokens, niceScale, parseUsageSummary, tokenCounts } from './token-usage';

describe('tokenCounts', () => {
  it('reads a reply\'s usage and recomputes the total', () => {
    expect(tokenCounts({ input_tokens: 2, output_tokens: 3, cache_read_tokens: 100, cache_write_tokens: 20, total_tokens: 9, cost_usd: 0.01 }))
      .toEqual({ total: 125, input: 2, output: 3, cacheRead: 100, cacheWrite: 20, costUsd: 0.01 });
  });

  it('is null for a reply without usage', () => {
    expect(tokenCounts(undefined)).toBeNull();
    expect(tokenCounts({ input_tokens: 0 })).toBeNull();
    expect(tokenCounts({ input_tokens: 'many' })).toBeNull();
  });
});

describe('formatting', () => {
  it('keeps token counts short', () => {
    expect(formatTokens(842, 'en-US')).toBe('842');
    expect(formatTokens(12_440, 'en-US')).toBe('12.4K');
    expect(formatTokens(312_900, 'en-US')).toBe('313K');
    expect(formatTokens(3_140_000, 'en-US')).toBe('3.1M');
  });

  it('shows more digits for small costs', () => {
    expect(formatCost(0.0042, 'en-US')).toBe('$0.004');
    expect(formatCost(1.268, 'en-US')).toBe('$1.27');
    expect(formatCost(312.4, 'en-US')).toBe('$312');
  });
});

describe('dailySeries', () => {
  const agents = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((agent) => ({ agent }));
  const daily = [
    { date: '2026-12-17', total: 70, agents: { a: 30, b: 20, f: 15, g: 5 } },
    { date: '2026-12-18', total: 0, agents: {} },
  ];

  it('gives the five largest agents their own series and folds the rest', () => {
    const series = dailySeries({ agents, daily } as never);
    expect(series.names).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(series.hasOther).toBe(true);
    expect(series.days[0].values).toEqual([30, 20, 0, 0, 0, 20]);
    expect(series.days[1].values).toEqual([0, 0, 0, 0, 0, 0]);
    expect(series.max).toBe(70);
  });

  it('keeps an agent in its place when the page is limited to it', () => {
    const order = agents.map((a) => a.agent);
    const series = dailySeries({ agents: [{ agent: 'b' }], daily: [{ date: '2026-12-17', total: 20, agents: { b: 20 } }] } as never, order);
    expect(series.names).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(series.days[0].values).toEqual([0, 20, 0, 0, 0, 0]);
  });

  it('has no "Other" when every agent fits', () => {
    const series = dailySeries({ agents: agents.slice(0, 2), daily } as never);
    expect(series.hasOther).toBe(false);
    expect(series.days[0].values).toEqual([30, 20]);
  });
});

describe('niceScale', () => {
  it('rounds the axis up to a round number', () => {
    expect(niceScale(87_000)).toEqual({ top: 100_000, step: 25_000 });
    expect(niceScale(1_250_000)).toEqual({ top: 1_500_000, step: 500_000 });
    expect(niceScale(0)).toEqual({ top: 4, step: 1 });
  });
});

describe('changeFrom', () => {
  it('needs a previous period to compare with', () => {
    expect(changeFrom(0, 500)).toBeNull();
    expect(changeFrom(200, 300)).toBe(0.5);
    expect(changeFrom(200, 100)).toBe(-0.5);
  });
});

describe('parseUsageSummary', () => {
  it('reads the server\'s summary', () => {
    const summary = parseUsageSummary({
      days: 7, scope: 'workspace', can_see_workspace: true, previous_total_tokens: 40,
      totals: { replies: 2, total_tokens: 150, input_tokens: 150, cost_usd: 0.5 },
      daily: [{ date: '2026-12-18', total_tokens: 150, agents: { coder: 150 } }],
      agents: [{ agent: 'coder', display_name: 'Coder', replies: 2, input_tokens: 150, last_at: '2026-12-18T10:00:00+00:00' }],
      threads: [{ channel: null, title: null, private: true, deleted: false, replies: 2, input_tokens: 150 }],
      people: [{ email: null, replies: 2, input_tokens: 150 }],
      models: [{ model: 'm', replies: 2, input_tokens: 150 }],
    });
    expect(summary.totals).toMatchObject({ total: 150, replies: 2, costUsd: 0.5 });
    expect(summary.previousTotal).toBe(40);
    expect(summary.agents[0]).toMatchObject({ agent: 'coder', displayName: 'Coder', total: 150, lastAt: '2026-12-18T10:00:00+00:00' });
    expect(summary.threads[0]).toMatchObject({ channel: null, private: true });
    expect(summary.people[0].email).toBeNull();
    expect(summary.daily[0].agents).toEqual({ coder: 150 });
  });
});
