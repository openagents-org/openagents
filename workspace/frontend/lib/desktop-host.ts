import type { WorkspaceSession } from './workspace-session';

/** Optional desktop capabilities. The web application has no host bridge. */
export interface DesktopComputer {
  hostname: string;
  deviceType: string;
  /** This computer's registration in the requested workspace only. */
  nodeId: string | null;
  warning: boolean;
}

export interface DesktopHost {
  openComputer(): void;
  signIn(): void;
  signOut(): void;
  connectComputer(workspaceId: string): Promise<DesktopComputer>;
  getComputerStatus(workspaceId: string): Promise<DesktopComputer>;
  /**
   * A command was just queued for this computer: have it check in now rather
   * than on its next 10s heartbeat. Optional: older launchers lack it.
   */
  nudgeComputer?(): void;
  /** Surface a newly observed agent reply through the launcher's OS notifications. */
  notifyAgentReply?(input: {
    workspaceId: string;
    sessionId: string;
    eventId: string;
    sender: string;
    content: string;
  }): void;
  /**
   * The desktop app owns the session and tells the page when it is renewed.
   * Optional: an older preload can briefly coexist with a newer bundle in dev.
   */
  onSession?(callback: (session: WorkspaceSession) => void): () => void;
  /**
   * Name the launcher tab this page is in, and let it answer to both the
   * workspace's slug and its id. Optional: only a launcher with tabs has it.
   */
  reportWorkspace?(info: { id: string; slug: string; name: string }): void;
  /**
   * The launcher's own Sign out button, above All Workspaces, asks this page
   * to confirm it, so both sign-outs share one dialog. Optional, as onSession.
   */
  onSignOutRequest?(callback: () => void): () => void;
  /**
   * PNG of an area of this page in CSS pixels, frames included. Optional:
   * bridge version 2 and later; used to screenshot previews for annotations.
   */
  capture?(rect: { x: number; y: number; width: number; height: number }): Promise<Uint8Array | null>;
}

export function desktopHost(): DesktopHost | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __oaHost__?: DesktopHost }).__oaHost__ ?? null;
}

// What to call the launcher tab a route is about to open in. The All
// Workspaces list knows each workspace's name; without this the new tab would
// show the slug until the workspace has loaded and reported its name.
const pendingTabTitles = new Map<string, string>();

/** Call the tab that `route` opens `title` until its page names it. */
export function hintTabTitle(route: string, title: string): void {
  if (title.trim()) pendingTabTitles.set(route, title.trim());
}

/** The title hinted for `route`, once: reading it clears it. */
export function takeTabTitle(route: string): string | undefined {
  const title = pendingTabTitles.get(route);
  pendingTabTitles.delete(route);
  return title;
}

/** Resolve a notification deep link only after that workspace's threads load. */
export function requestedDesktopThread(hash: string, sessionIds: string[]): string | null {
  const queryAt = hash.indexOf('?');
  if (queryAt < 0) return null;
  const requested = new URLSearchParams(hash.slice(queryAt + 1)).get('thread');
  return requested && sessionIds.includes(requested) ? requested : null;
}
