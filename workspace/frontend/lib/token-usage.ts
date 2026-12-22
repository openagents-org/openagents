/**
 * Token usage an agent reported for its replies.
 *
 * `input` is the input that was not cached; the four counts add up to `total`
 * (the connector and the backend both keep it that way).
 */

export interface TokenCounts {
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The agent's own estimate at API prices; null when it gave none. */
  costUsd: number | null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** Counts from a snake_case record (`metadata.usage` of a reply, or a summary row). */
export function tokenCounts(raw: unknown): TokenCounts | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const counts = {
    input: count(record.input_tokens),
    output: count(record.output_tokens),
    cacheRead: count(record.cache_read_tokens),
    cacheWrite: count(record.cache_write_tokens),
  };
  const total = counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
  if (!total) return null;
  const cost = record.cost_usd;
  return { total, ...counts, costUsd: typeof cost === 'number' && cost > 0 ? cost : null };
}

/** "842", "12.4K", "3.1M": short enough for a message header or a table cell. */
export function formatTokens(value: number, locale: string): string {
  if (!Number.isFinite(value)) return '';
  if (value < 1000) return String(Math.round(value));
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: value < 100_000 ? 1 : value < 1_000_000 ? 0 : 1 }).format(value);
}

/** "$0.004", "$1.27", "$312": more digits only where the amount is small. */
export function formatCost(value: number, locale: string): string {
  const digits = value < 0.1 ? 3 : value < 100 ? 2 : 0;
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
}

export type UsageRange = 7 | 30 | 90;
export type UsageScope = 'workspace' | 'mine';

export interface UsageRow extends TokenCounts {
  replies: number;
  lastAt: string | null;
}
export interface UsageAgentRow extends UsageRow { agent: string; displayName: string | null; agentType: string | null; ownerEmail: string | null }
export interface UsageThreadRow extends UsageRow { channel: string | null; title: string | null; private: boolean; deleted: boolean }
export interface UsagePersonRow extends UsageRow { email: string | null; displayName: string | null }
export interface UsageModelRow extends UsageRow { model: string | null }
export interface UsageMissingAgent { agent: string; displayName: string | null; agentType: string | null; reason: 'unsupported' | 'no_counts' }
export interface UsageDay { date: string; total: number; agents: Record<string, number> }

export interface UsageSummary {
  days: number;
  scope: UsageScope;
  canSeeWorkspace: boolean;
  /** The agent the summary is limited to, when a filter is on. */
  agent: string | null;
  totals: UsageRow;
  previousTotal: number;
  daily: UsageDay[];
  agents: UsageAgentRow[];
  threads: UsageThreadRow[];
  people: UsagePersonRow[];
  models: UsageModelRow[];
  /** Agents in view that were connected in the period but reported no tokens. */
  notReporting: UsageMissingAgent[];
}

type Raw = Record<string, unknown>;

function row(raw: Raw): UsageRow {
  const counts = tokenCounts(raw) || { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null };
  return { ...counts, replies: count(raw.replies), lastAt: typeof raw.last_at === 'string' ? raw.last_at : null };
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const list = (value: unknown): Raw[] => (Array.isArray(value) ? (value as Raw[]) : []);

export function parseUsageSummary(raw: Raw): UsageSummary {
  return {
    days: count(raw.days) || 30,
    scope: raw.scope === 'workspace' ? 'workspace' : 'mine',
    canSeeWorkspace: raw.can_see_workspace === true,
    agent: text(raw.agent),
    totals: row((raw.totals as Raw) || {}),
    previousTotal: count(raw.previous_total_tokens),
    daily: list(raw.daily).map((d) => ({
      date: String(d.date),
      total: count(d.total_tokens),
      agents: Object.fromEntries(Object.entries((d.agents as Record<string, unknown>) || {}).map(([name, value]) => [name, count(value)])),
    })),
    agents: list(raw.agents).map((r) => ({ ...row(r), agent: String(r.agent), displayName: text(r.display_name), agentType: text(r.agent_type), ownerEmail: text(r.owner_email) })),
    threads: list(raw.threads).map((r) => ({ ...row(r), channel: text(r.channel), title: text(r.title), private: r.private === true, deleted: r.deleted === true })),
    people: list(raw.people).map((r) => ({ ...row(r), email: text(r.email), displayName: text(r.display_name) })),
    models: list(raw.models).map((r) => ({ ...row(r), model: text(r.model) })),
    notReporting: list(raw.not_reporting).map((r) => ({ agent: String(r.agent), displayName: text(r.display_name), agentType: text(r.agent_type), reason: r.reason === 'no_counts' ? 'no_counts' : 'unsupported' })),
  };
}

/** The agents drawn as their own series, largest first; the rest fold into "Other". */
export const MAX_SERIES = 5;

export interface DailySeries {
  /** Agent names with their own colour, in a fixed order for the whole range. */
  names: string[];
  hasOther: boolean;
  /** Per day: one value per name, then the folded rest when `hasOther`. */
  days: { date: string; total: number; values: number[] }[];
  max: number;
}

export function dailySeries(summary: Pick<UsageSummary, 'daily' | 'agents'>, order?: string[]): DailySeries {
  // `order` is the unfiltered ranking: an agent keeps its place, and with it
  // its colour, when the page is limited to it.
  const ranked = order && order.length ? order : summary.agents.map((a) => a.agent);
  const names = ranked.slice(0, MAX_SERIES);
  const hasOther = ranked.length > names.length;
  const days = summary.daily.map((day) => {
    const values = names.map((name) => day.agents[name] || 0);
    if (hasOther) values.push(Math.max(0, day.total - values.reduce((a, b) => a + b, 0)));
    return { date: day.date, total: day.total, values };
  });
  return { names, hasOther, days, max: Math.max(0, ...days.map((d) => d.total)) };
}

/** A round axis maximum at or above `max`, and the step between its ticks. */
export function niceScale(max: number, ticks = 4): { top: number; step: number } {
  if (max <= 0) return { top: ticks, step: 1 };
  const rough = max / ticks;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough) || 10 * magnitude;
  return { top: step * Math.ceil(max / step), step };
}

/** Change against the period before, as a fraction; null when there is no base. */
export function changeFrom(previous: number, current: number): number | null {
  return previous > 0 ? (current - previous) / previous : null;
}
