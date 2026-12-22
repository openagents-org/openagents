import { afterEach, describe, expect, it, vi } from 'vitest';

type W = Record<string, unknown>;

describe('app host bridge', () => {
  afterEach(() => {
    vi.useRealTimers();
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

  it('gives up on the nonce after 5 s, but still hears the app when it announces itself later', async () => {
    vi.useFakeTimers();
    const sent: Record<string, unknown>[] = [];
    const w: W = {
      OpenAgentsApp: {
        postMessage: (raw: string) => {
          const msg = JSON.parse(raw);
          sent.push(msg);
          (w.__oaAppReply as (id: number, r: unknown, e: string | null) => void)(msg.id, { token: 't' }, null);
        },
      },
    };
    vi.stubGlobal('window', w);
    const { appSession, onAppReady, AppNotReadyError } = await import('./app-host');
    const heard = vi.fn();
    onAppReady(heard);
    const first = appSession();
    const failed = expect(first).rejects.toBeInstanceOf(AppNotReadyError);
    await vi.advanceTimersByTimeAsync(5000);
    await failed;
    expect(sent).toHaveLength(0);

    // The page finished loading late: the hook is still there, and listeners are told.
    await vi.advanceTimersByTimeAsync(30_000);
    w.__oaAppNonce = 'late';
    (w.__oaAppReady as () => void)();
    expect(heard).toHaveBeenCalledOnce();
    await expect(appSession()).resolves.toEqual({ token: 't' });
    expect(sent[0]).toMatchObject({ method: 'auth.session', nonce: 'late' });
  });

  it('does not tell listeners about a ready call that carries no nonce', async () => {
    const w: W = { OpenAgentsApp: { postMessage: () => {} } };
    vi.stubGlobal('window', w);
    const { onAppReady } = await import('./app-host');
    const heard = vi.fn();
    const stop = onAppReady(heard);
    (w.__oaAppReady as () => void)();
    expect(heard).not.toHaveBeenCalled();
    w.__oaAppNonce = 'n';
    stop();
    (w.__oaAppReady as () => void)();
    expect(heard).not.toHaveBeenCalled();
  });

  it('rejects when the app never replies, and ignores a reply that comes after that', async () => {
    vi.useFakeTimers();
    const sent: { id: number; method: string }[] = [];
    const w: W = { __oaAppNonce: 'n', OpenAgentsApp: { postMessage: (raw: string) => { sent.push(JSON.parse(raw)); } } };
    vi.stubGlobal('window', w);
    const { callApp } = await import('./app-host');
    const reply = (id: number, result: unknown) =>
      (w.__oaAppReply as (id: number, r: unknown, e: string | null) => void)(id, result, null);

    const settled = vi.fn();
    const lost = callApp('auth.session');
    lost.then(settled, settled);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(lost).rejects.toThrow('did not reply');
    expect(settled).toHaveBeenCalledOnce();

    // The late reply finds nothing waiting: no throw, nothing settles twice.
    expect(() => reply(sent[0].id, { token: 'late' })).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledOnce();

    // The bridge still works, and an answered call is not timed out afterwards.
    const next = callApp<string>('app.info');
    await vi.advanceTimersByTimeAsync(0);
    reply(sent[1].id, 'ok');
    await expect(next).resolves.toBe('ok');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
