'use client';

import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { AppNotReadyError, appSession, callApp, inMobileApp, onAppReady, type AppSession } from './app-host';
import { desktopHost } from './desktop-host';
import { workspaceApi } from './api';
import { SELF_HOSTED, SELF_HOSTED_ACCOUNTS } from './deployment';
import {
  clearWorkspaceSession, loadWorkspaceSession, renewWorkspaceSession, sessionNeedsRenewal, type WorkspaceSession,
} from './workspace-session';

/** How often a page on a workspace session checks whether to renew it. */
const SESSION_CHECK_MS = 60 * 60 * 1000;

/** Inside the mobile app: how long the page shows "loading" while the app has not announced itself. */
const APP_WAIT_MS = 60 * 1000;

interface OpenAgentsUser {
  email: string;
  displayName: string;
  photoURL: string | null;
}

interface OpenAgentsAuthContextValue {
  user: OpenAgentsUser | null;
  idToken: string | null;
  loading: boolean;
  isOpenAgentsDomain: boolean;
  /**
   * The page is shown inside the OpenAgents mobile app, which holds the sign-in. The page can't
   * sign that account out, so sign-out and switch-account controls are not offered there.
   */
  insideApp: boolean;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  /**
   * The server answered 401 to `token`: end that sign-in so the person is asked to sign in
   * again, instead of being left on an error with a Retry that resends the same credential.
   * Does nothing when the page has moved on to another credential, and leaves a Firebase
   * sign-in alone (its token refresh is the remedy there).
   */
  endRejectedSession: (token: string) => void;
  /** Sign in on a workspace session just issued by the sign-in callback. */
  adoptWorkspaceSession: (session: WorkspaceSession) => void;
}

// `workspace` is the desktop build: the launcher serves the bundle from
// openagents://workspace/, so that is this app's own host there — the same way
// workspace.openagents.org is on the web. Without it the desktop app would
// decide it was a third-party deployment and show the marketing landing page.
//
// NEXT_PUBLIC_FIRST_PARTY_HOSTNAMES (comma-separated, build-time) adds more —
// a preview or staging deployment on its own domain is still *our* app and
// must get the login gate, not the third-party landing page.
//
// NEXT_PUBLIC_SELF_HOSTED=1 (build-time; the docker-compose files set it) is a
// build for your own server. The hostname no longer decides anything there:
// with accounts set up (lib/deployment.ts) every address shows the sign-in,
// and without them every address opens the workspace token form.
const OPENAGENTS_HOSTNAMES = [
  ...(SELF_HOSTED ? [] : ['workspace.openagents.org', 'workspace-preview.openagents.org', 'localhost', 'workspace']),
  ...(process.env.NEXT_PUBLIC_FIRST_PARTY_HOSTNAMES || '')
    .split(',').map((h) => h.trim()).filter(Boolean),
];

const OpenAgentsAuthContext = createContext<OpenAgentsAuthContextValue | null>(null);

export function useOpenAgentsAuth() {
  const ctx = useContext(OpenAgentsAuthContext);
  if (!ctx) throw new Error('useOpenAgentsAuth must be used within OpenAgentsAuthProvider');
  return ctx;
}

