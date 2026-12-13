import { BRIDGE_PATH, isBridgeState, type BridgeRequest, type BridgeState } from './auth-bridge';

/** How long the web app gets to answer before the page settles on "signed out". */
const ANSWER_TIMEOUT_MS = 6000;
/** A signed-out page coming back into view loads the bridge again, at most this often. */
const RELOAD_GAP_MS = 5000;
/** A sign-in credential can last only an hour: ask for a renewed one well inside that. */
const RENEW_EVERY_MS = 20 * 60 * 1000;

export interface AuthBridge {
  /** Ask for a renewed credential; resolves with it, or with null when nobody is signed in or no answer came. */
  fresh(): Promise<string | null>;
  /** Sign out on the web app too. */
  signOut(): void;
  stop(): void;
}

/**
 * Ask the web app at `appOrigin` who is signed in, and keep asking: when the page comes back
 * into view (the person may have signed in or out in another tab) and before a credential lapses.
 * `onState` gets every answer; the first one, or "signed out" after a timeout, settles the page.
 */
export function connectAuthBridge(appOrigin: string, onState: (state: BridgeState) => void): AuthBridge {
  const frame = document.createElement('iframe');
  frame.title = 'OpenAgents sign-in';
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
  frame.dataset.authBridge = '';
  const src = appOrigin + BRIDGE_PATH;

  let stopped = false;
  let signedIn = false;
  let settled = false;
  let waiting: ((token: string | null) => void)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deliver = (state: BridgeState) => {
    settled = true;
    signedIn = !!state.user;
    clearTimeout(timer);
    onState(state);
    const resolve = waiting;
    waiting = [];
    for (const done of resolve) done(state.token);
  };
  const expectAnswer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!stopped && (!settled || waiting.length)) deliver({ type: 'oa-auth:state', user: null, token: null }); }, ANSWER_TIMEOUT_MS);
  };
  const send = (request: BridgeRequest) => frame.contentWindow?.postMessage(request, appOrigin);
  let loadedAt = 0;
  const load = () => { loadedAt = Date.now(); expectAnswer(); frame.src = src; };

  const onMessage = (event: MessageEvent) => {
    if (stopped || event.origin !== appOrigin || event.source !== frame.contentWindow || !isBridgeState(event.data)) return;
    deliver(event.data);
  };
  // Back in view: a signed-out page loads the bridge again (a sign-in in another tab is read
  // on a fresh load, whichever way the person signed in); a signed-in one asks as it is.
  const onReturn = () => {
    if (stopped || document.visibilityState !== 'visible') return;
    if (signedIn) send({ type: 'oa-auth:ask' });
    else if (Date.now() - loadedAt > RELOAD_GAP_MS) load();
  };
  const renew = setInterval(() => { if (signedIn) send({ type: 'oa-auth:ask', fresh: true }); }, RENEW_EVERY_MS);

  window.addEventListener('message', onMessage);
  window.addEventListener('focus', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  document.body.appendChild(frame);
  load();

  return {
    fresh() {
      if (stopped || !signedIn) return Promise.resolve(null);
      return new Promise((resolve) => { waiting.push(resolve); expectAnswer(); send({ type: 'oa-auth:ask', fresh: true }); });
    },
    signOut() { signedIn = false; send({ type: 'oa-auth:sign-out' }); },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(renew);
      window.removeEventListener('message', onMessage);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
      frame.remove();
      for (const done of waiting) done(null);
      waiting = [];
    },
  };
}
