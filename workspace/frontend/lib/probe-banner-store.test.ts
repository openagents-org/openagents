// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { DISMISS_MS, dismissalsKey, dismissProbes, isDismissed, probeDismissKey, resetProbeBannerStoreForTests } from './probe-banner-store';

const stored = (workspace = 'ws-1', user = 'a@example.com') => JSON.parse(localStorage.getItem(dismissalsKey(workspace, user)) || '{}');
const timeout = probeDismissKey('node-1', 'claude', 'timeout');
const network = probeDismissKey('node-1', 'claude', 'network');

describe('closed health check failures', () => {
  beforeEach(() => { localStorage.clear(); resetProbeBannerStoreForTests(); });

  it('stay closed for a day, then warn again', () => {
    dismissProbes('ws-1', 'a@example.com', [timeout], 1000);
    expect(isDismissed(stored(), timeout, 1000)).toBe(true);
    expect(isDismissed(stored(), timeout, 1000 + DISMISS_MS - 1)).toBe(true);
    expect(isDismissed(stored(), timeout, 1000 + DISMISS_MS)).toBe(false);
    // The clock was set back.
    expect(isDismissed(stored(), timeout, 500)).toBe(false);
  });

  it('do not silence another kind of failure, agent or device', () => {
    dismissProbes('ws-1', 'a@example.com', [timeout], 1000);
    for (const key of [network, probeDismissKey('node-1', 'codex', 'timeout'), probeDismissKey('node-2', 'claude', 'timeout')]) {
      expect(isDismissed(stored(), key, 1000)).toBe(false);
    }
  });

  it('from a device that names no kind: stay closed for that failure, and warn again for the next one', () => {
    const first = probeDismissKey('node-1', 'claude', '', '2026-12-22T08:00:00Z');
    dismissProbes('ws-1', 'a@example.com', [first], 1000);
    // The device's re-tests keep finding it: same start, still closed.
    expect(isDismissed(stored(), probeDismissKey('node-1', 'claude', null, '2026-12-22T08:00:00Z'), 2000)).toBe(true);
    // The agent recovered and then failed again, in whatever way.
    expect(isDismissed(stored(), probeDismissKey('node-1', 'claude', '', '2026-12-22T15:30:00Z'), 2000)).toBe(false);
    expect(isDismissed(stored(), probeDismissKey('node-1', 'claude', undefined, '2026-12-22T15:30:00Z'), 2000)).toBe(false);
  });

  it('with a kind named, stay closed through a recovery and a new start', () => {
    dismissProbes('ws-1', 'a@example.com', [probeDismissKey('node-1', 'claude', 'timeout', '2026-12-22T08:00:00Z')], 1000);
    expect(isDismissed(stored(), probeDismissKey('node-1', 'claude', 'timeout', '2026-12-22T15:30:00Z'), 2000)).toBe(true);
    expect(isDismissed(stored(), timeout, 2000)).toBe(true);
  });

  it('are kept per workspace and per account', () => {
    dismissProbes('ws-1', 'a@example.com', [timeout], 1000);
    expect(stored('ws-2')).toEqual({});
    expect(stored('ws-1', 'b@example.com')).toEqual({});
  });

  it('survive a reload, and drop out of storage once expired', () => {
    dismissProbes('ws-1', 'a@example.com', [timeout], 1000);
    resetProbeBannerStoreForTests();
    dismissProbes('ws-1', 'a@example.com', [network], 2000);
    expect(stored()).toEqual({ [timeout]: 1000, [network]: 2000 });
    dismissProbes('ws-1', 'a@example.com', [network], 1500 + DISMISS_MS);
    expect(stored()).toEqual({ [network]: 1500 + DISMISS_MS });
  });

  it('read a damaged stored value as nothing closed', () => {
    localStorage.setItem(dismissalsKey('ws-1', 'a@example.com'), '{oops');
    dismissProbes('ws-1', 'a@example.com', [timeout], 1000);
    expect(stored()).toEqual({ [timeout]: 1000 });
  });
});