export function OpenAgentsAuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<OpenAgentsUser | null>(null);
  const [idToken, setIdToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isOpenAgentsDomain, setIsOpenAgentsDomain] = useState(false);
  const [insideApp, setInsideApp] = useState(false);
  // Inside the mobile app: asks the app for its session again (set by the effect below).
  const appLoadRef = useRef<(() => Promise<string | null>) | null>(null);
  // The workspace session this page signed in on, if any (the Google-free
  // path). Firebase renews its own tokens; this one is renewed below.
  const [session, setSession] = useState<WorkspaceSession | null>(null);
  const sessionRef = useRef<WorkspaceSession | null>(null);
  sessionRef.current = session;
  const idTokenRef = useRef<string | null>(null);

  useEffect(() => {
    const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
    const isDomain = SELF_HOSTED_ACCOUNTS || OPENAGENTS_HOSTNAMES.includes(hostname);
    setIsOpenAgentsDomain(isDomain);

    // Inside the mobile app (one of its mini-apps): the app holds the sign-in and hands it over.
    if (inMobileApp()) {
      setInsideApp(true);
      let stopped = false;
      let signedIn = false;
      let inFlight: Promise<string | null> | null = null;
      const ask = async (): Promise<string | null> => {
        let s: AppSession | null;
        try {
          s = await appSession();
        } catch (error) {
          // No answer is not "signed out": whoever is signed in stays so, and a 401 refresh
          // just reports that it failed. A page the app has not announced itself to yet keeps
          // loading (up to APP_WAIT_MS); `onAppReady` below asks again when it does.
          if (!stopped && !(error instanceof AppNotReadyError)) setLoading(false);
          return null;
        }
        if (stopped) return null;
        // Only the app's own answer decides: a session signs the page in, `null` signs it out.
        signedIn = !!s;
        setUser(s ? { email: s.email, displayName: s.displayName || s.email, photoURL: null } : null);
        setIdToken(s?.token ?? null);
        setLoading(false);
        return s?.token ?? null;
      };
      const load = (): Promise<string | null> => {
        inFlight ??= ask().finally(() => { inFlight = null; });
        return inFlight;
      };
      appLoadRef.current = load;
      void load();
      // A slow page: the app announces itself only once the page has finished loading, which
      // can be after a call gave up waiting, and even after the page stopped showing "loading".
      const stopListening = onAppReady(() => { if (!signedIn) void load(); });
      const giveUp = setTimeout(() => setLoading(false), APP_WAIT_MS);
      workspaceApi.setBearerRefresher(load);
      return () => {
        stopped = true;
        appLoadRef.current = null;
        stopListening();
        clearTimeout(giveUp);
        workspaceApi.clearBearerRefresher(load);
      };
    }

    if (!isDomain) {
      setLoading(false);
      return;
    }

    // A workspace-issued session (the Google-free path, see lib/workspace-session)
    // is authoritative on its own: restore it immediately, without waiting on
    // — or being overridden by — Firebase, which may be unreachable.
    const stored = loadWorkspaceSession();
    if (stored) {
      setUser({
        email: stored.email,
        displayName: stored.displayName || stored.email,
        photoURL: null,
      });
      setIdToken(stored.token);
      setSession(stored);
      setLoading(false);
      return;
    }

    if (desktopHost()) { setLoading(false); return; }

    // Dynamically import firebase to avoid loading it on non-openagents domains
    let unsubscribe: (() => void) | undefined;

    // Firebase's initial auth-state resolution needs Google; where that is
    // blocked, onAuthStateChanged never fires. Resolve to "signed out" after a
    // short wait so the gate offers the sign-in button instead of spinning
    // forever. The real listener still wins whenever it fires first.
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      setLoading(false);
    };
    const fallbackTimer = setTimeout(settle, 5000);

    // Wake from sleep: the SDK's hourly refresh timer does not run while the
    // machine sleeps, so ask for the token on return — the SDK refreshes it if
    // it expired, and onIdTokenChange below then propagates the new one.
    let onVisible: (() => void) | undefined;

    import('./firebase').then(({ onIdTokenChange, getFreshIdToken, getResolvedEmail }) => {
      workspaceApi.setBearerRefresher(async () => {
        const fresh = await getFreshIdToken(true);
        if (fresh) setIdToken(fresh);
        return fresh;
      });
      onVisible = () => {
        if (document.visibilityState === 'visible') void getFreshIdToken().catch(() => null);
      };
      document.addEventListener('visibilitychange', onVisible);

      // onIdTokenChange (not onAuthChange): it also fires on the SDK's hourly
      // token refresh. The token used to be captured once at sign-in and went
      // stale after an hour, which v1.1 turned into "rejected by guard" on
      // every send.
      unsubscribe = onIdTokenChange(async (firebaseUser) => {
        // The sign-in callback may have just signed this page in on a
        // workspace session (adoptWorkspaceSession). As on a fresh load, that
        // session is authoritative: neither Firebase reporting nobody nor an
        // older Firebase user left in this browser may replace it.
        if (loadWorkspaceSession()) {
          settle();
          return;
        }
        if (firebaseUser) {
          const tokenResult = await firebaseUser.getIdTokenResult();
          const token = tokenResult.token;
          // Email/password users arrive via a custom token whose email lives in
          // a custom claim, not firebaseUser.email — resolve both.
          const email = firebaseUser.email || (await getResolvedEmail());
          const claimName = typeof tokenResult.claims.name === 'string' ? tokenResult.claims.name.trim() : '';
          const displayName = firebaseUser.displayName || claimName || email;
          setUser({
            email,
            displayName,
            photoURL: firebaseUser.photoURL,
          });
          setIdToken(token);
        } else {
          setUser(null);
          setIdToken(null);
        }
        settle();
      });
    });

    return () => {
      clearTimeout(fallbackTimer);
      unsubscribe?.();
      if (onVisible) document.removeEventListener('visibilitychange', onVisible);
      workspaceApi.setBearerRefresher(null);
    };
  }, []);

  // In the desktop app the launcher owns the session and pushes renewals here;
  // the page never decides on its own that the account has ended.
  useEffect(() => desktopHost()?.onSession?.((session) => {
    setUser({ email: session.email, displayName: session.displayName || session.email, photoURL: null });
    setIdToken(session.token);
  }), []);

  // Keep a workspace session alive while it is in use, as the desktop app
  // does: renew it a week before it lapses, and once more if the server
  // rejects it. A session the server will no longer renew ends here, which
  // signs the page out; the workspace page then sends the person to sign in
  // once, instead of retrying a dead credential.
  const hasSession = session !== null;
  useEffect(() => {
    if (!hasSession) return;
    let stopped = false;
    let inFlight: Promise<string | null> | null = null;
    const renew = (): Promise<string | null> => {
      const current = sessionRef.current;
      if (!current) return Promise.resolve(null);
      inFlight ??= renewWorkspaceSession(current)
        .then((next) => {
          if (stopped) return null;
          if (!next) {
            setSession(null);
            setUser(null);
            setIdToken(null);
            return null;
          }
          setSession(next);
          setIdToken(next.token);
          return next.token;
        })
        // Offline or the server is down: keep the session and try again later.
        .catch(() => null)
        .finally(() => { inFlight = null; });
      return inFlight;
    };
    const renewIfDue = () => {
      const current = sessionRef.current;
      if (current && sessionNeedsRenewal(current)) void renew();
    };
    workspaceApi.setBearerRefresher(renew);
    renewIfDue();
    const timer = setInterval(renewIfDue, SESSION_CHECK_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') renewIfDue(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      workspaceApi.clearBearerRefresher(renew);
    };
  }, [hasSession]);

  const signIn = useCallback(async () => {
    // The app signs in on its own screen; a mini-app only reads what it holds.
    if (inMobileApp()) {
      await appLoadRef.current?.();
      return;
    }
    const host = desktopHost();
    if (host) { host.signIn(); return; }
    const { signInWithGoogle, getIdToken, getFreshIdToken, getResolvedEmail } = await import('./firebase');
    const firebaseUser = await signInWithGoogle();
    const token = await getIdToken();
    if (!token) throw new Error('Sign-in did not return an identity token');
    const email = firebaseUser.email || (await getResolvedEmail());
    // A successful account switch supersedes a stored workspace session too.
    // That restore path skips Firebase's listener, so install its refresher here.
    clearWorkspaceSession();
    setSession(null);
    workspaceApi.setBearerRefresher(async () => {
      const fresh = await getFreshIdToken(true);
      if (fresh) setIdToken(fresh);
      return fresh;
    });
    setUser({
      email,
      displayName: firebaseUser.displayName || email,
      photoURL: firebaseUser.photoURL,
    });
    setIdToken(token);
    // identify + sign_in are captured by the onAuthChange listener above,
    // which this popup sign-in also triggers.
  }, []);

  const adoptWorkspaceSession = useCallback((session: WorkspaceSession) => {
    setUser({
      email: session.email,
      displayName: session.displayName || session.email,
      photoURL: null,
    });
    setIdToken(session.token);
    setSession(session);
    setLoading(false);
  }, []);

  idTokenRef.current = idToken;

  const endRejectedSession = useCallback((token: string) => {
    if (!token || idTokenRef.current !== token) return;
    // The app holds the sign-in there: ask it again, it decides.
    if (inMobileApp()) { void appLoadRef.current?.(); return; }
    const host = desktopHost();
    if (host) {
      // The launcher still believes in the session it planted (it is not expired), so it
      // would keep handing it back. Signing out there drops it and shows the sign-in.
      setUser(null);
      setIdToken(null);
      host.signOut();
      return;
    }
    if (sessionRef.current?.token !== token) return;
    clearWorkspaceSession();
    setSession(null);
    setUser(null);
    setIdToken(null);
  }, []);

  const signOut = useCallback(async () => {
    // Inside the mobile app the account is the app's: the page can't sign it out, and clearing
    // it here would be undone by the next request or reload. So the session stays, and the app
    // is asked to close this mini-app, which is the only way out its bridge offers.
    if (inMobileApp()) {
      await callApp('app.close').catch(() => null);
      return;
    }
    // Drop the workspace session first so a Firebase failure (Google
    // unreachable) can't leave the user signed in.
    clearWorkspaceSession();
    setSession(null);
    setUser(null);
    setIdToken(null);
    const host = desktopHost();
    if (host) { host.signOut(); return; }
    const { signOutUser } = await import('./firebase');
    await signOutUser();
  }, []);

  return (
    <OpenAgentsAuthContext.Provider value={{ user, idToken, loading, isOpenAgentsDomain, insideApp, signIn, signOut, endRejectedSession, adoptWorkspaceSession }}>
      {children}
    </OpenAgentsAuthContext.Provider>
  );
}
