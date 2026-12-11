import { describe, expect, it, vi } from 'vitest';
import { compactCount, countJamView, fetchJamSocial, markViewed, setJamLike, viewedKey, viewedToday, withLike } from './jam-social';

const reply = (data: unknown) => vi.fn(async () => new Response(JSON.stringify({ code: 0, data }), { status: 200 }));

describe('jam social', () => {
  it('writes counts short enough for a header', () => {
    expect([0, 7, 999, 1000, 1249, 15_500, 123_456, 1_200_000, -3, NaN].map(compactCount))
      .toEqual(['0', '7', '999', '1K', '1.2K', '15.5K', '123K', '1.2M', '0', '0']);
  });

  it('reports a view once a day per browser', () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } };
    const today = new Date('2026-12-11T10:00:00Z');
    expect(viewedToday('tok', storage, today)).toBe(false);
    markViewed('tok', storage, today);
    expect(kept.get(viewedKey('tok'))).toBe('2026-12-11');
    expect(viewedToday('tok', storage, today)).toBe(true);
    expect(viewedToday('tok', storage, new Date('2026-12-12T00:01:00Z'))).toBe(false);
    expect(viewedToday('other', storage, today)).toBe(false);
    expect(viewedToday('tok', null, today)).toBe(false);
  });

  it('shows a like at once and never goes below zero', () => {
    const state = { views: 3, likes: 0, forks: 1, liked: false };
    expect(withLike(state, true)).toEqual({ views: 3, likes: 1, forks: 1, liked: true });
    expect(withLike(withLike(state, true), false)).toEqual(state);
    expect(withLike(state, false)).toBe(state);
    expect(withLike({ ...state, liked: true }, false).likes).toBe(0);
  });

  it('sends the sign-in only when there is one', async () => {
    const fetchImpl = reply({ views: 1, likes: 0, forks: 0, liked: false });
    await fetchJamSocial('a b', null, { fetchImpl, baseUrl: 'https://api.test' });
    await countJamView('tok', 'bearer-1', { fetchImpl, baseUrl: 'https://api.test' });
    await setJamLike('tok', 'bearer-1', true, { fetchImpl, baseUrl: 'https://api.test' });
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe('https://api.test/v1/jam/public/social/a%20b');
    expect(calls[0][1].headers).toEqual({});
    expect(calls[1][0]).toBe('https://api.test/v1/jam/public/social/tok/view');
    expect(calls[1][1]).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer bearer-1' } });
    expect(calls[2][1]).toMatchObject({ method: 'PUT', body: '{"on":true}' });
  });
});
