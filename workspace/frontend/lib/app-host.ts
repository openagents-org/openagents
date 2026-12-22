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

const READY_MS = 5000;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let seq = 0;

function appWindow(): AppWindow | null {
  return typeof window === 'undefined' ? null : (window as unknown as AppWindow);
}

/** Whether this page is shown inside the OpenAgents mobile app. */
export function inMobileApp(): boolean {
  return !!appWindow()?.OpenAgentsApp;
}

function nonce(w: AppWindow): Promise<string> {
  if (w.__oaAppNonce) return Promise.resolve(w.__oaAppNonce);
  return new Promise((resolve, reject) => {
    const previous = w.__oaAppReady;
    const timer = setTimeout(() => reject(new Error('The app did not answer')), READY_MS);
    w.__oaAppReady = () => {
      previous?.();
      clearTimeout(timer);
      if (w.__oaAppNonce) resolve(w.__oaAppNonce);
    };
  });
}

/** Ask the app for something (`auth.session`, `workspace.open`, `app.close`, …). */
export async function callApp<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const w = appWindow();
  if (!w?.OpenAgentsApp) throw new Error('Not inside the OpenAgents app');
  w.__oaAppReply ??= (id, result, error) => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    if (error) call.reject(new Error(error));
    else call.resolve(result);
  };
  const id = ++seq;
  const key = await nonce(w);
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    w.OpenAgentsApp!.postMessage(JSON.stringify({ id, method, params, nonce: key }));
  });
}

/** The app's signed-in account, or null. */
export function appSession(): Promise<AppSession | null> {
  return callApp<AppSession | null>('auth.session');
}
