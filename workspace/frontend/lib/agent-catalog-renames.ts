import type { AgentCatalogEntry } from './types';

/**
 * Agents renamed after a backend may have shipped its catalog. The type id
 * stays; an older backend still serves the old label, vendor and copy, so the
 * catalog is brought up to what the current registry (registry/<type>.json)
 * says before anything shows it.
 *
 * Cursor was renamed Grok Build on 2026-11-30.
 */
const RENAMED: Record<string, { from: string; to: Partial<AgentCatalogEntry> }> = {
  cursor: {
    from: 'Cursor',
    to: {
      label: 'Grok Build',
      vendor: 'SpaceXSI',
      description: 'Grok Build (formerly Cursor) coding agent, run headless through its grok CLI',
      tagline: 'Grok Build, formerly Cursor — now headless on your node.',
    },
  },
};

/** A catalog entry as the current registry describes it, whatever backend served it. */
export function currentCatalogEntry<T extends Pick<AgentCatalogEntry, 'name' | 'label'>>(entry: T): T {
  const renamed = RENAMED[entry.name];
  return renamed && entry.label === renamed.from ? { ...entry, ...renamed.to } : entry;
}
