/**
 * The name a new agent of `type` starts from. Usually the type itself; a type
 * whose CLI name is not the product people know gets the product name instead
 * (`codebuddy` runs Tencent's WorkBuddy engine, and users look for WorkBuddy;
 * `cursor` is Grok Build since Cursor's rename).
 */
const DEFAULT_NAME_BASE: Record<string, string> = {
  codebuddy: 'workbuddy',
  cursor: 'grok-build',
};

export function defaultAgentNameBase(type: string): string {
  return DEFAULT_NAME_BASE[type] ?? type;
}

/** Match the server's NFKC + casefold for aliases that can match an ASCII agent ID. */
export function agentNameKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/ß/g, 'ss');
}

/** `base`, or the first of `base-2`, `base-3`, … that no agent is using yet. */
export function uniqueAgentName(base: string, taken: ReadonlySet<string>): string {
  const key = agentNameKey(base);
  if (!taken.has(key)) return base;
  let n = 2;
  while (taken.has(`${key}-${n}`)) n += 1;
  return `${base}-${n}`;
}
