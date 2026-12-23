import { expect, it } from 'vitest';
import { currentCatalogEntry } from './agent-catalog-renames';

it('shows an older backend\'s Cursor entry as Grok Build', () => {
  const old = { name: 'cursor', label: 'Cursor', vendor: 'Cursor', description: 'AI-powered code editor with agent mode CLI', featured: true };
  const now = currentCatalogEntry(old);
  expect(now).toMatchObject({ name: 'cursor', label: 'Grok Build', vendor: 'SpaceXSI', featured: true });
  expect(now.description).toMatch(/formerly Cursor/);
});

it('leaves an entry the backend already renamed, and every other agent, as served', () => {
  const current = { name: 'cursor', label: 'Grok Build', vendor: 'Someone', description: 'x' };
  expect(currentCatalogEntry(current)).toBe(current);
  const codex = { name: 'codex', label: 'OpenAI Codex CLI', description: 'y' };
  expect(currentCatalogEntry(codex)).toBe(codex);
});
