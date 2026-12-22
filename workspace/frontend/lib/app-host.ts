// The OpenAgents mobile app shows some pages (its mini-apps, such as Jam) in its own WebView and
// signs them in itself. It gives the page a message channel, `OpenAgentsApp`, and, once the page
// is one of its own, writes a nonce into the top frame (`__oaAppNonce`, then `__oaAppReady()`).
// Every call carries that nonce, so a framed page of someone else's, which also sees the channel
// on Android, can't use it. Replies come back through `__oaAppReply(id, result, error)`.

export interface AppSession {
  token: string;
  email: string;
  displayName: string | null;
}

interface AppWindow {
  OpenAgentsApp?: { postMessage(message: string): void };
  __oaAppNonce?: string;
  __oaAppReady?: () => void;
  __oaAppReply?: (id: number, result: unknown, error: string | null) => void;
}

/** How long one call waits for the app's nonce before it gives up (the app may still announce later). */
const READY_MS = 5000;
/** How long a call waits for the app's reply. */
const REPLY_MS = 15000;

/** The app has not announced itself to this page yet. It still may: see `onAppReady`. */
export class AppNotReadyError extends Error {}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<number, PendingCall>();
const readyListeners = new Set<() => void>();
let hooked: AppWindow | null = null;
let seq = 0;

function appWindow(): AppWindow | null {
  return typeof window === 'undefined' ? null : (window as unknown as AppWindow);
}

/** Whether this page is shown inside the OpenAgents mobile app. */
export function inMobileApp(): boolean {
  return !!appWindow()?.OpenAgentsApp;
}

/**
 * Run `listener` whenever the app announces itself (writes its nonce and calls `__oaAppReady`).
 * The hook stays installed for the life of the page, so an announcement that comes after a call
 * gave up waiting is still heard. Returns the function that removes the listener.
 */
export function onAppReady(listener: () => void): () => void {
  const w = appWindow();
  if (w && hooked !== w) {
    hooked = w;
    const previous = w.__oaAppReady;
    w.__oaAppReady = () => {
      previous?.();
      if (!w.__oaAppNonce) return;
      for (const each of [...readyListeners]) each();
    };
  }
  readyListeners.add(listener);
  return () => { readyListeners.delete(listener); };
}

function nonce(w: AppWindow): Promise<string> {
  if (w.__oaAppNonce) return Promise.resolve(w.__oaAppNonce);
  return new Promise((resolve, reject) => {
    const stop = onAppReady(() => {
      clearTimeout(timer);
      stop();
      resolve(w.__oaAppNonce!);
    });
    const timer = setTimeout(() => {
      stop();
      reject(new AppNotReadyError('The app did not answer'));
    }, READY_MS);
  });
}

/**
 * Ask the app for something (`auth.session`, `workspace.open`, `app.close`, …). Rejects when the
 * app answers with an error, has not announced itself within READY_MS (`AppNotReadyError`), or
 * does not reply within `timeoutMs`; a reply that comes after that is dropped.
 */
export async function callApp<T>(
  method: string, params: Record<string, unknown> = {}, timeoutMs: number = REPLY_MS,
): Promise<T> {
  const w = appWindow();
  if (!w?.OpenAgentsApp) throw new Error('Not inside the OpenAgents app');
  w.__oaAppReply ??= (id, result, error) => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(new Error(error));
    else call.resolve(result);
  };
  const id = ++seq;
  const key = await nonce(w);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`The app did not reply to ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    w.OpenAgentsApp!.postMessage(JSON.stringify({ id, method, params, nonce: key }));
  });
}

/** The app's signed-in account, or null. */
export function appSession(): Promise<AppSession | null> {
  return callApp<AppSession | null>('auth.session');
}
