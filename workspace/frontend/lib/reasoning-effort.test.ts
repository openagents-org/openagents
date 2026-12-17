import { describe, expect, it } from 'vitest';
import { effortLevelsFor } from './reasoning-effort';

const codex = [
  { id: 'sol', label: 'Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'luna', label: 'Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
];
const claude = [
  { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], cliDefault: true },
  { id: 'opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] },
  { id: 'haiku-4-5', label: 'Haiku 4.5' },
];

describe('effortLevelsFor', () => {
  it('returns what the CLI reported for the picked model', () => {
    expect(effortLevelsFor(codex, 'sol')).toContain('ultra');
    expect(effortLevelsFor(codex, 'luna')).not.toContain('ultra');
    expect(effortLevelsFor(claude, 'opus-4-6')).not.toContain('xhigh');
  });

  it('offers nothing for a model without an effort setting, or one the CLI did not list', () => {
    expect(effortLevelsFor(claude, 'haiku-4-5')).toEqual([]);
    expect(effortLevelsFor(claude, 'something-typed')).toEqual([]);
  });

  it("uses the CLI's default model when no model is picked", () => {
    expect(effortLevelsFor(claude, '')).toEqual(claude[0].efforts);
  });

  it('offers only the shared levels when the CLI does not name its default', () => {
    expect(effortLevelsFor(codex, '')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('offers nothing without a report (older launcher, API key agent)', () => {
    expect(effortLevelsFor(null, '')).toEqual([]);
    expect(effortLevelsFor([{ id: 'a', label: 'A' }], '')).toEqual([]);
  });
});
