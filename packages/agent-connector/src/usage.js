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

const CLAUDE_MODEL_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'];

/** The process's running counts, summed over the models in `modelUsage`. */
function claudeTotals(event) {
  const models = event && event.modelUsage;
  if (!models || typeof models !== 'object') return null;
  const totals = { costUsd: Number(event.total_cost_usd) };
  for (const field of CLAUDE_MODEL_FIELDS) totals[field] = 0;
  let any = false;
  for (const model of Object.values(models)) {
    if (!model || typeof model !== 'object') continue;
    any = true;
    for (const field of CLAUDE_MODEL_FIELDS) totals[field] += count(model[field]);
  }
  return any ? totals : null;
}

function claudeTurnOwn(event, withCost) {
  const raw = event && event.usage;
  if (!raw || typeof raw !== 'object') return null;
  return buildUsage({
    input: raw.input_tokens,
    output: raw.output_tokens,
    cacheRead: raw.cache_read_input_tokens,
    cacheWrite: raw.cache_creation_input_tokens,
    costUsd: withCost ? Number(event.total_cost_usd) : undefined,
  });
}

/**
 * Usage of the turn a Claude Code `result` event ends.
 *
 * The event counts twice, and neither count is right alone (measured
 * 2026-12-18):
 *  - `usage` is this turn's own, but leaves sub-agent work out (a turn that
 *    delegated one sum: 1,129 cache-write tokens in `usage`, 15,968 in
 *    `modelUsage`).
 *  - `modelUsage` and `total_cost_usd` include sub-agents, but run on for the
 *    whole session, and a session resumed in a new process carries on from
 *    where it was (a resumed second turn reported both turns' tokens and
 *    cost).
 *
 * So with the session's totals after the turn before (`previous`), the turn
 * is what they grew by. Without them (first turn seen of this session), the
 * running counts are believed only when they equal the turn's own, which is
 * a new session's first turn; otherwise the turn's own counts are used with
 * no cost, which can miss a sub-agent but never books a session's history to
 * one reply.
 *
 * Returns { usage, totals }: keep `totals` under the session id for the next
 * turn.
 */
function usageFromClaudeResult(event, previous = null) {
  const totals = claudeTotals(event);
  if (!totals) return { totals: null, usage: claudeTurnOwn(event, false) };
  if (!previous) {
    const raw = (event && event.usage) || {};
    const fresh = totals.inputTokens === count(raw.input_tokens)
      && totals.outputTokens === count(raw.output_tokens)
      && totals.cacheReadInputTokens === count(raw.cache_read_input_tokens)
      && totals.cacheCreationInputTokens === count(raw.cache_creation_input_tokens);
    return { totals, usage: claudeTurnOwn(event, fresh) };
  }
  const grew = {};
  for (const field of CLAUDE_MODEL_FIELDS) {
    grew[field] = totals[field] - (previous[field] || 0);
    if (grew[field] < 0) return { totals, usage: claudeTurnOwn(event, false) };
  }
  const before = Number.isFinite(previous.costUsd) ? previous.costUsd : NaN;
  return {
    totals,
    usage: buildUsage({
      input: grew.inputTokens,
      output: grew.outputTokens,
      cacheRead: grew.cacheReadInputTokens,
      cacheWrite: grew.cacheCreationInputTokens,
      costUsd: Number.isFinite(totals.costUsd) && totals.costUsd >= before ? totals.costUsd - before : undefined,
    }),
  };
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
