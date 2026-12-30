/**
 * How a workspace list says when a workspace was last used.
 *
 * The general relative format rounds: six and a half days read "7 days ago"
 * next to "last week" for seven, and "last month" could be any of thirty days.
 * A list sorted by this date needs it exact enough to compare by eye: minutes
 * and hours within a day, calendar days within a week, then the date itself.
 */

const DAY_MS = 86_400_000;

function dayStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Whole calendar days between the two moments, in the reader's time zone. */
function calendarDaysAgo(at: number, now: number): number {
  return Math.round((dayStart(now) - dayStart(at)) / DAY_MS);
}

export function lastUsedLabel(
  value: string | number | Date | null | undefined,
  locale: string,
  justNowLabel: string,
  now: number = Date.now(),
): string {
  if (value === null || value === undefined || value === '') return '';
  const at = new Date(value).getTime();
  if (Number.isNaN(at)) return '';
  const elapsed = now - at;
  if (elapsed < 60_000) return justNowLabel;
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (elapsed < 3_600_000) return relative.format(-Math.floor(elapsed / 60_000), 'minute');
  if (elapsed < DAY_MS) return relative.format(-Math.floor(elapsed / 3_600_000), 'hour');
  const days = Math.max(1, calendarDaysAgo(at, now));
  if (days < 7) return relative.format(-days, 'day');
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
  }).format(at);
}

export type UsedGroup = 'today' | 'week' | 'month' | 'older';

/** Which heading a workspace last used at `value` goes under. */
export function usedGroup(value: string | number | Date | null | undefined, now: number = Date.now()): UsedGroup {
  const at = value === null || value === undefined || value === '' ? NaN : new Date(value).getTime();
  if (Number.isNaN(at)) return 'older';
  const days = calendarDaysAgo(at, now);
  if (days <= 0) return 'today';
  if (days < 7) return 'week';
  if (days < 30) return 'month';
  return 'older';
}

/** Newest first; a workspace with no date goes last. Keeps the given order among equals. */
export function byLastUsed<T extends { lastActivityAt: string | null }>(workspaces: T[]): T[] {
  const time = (w: T) => {
    const at = w.lastActivityAt ? new Date(w.lastActivityAt).getTime() : NaN;
    return Number.isNaN(at) ? -Infinity : at;
  };
  return workspaces.map((w, i) => [w, i] as const)
    .sort((a, b) => (time(b[0]) - time(a[0])) || (a[1] - b[1]))
    .map(([w]) => w);
}

/** Workspaces whose name or address contains every word of the query. */
export function matchWorkspaces<T extends { name: string; slug: string }>(workspaces: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return workspaces;
  return workspaces.filter((w) => {
    const text = `${w.name} ${w.slug}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
