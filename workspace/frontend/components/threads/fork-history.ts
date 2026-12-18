/**
 * How much history a fork copies: everything, or only the newest N messages.
 * The choice is remembered per browser, since a person who trims forks once
 * usually wants the same next time.
 */

import type { TranslateFn } from '@/lib/i18n/i18n-context';

export const FORK_HISTORY_ALL = 'all';
/** Message counts offered in the fork dialog; 0 copies settings and agents only. */
export const FORK_HISTORY_LIMITS = [200, 100, 50, 20, 0] as const;

/**
 * What the dialog starts on: the last 100 messages. A long thread's whole
 * history makes a slow fork and a heavy first turn for the agent, and the
 * recent part is what a fork usually continues from. "All messages" is one
 * click away and is remembered once chosen.
 */
export const FORK_HISTORY_DEFAULT = '100';

// v2: the first version saved "all" on every fork made with the old default,
// which would have pinned everyone who had forked once to the old default.
const STORAGE_KEY = 'oa.forkHistory.v2';

export function forkHistoryOptions(t: TranslateFn): { value: string; label: string }[] {
  return [
    { value: FORK_HISTORY_ALL, label: t('threads.forkHistoryAll') },
    ...FORK_HISTORY_LIMITS.map((n) => ({
      value: String(n),
      label: n === 0 ? t('threads.forkHistoryNone') : t('threads.forkHistoryLast', { count: n }),
    })),
  ];
}

function isChoice(value: string | null): value is string {
  return value === FORK_HISTORY_ALL || FORK_HISTORY_LIMITS.some((n) => String(n) === value);
}

export function readForkHistoryChoice(): string {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    return isChoice(saved) ? saved : FORK_HISTORY_DEFAULT;
  } catch {
    return FORK_HISTORY_DEFAULT;
  }
}

export function saveForkHistoryChoice(choice: string): void {
  if (!isChoice(choice)) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // Private mode or a full store: the dialog just starts from the default.
  }
}
