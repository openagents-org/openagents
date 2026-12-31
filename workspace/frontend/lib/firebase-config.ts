// Which Firebase project signs people in.

/** The OpenAgents project, used by the hosted workspace. These values are
 *  public: they ship in every web client. */
export const OPENAGENTS_PROJECT = {
  apiKey: 'AIzaSyCXgN-7HfgAQiN0pRKqGi8jMbGGo9e9X34',
  authDomain: 'openagentsweb.firebaseapp.com',
  projectId: 'openagentsweb',
  storageBucket: 'openagentsweb.firebasestorage.app',
  messagingSenderId: '796726902048',
  appId: '1:796726902048:web:5b9079c5b2c3061edc2b45',
  measurementId: 'G-1QYBRXC8RK',
};

export interface FirebaseBuildSettings {
  projectId?: string;
  apiKey?: string;
  authDomain?: string;
  appId?: string;
}

/**
 * A server you run yourself can sign people in through its own Firebase
 * project: set NEXT_PUBLIC_FIREBASE_PROJECT_ID, _API_KEY and _APP_ID (and
 * optionally _AUTH_DOMAIN) at build time; see workspace/README.md, "Accounts".
 * A project id that is unset, or is the OpenAgents one, uses the OpenAgents
 * project whatever the other values say, so a half-filled setup cannot mix
 * one project's key with another's id.
 */
export function firebaseConfigFrom(settings: FirebaseBuildSettings) {
  const projectId = (settings.projectId || '').trim();
  if (!projectId || projectId === OPENAGENTS_PROJECT.projectId) return OPENAGENTS_PROJECT;
  return {
    apiKey: (settings.apiKey || '').trim(),
    authDomain: (settings.authDomain || '').trim() || `${projectId}.firebaseapp.com`,
    projectId,
    appId: (settings.appId || '').trim(),
  };
}
