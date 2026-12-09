/** Live jams: a published jam whose agent posts on a schedule. What the owner sets, and what a visitor is told. */
import { getApiBaseUrl } from './api-base';
import { request, type GuestApiOptions } from './guest-thread-api';
import { jamHeaders, type JamCredentials } from './jam-api';
import type { JamPublicState } from './jam-fork';

/** When it posts: at a time of day (UTC) on some weekdays (null: every day), or every N minutes. */
export interface JamLiveSchedule { type: 'daily' | 'interval'; hour?: number | null; minute?: number | null; days?: number[] | null; intervalMinutes?: number | null }

/** The schedule as its owner set it, and how the last post went. */
export interface JamLive {
  on: boolean;
  instruction: string;
  schedule: JamLiveSchedule;
  nextAt: string | null;
  lastAt: string | null;
  lastStatus: string | null;
  /** It stopped by itself after posts kept failing; `lastError` says why. */
  stopped: boolean;
  lastError: string | null;
}

/** What a visitor may know: that it posts, how often, and when it last did. */
export interface JamLivePublic { schedule: JamLiveSchedule; nextAt: string | null; lastAt: string | null }

/** The owner's choice in the form: a time of day in their own clock, or an interval in hours. */
export interface LivePlan { type: 'daily' | 'interval'; localHour: number; hours: number }

export const LIVE_HOURS = [1, 2, 4, 6, 12];
export const LIVE_MAX_CHARS = 2000;

/** A time of day in UTC as the hour and minute of this computer's clock. */
export function localTime(hour: number, minute: number, now = new Date()): { hour: number; minute: number } {
  const at = new Date(now);
  at.setUTCHours(hour, minute, 0, 0);
  return { hour: at.getHours(), minute: at.getMinutes() };
}

/** An hour of this computer's clock as a UTC hour and minute (a half-hour time zone gives minute 30). */
export function utcTime(localHour: number, now = new Date()): { hour: number; minute: number } {
  const at = new Date(now);
  at.setHours(localHour, 0, 0, 0);
  return { hour: at.getUTCHours(), minute: at.getUTCMinutes() };
}

export function planOf(schedule: JamLiveSchedule | null | undefined, now = new Date()): LivePlan {
  if (schedule?.type === 'interval') {
    const hours = Math.round((schedule.intervalMinutes ?? 60) / 60);
    return { type: 'interval', localHour: 9, hours: LIVE_HOURS.includes(hours) ? hours : LIVE_HOURS.find((h) => h >= hours) ?? 12 };
  }
  return { type: 'daily', localHour: schedule ? localTime(schedule.hour ?? 9, schedule.minute ?? 0, now).hour : 9, hours: 4 };
}

export function scheduleOf(plan: LivePlan, now = new Date()): JamLiveSchedule {
  if (plan.type === 'interval') return { type: 'interval', intervalMinutes: plan.hours * 60 };
  return { type: 'daily', ...utcTime(plan.localHour, now), days: null };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "09:00" in the reader's own clock for a daily schedule; null for an interval. */
export function localClock(schedule: JamLiveSchedule, now = new Date()): string | null {
  if (schedule.type !== 'daily') return null;
  const at = localTime(schedule.hour ?? 0, schedule.minute ?? 0, now);
  return `${pad(at.hour)}:${pad(at.minute)}`;
}

/** Turn scheduled posts on (with what to post and when) or off. Resolves to the jam's new public state. */
export function setLive(creds: JamCredentials, body: { on: boolean; instruction?: string; schedule?: JamLiveSchedule }, options: GuestApiOptions = {}): Promise<JamPublicState> {
  const query = new URLSearchParams({ network: creds.slug }).toString();
  return request(`${options.baseUrl ?? getApiBaseUrl()}/v1/jam/live?${query}`, { method: 'PUT', headers: jamHeaders(creds, null, true), body: JSON.stringify(body) }, options);
}
