// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureWorkspaceOpened, resetWorkspaceOpenedForTests } from './analytics';

describe('captureWorkspaceOpened', () => {
  const sent = vi.fn();

  beforeEach(() => {
    sent.mockReset();
    resetWorkspaceOpenedForTests();
    window.posthog = { capture: sent, identify: vi.fn(), group: vi.fn() };
  });
  afterEach(() => { delete window.posthog; });

  it('reports a workspace once per page load, however often its load reruns', () => {
    // The workspace load reruns on every hourly token renewal.
    captureWorkspaceOpened('ws-1', { agent_count: 2 });
    captureWorkspaceOpened('ws-1', { agent_count: 2 });
    captureWorkspaceOpened('ws-1', { agent_count: 3 });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toBe('workspace_opened');
    expect(sent.mock.calls[0][1]).toMatchObject({ workspace_id: 'ws-1', agent_count: 2 });
  });

  it('reports again when a different workspace is opened', () => {
    captureWorkspaceOpened('ws-1');
    captureWorkspaceOpened('ws-2');
    captureWorkspaceOpened('ws-2');
    expect(sent.mock.calls.map((c) => c[1].workspace_id)).toEqual(['ws-1', 'ws-2']);
  });
});
