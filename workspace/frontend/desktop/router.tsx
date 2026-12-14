'use client';

import React, {
  Activity,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { PortalContainerContext } from '@/components/ui/portal-container';
import { loadWorkspaceSession } from '@/lib/workspace-session';
import { restorableRoute } from './navigation-state';
import { handOffRoute, onHostNavigate } from './tabs';
import { isBrowserRoute, openInBrowser } from './browser-routes';

/**
 * The desktop build's router.
 *
 * The web app is a Next.js app-router application; the desktop build is the
 * same components served from a file the app ships with. That rules out
 * Next.js routing on two counts — there is no server to route, and the pages
 * are loaded over file:, where `history.pushState` to a different path throws.
 * So routing here is hash-based (`index.html#/acme/settings/members`) and the
 * `next/navigation` hooks are re-implemented on top of it.
 *
 * Deliberately hand-written rather than react-router: what is needed is four
 * hooks with Next.js's exact signatures, and matching a fixed table of routes.
 * A router library would have to be adapted to those signatures anyway.
 */

export interface RouteMatch {
  /** The matched pattern, e.g. `/:workspaceId/settings/:section`. */
  pattern: string;
  /** The path as it stands, e.g. `/acme/settings/members`. */
  pathname: string;
  params: Record<string, string>;
  search: URLSearchParams;
}

interface RouterValue extends RouteMatch {
  push: (href: string) => void;
  replace: (href: string) => void;
  back: () => void;
  forward: () => void;
  refresh: () => void;
}

const RouterContext = createContext<RouterValue | null>(null);

/** Every route the desktop build serves, most specific first. */
export type RouteTable = Array<{
  pattern: string;
  render: (params: Record<string, string>) => React.ReactNode;
  /**
   * Identity of the mounted tree; defaults to the pathname. Routes that return
   * the same key share one tree, so moving between them re-renders instead of
   * remounting — the settings sections share their layout this way, rather
   * than reloading the workspace and the caller's role on every click.
   */
  mountKey?: (params: Record<string, string>) => string;
  /**
   * The mount key of the route this one is opened on top of. While this route
   * shows, that one stays mounted behind it, hidden, so going back is instant
   * instead of a cold reload of the whole workspace.
   */
  parentKey?: (params: Record<string, string>) => string;
}>;

/** A route as rendered: its tree, and the router state that tree sees. */
interface Mounted {
  key: string;
  parentKey: string | null;
  node: React.ReactNode;
  value: RouterValue;
}

/** Read the current location out of the hash, defaulting to the root. */
function readLocation(): { pathname: string; search: URLSearchParams } {
  let raw = window.location.hash.replace(/^#/, '') || '/';
  if (raw === '/?desktop_resume=1') {
    try {
      const email = loadWorkspaceSession()?.email;
      raw = (email && restorableRoute(localStorage.getItem(`oa:desktop:route:${email}`))) || '/';
    } catch { raw = '/'; }
  }
  const [pathname, query = ''] = raw.split('?');
  return {
    pathname: pathname.startsWith('/') ? pathname : `/${pathname}`,
    search: new URLSearchParams(query),
  };
}

function routeOf(location: { pathname: string; search: URLSearchParams }): string {
  const query = location.search.toString();
  return `${location.pathname}${query ? '?' + query : ''}`;
}

/**
 * Where this page starts. In the launcher's All Workspaces tab, a resumed
 * route into a workspace opens that workspace's tab and this page stays on
 * the list — otherwise the list's own view would become the workspace's.
 */
function startLocation(): { pathname: string; search: URLSearchParams } {
  const location = readLocation();
  // A browser route here is a stale restore from an older bundle: start on the list.
  if (isBrowserRoute(location.pathname)) return { pathname: '/', search: new URLSearchParams() };
  return handOffRoute(routeOf(location)) ? { pathname: '/', search: new URLSearchParams() } : location;
}

/**
 * Match a path against a pattern with `:name` segments.
 *
 * No wildcards and no optional segments: the table below is a fixed list of
 * the app's own routes, and anything fancier would be a feature nothing asks
 * for.
 */
function matchPattern(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = pathname.split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    const expected = patternParts[i];
    const actual = pathParts[i];
    if (expected.startsWith(':')) {
      params[expected.slice(1)] = decodeURIComponent(actual);
      continue;
    }
    if (expected !== actual) return null;
  }
  return params;
}

export function DesktopRouter({
  routes,
  notFound,
}: {
  routes: RouteTable;
  notFound: React.ReactNode;
}): React.JSX.Element {
  const [location, setLocation] = useState(startLocation);
  // The last route this page accepted, to step back to when a hash change
  // turns out to belong to another launcher tab.
  const accepted = useRef(routeOf(location));

  useEffect(() => {
    const sync = (): void => {
      const next = readLocation();
      if (openInBrowser(routeOf(next)) || handOffRoute(routeOf(next))) {
        window.location.replace(`#${accepted.current}`);
        return;
      }
      setLocation(next);
    };
    window.addEventListener('hashchange', sync);
    // A hash-less first load (file:///…/index.html) is the root route; so is a
    // start on a browser route, which startLocation turned away.
    if (!window.location.hash || window.location.hash === '#/?desktop_resume=1' || isBrowserRoute(window.location.hash)) {
      window.location.replace(`#${accepted.current}`);
    }
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  useEffect(() => {
    accepted.current = routeOf(location);
    try {
      const email = loadWorkspaceSession()?.email;
      const route = restorableRoute(location.pathname + (location.search.size ? '?' + location.search : ''));
      if (email && route) localStorage.setItem(`oa:desktop:route:${email}`, route);
    } catch { /* Optional restore preference. */ }
  }, [location]);

  // Plain internal links in shared web pages follow the same hash router as
  // next/link. This keeps home/error links inside the embedded application.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const anchor = (event.target as Element).closest?.('a[href]');
      if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download')) return;
      const href = anchor.getAttribute('href') || '';
      // Jam pages go to the browser however they are clicked (a new-window
      // click, `target`, next/link's `#/…`): in here there is no page to open.
      if (/^#?\/(?!\/)/.test(href) && openInBrowser(href)) {
        event.preventDefault();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || anchor.target) return;
      if (!href.startsWith('/') || href.startsWith('//')) return;
      event.preventDefault();
      if (!handOffRoute(href)) window.location.hash = href;
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  const navigate = useCallback((href: string, replace: boolean) => {
    // Absolute URLs are not ours to route — the shell opens those externally.
    const target = href.startsWith('#') ? href : `#${href.startsWith('/') ? href : `/${href}`}`;
    // Jam pages live on the web; another workspace, or the list, in its own launcher tab.
    if (openInBrowser(target.slice(1)) || handOffRoute(target.slice(1))) return;
    if (replace) window.location.replace(target);
    else window.location.hash = target.slice(1);
  }, []);

  // A deeper route of this workspace that the launcher was asked for elsewhere.
  useEffect(() => onHostNavigate((route) => navigate(route, false)), [navigate]);

  const matched = useMemo(() => {
    for (const route of routes) {
      const params = matchPattern(route.pattern, location.pathname);
      if (params) return { route, params };
    }
    return null;
  }, [routes, location.pathname]);

  const value = useMemo<RouterValue>(
    () => ({
      pattern: matched?.route.pattern ?? '',
      pathname: location.pathname,
      params: matched?.params ?? {},
      search: location.search,
      push: (href) => navigate(href, false),
      replace: (href) => navigate(href, true),
      back: () => window.history.back(),
      forward: () => window.history.forward(),
      // Next's refresh re-fetches server data; with no server, re-reading the
      // location is the closest honest equivalent.
      refresh: () => setLocation(readLocation()),
    }),
    [matched, location, navigate],
  );

  const mounted = useMemo<Mounted>(() => {
    const params = matched?.params ?? {};
    return {
      key: matched?.route.mountKey?.(params) ?? location.pathname,
      parentKey: matched?.route.parentKey?.(params) ?? null,
      node: matched ? matched.route.render(params) : notFound,
      value,
    };
  }, [matched, location.pathname, notFound, value]);

  // The route kept behind the current one. It is whatever was last shown,
  // unless the current route sits on top of it — then it stays as it was.
  const [kept, setKept] = useState<Mounted | null>(null);
  const keepBehind = kept !== null && kept.key !== mounted.key && kept.key === mounted.parentKey;
  if (!keepBehind && kept !== mounted) setKept(mounted);

  // Each tree reads the router state it was rendered for: a hidden workspace
  // must keep seeing its own route, not the settings page in front of it.
  // Keyed children in one list, so a tree moving between hidden and visible
  // keeps its state rather than being torn down and rebuilt.
  const trees = keepBehind ? [{ ...kept, mode: 'hidden' as const }, { ...mounted, mode: 'visible' as const }] : [{ ...mounted, mode: 'visible' as const }];
  return (
    <>
      {trees.map((tree) => (
        <Activity key={tree.key} mode={tree.mode}>
          <RouterContext.Provider value={tree.value}>
            <RoutePortals>{tree.node}</RoutePortals>
          </RouterContext.Provider>
        </Activity>
      ))}
    </>
  );
}

/**
 * A portal target inside the route's own tree, so <Activity> hides the route's
 * overlays along with the route. See PortalContainerContext for why.
 * `display: contents` keeps it out of layout: overlays position against the
 * viewport exactly as they would from document.body.
 */
function RoutePortals({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  // Hiding a tree detaches its refs. Forgetting the element then would send
  // every overlay back to document.body — the very thing this is here to stop.
  const keep = useCallback((el: HTMLElement | null) => { if (el) setContainer(el); }, []);
  return (
    <PortalContainerContext.Provider value={container ?? undefined}>
      {children}
      <div ref={keep} data-route-portals="" className="contents" />
    </PortalContainerContext.Provider>
  );
}

function useRouterValue(): RouterValue {
  const value = useContext(RouterContext);
  if (!value) throw new Error('Router hooks must be used inside DesktopRouter');
  return value;
}

// ── The next/navigation surface the pages import ───────────────────────────
// Same names, same shapes. `useRouter().push('/acme')` works unchanged.

export function useRouter(): Pick<
  RouterValue,
  'push' | 'replace' | 'back' | 'forward' | 'refresh'
> & { prefetch: (href: string) => void } {
  const { push, replace, back, forward, refresh } = useRouterValue();
  return useMemo(
    // Nothing to prefetch when every route is already in the bundle.
    () => ({ push, replace, back, forward, refresh, prefetch: () => {} }),
    [push, replace, back, forward, refresh],
  );
}

export function usePathname(): string {
  return useRouterValue().pathname;
}

export function useSearchParams(): URLSearchParams {
  return useRouterValue().search;
}

export function useParams<T = Record<string, string>>(): T {
  return useRouterValue().params as T;
}
