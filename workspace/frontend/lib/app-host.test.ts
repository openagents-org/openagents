import { afterEach, describe, expect, it, vi } from 'vitest';

type W = Record<string, unknown>;

describe('app host bridge', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('is absent outside the app', async () => {
    vi.stubGlobal('window', {});
    const { inMobileApp, callApp } = await import('./app-host');
    expect(inMobileApp()).toBe(false);
    await expect(callApp('app.info')).rejects.toThrow();
  });

  it('waits for the nonce, sends it, and resolves on the reply', async () => {
    const sent: Record<string, unknown>[] = [];
    const w: W = {
      OpenAgentsApp: {
        postMessage: (raw: string) => {
          const msg = JSON.parse(raw);
          sent.push(msg);
          (w.__oaAppReply as (id: number, r: unknown, e: string | null) => void)(
            msg.id, { token: 't', email: 'a@b.c', displayName: null }, null);
        },
      },
    };
    vi.stubGlobal('window', w);
    const { appSession } = await import('./app-host');
    const session = appSession();
    w.__oaAppNonce = 'n1';
    (w.__oaAppReady as () => void)();
    await expect(session).resolves.toEqual({ token: 't', email: 'a@b.c', displayName: null });
    expect(sent[0]).toMatchObject({ method: 'auth.session', nonce: 'n1' });
  });

  it('rejects with the app\'s error', async () => {
    const w: W = { __oaAppNonce: 'n', OpenAgentsApp: { postMessage: (raw: string) =>
      (w.__oaAppReply as (id: number, r: unknown, e: string | null) => void)(JSON.parse(raw).id, null, 'forbidden') } };
    vi.stubGlobal('window', w);
    const { callApp } = await import('./app-host');
    await expect(callApp('workspace.open')).rejects.toThrow('forbidden');
  });
});
