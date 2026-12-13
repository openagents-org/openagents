'use client';

import { useEffect, useRef } from 'react';
import { bridgeClientOrigins, isBridgeRequest, SIGNED_OUT, type BridgeState } from '@/lib/auth-bridge';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { loadWorkspaceSession } from '@/lib/workspace-session';

/**
 * The web app's side of the sign-in bridge (lib/auth-bridge): shown in a hidden frame by our
 * pages on the Jam host, it tells them who is signed in here. It answers only those addresses,
 * and only the window that framed it; opened on its own it does nothing.
 */
export function AuthBridge() {
  const { user, idToken, loading, signOut } = useOpenAgentsAuth();
  const now = useRef({ user, idToken, loading, signOut });
  now.current = { user, idToken, loading, signOut };

  useEffect(() => {
    if (typeof window === 'undefined' || window.parent === window) return;
    const allowed = bridgeClientOrigins(window.location.hostname);
    if (!allowed.length) return;

    const state = async (fresh: boolean): Promise<BridgeState> => {
      // A workspace session (the sign-in that doesn't go through Google) is read as stored,
      // so one made in another tab since this frame loaded counts too.
      const session = loadWorkspaceSession();
      if (session) {
        return { type: 'oa-auth:state', token: session.token,
          user: { email: session.email, displayName: session.displayName || session.email, photoURL: null } };
      }
      const { user: who, idToken: token } = now.current;
      if (!who || !token) return SIGNED_OUT;
      let current = token;
      if (fresh) {
        try {
          const { getFreshIdToken } = await import('@/lib/firebase');
          current = (await getFreshIdToken(true)) || token;
        } catch { /* Google unreachable: the credential we hold is still the best answer */ }
      }
      return { type: 'oa-auth:state', token: current,
        user: { email: who.email, displayName: who.displayName || who.email, photoURL: who.photoURL ?? null } };
    };
    // postMessage delivers only when the parent really is at `origin`.
    const tell = async (origin: string, fresh = false) => window.parent.postMessage(await state(fresh), origin);

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || !allowed.includes(event.origin) || !isBridgeRequest(event.data)) return;
      if (event.data.type === 'oa-auth:sign-out') {
        void now.current.signOut().catch(() => undefined).then(() => window.parent.postMessage(SIGNED_OUT, event.origin));
        return;
      }
      if (now.current.loading) return;   // the first answer goes out once the sign-in is known
      void tell(event.origin, !!event.data.fresh);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // The first answer, and every change after it (signed in, signed out, credential renewed).
  useEffect(() => {
    if (loading || typeof window === 'undefined' || window.parent === window) return;
    const session = loadWorkspaceSession();
    const state: BridgeState = session
      ? { type: 'oa-auth:state', token: session.token, user: { email: session.email, displayName: session.displayName || session.email, photoURL: null } }
      : user && idToken
        ? { type: 'oa-auth:state', token: idToken, user: { email: user.email, displayName: user.displayName || user.email, photoURL: user.photoURL ?? null } }
        : SIGNED_OUT;
    for (const origin of bridgeClientOrigins(window.location.hostname)) window.parent.postMessage(state, origin);
  }, [loading, user, idToken]);

  return null;
}
