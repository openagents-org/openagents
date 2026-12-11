/** Views, likes and forks of a published jam: what its page shows, and the calls behind the numbers. */
import { getApiBaseUrl } from './api-base';
import { request, type GuestApiOptions } from './guest-thread-api';

export interface JamSocial { views: number; likes: number; forks: number; liked: boolean }

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

const url = (token: string, path = '', baseUrl = getApiBaseUrl()) => `${baseUrl}/v1/jam/public/social/${encodeURIComponent(token)}${path}`;
const auth = (bearer: string | null): Record<string, string> => (bearer ? { Authorization: `Bearer ${bearer}` } : {});

export function fetchJamSocial(token: string, bearer: string | null, options: GuestApiOptions = {}): Promise<JamSocial> {
  return request<JamSocial>(url(token, '', options.baseUrl), { method: 'GET', headers: auth(bearer) }, options);
}

/** This browser opened the jam: the server counts a visitor once a day and never counts the owner. */
export function countJamView(token: string, bearer: string | null, options: GuestApiOptions = {}): Promise<JamSocial> {
  return request<JamSocial>(url(token, '/view', options.baseUrl), { method: 'POST', headers: auth(bearer) }, options);
}

export function setJamLike(token: string, bearer: string, on: boolean, options: GuestApiOptions = {}): Promise<JamSocial> {
  return request<JamSocial>(url(token, '/like', options.baseUrl), {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...auth(bearer) }, body: JSON.stringify({ on }),
  }, options);
}

const day = (now: Date) => now.toISOString().slice(0, 10);
export const viewedKey = (token: string) => `oa-jam-viewed:${token}`;

/** Whether this browser already reported a view of the jam today (so a reload only reads the numbers). */
export function viewedToday(token: string, storage: Storage | null, now = new Date()): boolean {
  try { return storage?.getItem(viewedKey(token)) === day(now); } catch { return false; }
}

export function markViewed(token: string, storage: Storage | null, now = new Date()): void {
  try { storage?.setItem(viewedKey(token), day(now)); } catch { /* counted again next time, the server still limits it */ }
}

/** 0–999 as they are, then 1.2K, 34K, 1.2M: a count that fits in a header. */
export function compactCount(n: number): string {
  const value = Math.max(0, Math.floor(Number.isFinite(n) ? n : 0));
  if (value < 1000) return String(value);
  const [unit, size] = value < 1_000_000 ? ['K', 1000] as const : ['M', 1_000_000] as const;
  const scaled = value / size;
  const text = scaled < 100 ? (Math.floor(scaled * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.floor(scaled));
  return `${text}${unit}`;
}

/** The numbers right after a click, before the server answers. */
export function withLike(state: JamSocial, on: boolean): JamSocial {
  if (state.liked === on) return state;
  return { ...state, liked: on, likes: Math.max(0, state.likes + (on ? 1 : -1)) };
}
