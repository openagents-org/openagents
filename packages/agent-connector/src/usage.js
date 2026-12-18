'use strict';

/**
 * Token usage of one reply, in one shape for every agent type.
 *
 * The CLIs count differently: Claude reports fresh input and cached input as
 * separate numbers, Codex reports one input number that already contains the
 * cached part. Here `input_tokens` is always the input that was NOT served
 * from or written to a cache, so the four counts add up to `total_tokens`.
 */

const MAX_TOKENS = 2_000_000_000;

function count(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.round(n), MAX_TOKENS);
}

function buildUsage({ input, output, cacheRead, cacheWrite, costUsd } = {}) {
  const usage = {
    input_tokens: count(input),
    output_tokens: count(output),
    cache_read_tokens: count(cacheRead),
    cache_write_tokens: count(cacheWrite),
  };
  usage.total_tokens = usage.input_tokens + usage.output_tokens
    + usage.cache_read_tokens + usage.cache_write_tokens;
  if (!usage.total_tokens) return null;
  const cost = Number(costUsd);
  if (Number.isFinite(cost) && cost > 0) usage.cost_usd = Math.round(cost * 1e6) / 1e6;
  return usage;
}

/**
 * Claude Code `result` event. `usage` covers this turn; `total_cost_usd` runs
 * on for the life of the process, so the turn's cost is what it grew by since
 * `previousCostUsd` (measured with two turns in one process, 2026-12-18).
 */
function usageFromClaudeResult(event, previousCostUsd = 0) {
  const raw = event && event.usage;
  if (!raw || typeof raw !== 'object') return null;
  const total = Number(event.total_cost_usd);
  const previous = Number(previousCostUsd) || 0;
  return buildUsage({
    input: raw.input_tokens,
    output: raw.output_tokens,
    cacheRead: raw.cache_read_input_tokens,
    cacheWrite: raw.cache_creation_input_tokens,
    costUsd: Number.isFinite(total) && total >= previous ? total - previous : undefined,
  });
}

const CODEX_FIELDS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'];

/** The four running counts of a Codex `turn.completed`, or null. */
function codexTotals(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const totals = {};
  for (const field of CODEX_FIELDS) totals[field] = count(raw[field]);
  return totals.input_tokens || totals.output_tokens ? totals : null;
}

/**
 * Codex reports the running total of the whole thread on every turn (a
 * resumed thread's second turn carried both turns' tokens, codex-cli 0.172.0),
 * so one reply's usage is the difference from the totals seen before it.
 * `previous` is null for a thread's first turn. Returns null when the totals
 * went down (the thread was compacted or replaced): no honest number exists.
 */
function usageFromCodexTotals(current, previous) {
  if (!current) return null;
  const delta = {};
  for (const field of CODEX_FIELDS) {
    delta[field] = current[field] - (previous ? previous[field] || 0 : 0);
    if (delta[field] < 0) return null;
  }
  const cached = delta.cached_input_tokens + delta.cache_write_input_tokens;
  return buildUsage({
    input: Math.max(0, delta.input_tokens - cached),
    output: delta.output_tokens,
    cacheRead: delta.cached_input_tokens,
    cacheWrite: delta.cache_write_input_tokens,
  });
}

module.exports = { buildUsage, usageFromClaudeResult, codexTotals, usageFromCodexTotals };
