import { describe, expect, it } from 'vitest';
import { COMMAND_CENTER_SEEN_KEY, commandCenterSeen } from './command-center-seen';

const store = (items: Record<string, string>) => {
  const keys = Object.keys(items);
  return { getItem: (k: string) => items[k] ?? null, setItem: () => {}, key: (i: number) => keys[i] ?? null, length: keys.length };
};

describe('commandCenterSeen', () => {
  it('is new for a browser with nothing stored', () => {
    expect(commandCenterSeen(store({}))).toBe(false);
    expect(commandCenterSeen(store({ theme: 'dark', oa_locale: 'en-US' }))).toBe(false);
  });

  it('is seen once the button was used', () => {
    expect(commandCenterSeen(store({ [COMMAND_CENTER_SEEN_KEY]: '1' }))).toBe(true);
  });

  it('is seen for someone who chose a view in any workspace before the shine existed', () => {
    expect(commandCenterSeen(store({ 'oa.monitorMode:ws-1': '1' }))).toBe(true);
    expect(commandCenterSeen(store({ theme: 'dark', 'oa.monitorMode:ws-2': '0' }))).toBe(true);
  });
});
