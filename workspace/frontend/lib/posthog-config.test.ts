import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { workspaceAnalyticsScript } from './posthog-config';

describe('Workspace analytics collection boundary', () => {
  it.each([undefined, 'preview', 'development'])('does not initialize in %s deployments', (deployment) => {
    expect(workspaceAnalyticsScript('public-test-key', 'https://ingest.example', deployment)).toBeNull();
  });

  it('requires an explicitly configured project key', () => {
    expect(workspaceAnalyticsScript(undefined, 'https://ingest.example', 'production')).toBeNull();
  });

  it.each([
    ['localhost', false],
    ['workspace-preview.openagents.org', false],
    ['preview.vercel.app', false],
    ['workspace.openagents.org', true],
  ])('does not even load the SDK on %s (automated=%s)', (hostname, webdriver) => {
    const document = { createElement: vi.fn() };
    runInNewContext(workspaceAnalyticsScript('key', 'https://ingest.example', 'production')!, {
      window: { location: { hostname } }, navigator: { webdriver }, document,
    });
    expect(document.createElement).not.toHaveBeenCalled();
  });

  it('keeps production pageviews while disabling noisy automatic collection', () => {
    const init = vi.fn();
    // An already loaded SDK lets us execute the real bootstrap/init script.
    const posthog = { __SV: 1, init };
    runInNewContext(workspaceAnalyticsScript('key', 'https://ingest.example', 'production')!, {
      window: { location: { hostname: 'workspace.openagents.org' }, posthog },
      navigator: { webdriver: false }, document: {}, posthog,
    });
    expect(init).toHaveBeenCalledWith('key', expect.objectContaining({
      api_host: 'https://ingest.example', capture_pageview: 'history_change',
      autocapture: false, capture_pageleave: false, capture_performance: false,
    }));
    expect(init.mock.calls[0][1].disable_session_recording).toBeUndefined();
  });

  it('sends nothing from Jam pages and strips credentials from other URLs', () => {
    const init = vi.fn();
    const posthog = { __SV: 1, init };
    const location = { hostname: 'workspace.openagents.org', pathname: '/jam/own/abc', origin: 'https://workspace.openagents.org' };
    runInNewContext(workspaceAnalyticsScript('key', 'https://ingest.example', 'production')!, {
      window: { location, posthog }, navigator: { webdriver: false }, document: {}, posthog, URL,
    });
    const beforeSend = init.mock.calls[0][1].before_send as (e: unknown) => unknown;
    const ownerView = { event: '$pageview', properties: { $current_url: 'https://workspace.openagents.org/jam/own/abc?token=SECRET' } };
    expect(beforeSend(ownerView)).toBeNull();
    location.pathname = '/jam/setup';
    expect(beforeSend({ event: '$snapshot', properties: {} })).toBeNull();
    location.pathname = '/acme';
    const elsewhere = beforeSend({ event: '$pageview', properties: {
      $current_url: 'https://workspace.openagents.org/acme?token=SECRET&tab=1#frag',
      $referrer: 'https://workspace.openagents.org/jam/setup#SETUPSECRET',
    } }) as { properties: Record<string, string> };
    expect(elsewhere.properties.$current_url).toBe('https://workspace.openagents.org/acme?tab=1');
    expect(elsewhere.properties.$referrer).toBe('https://workspace.openagents.org/jam/setup');
    expect(JSON.stringify(elsewhere)).not.toContain('SECRET');
  });

  function loadFilter(pathname = '/acme') {
    const init = vi.fn();
    const posthog = { __SV: 1, init };
    const location = { hostname: 'workspace.openagents.org', pathname, origin: 'https://workspace.openagents.org' };
    runInNewContext(workspaceAnalyticsScript('key', 'https://ingest.example', 'production')!, {
      window: { location, posthog }, navigator: { webdriver: false }, document: {}, posthog, URL,
    });
    return init.mock.calls[0][1].before_send as (e: unknown) => Record<string, Record<string, unknown>> | null;
  }

  it('strips credentials from every URL-like property, including person properties', () => {
    const beforeSend = loadFilter();
    const origin = 'https://workspace.openagents.org';
    const event = beforeSend({
      event: '$pageview',
      properties: {
        $current_url: `${origin}/auth/callback?ct=XYZSECRET&next=%2Facme`,
        $pathname: '/auth/callback',
        $session_entry_url: `${origin}/acme?token=SECRET1&tab=files`,
        $session_entry_referrer: `${origin}/share/file/SECRET2`,
        $session_entry_pathname: '/invite/SECRET3',
        $prev_pageview_url: `${origin}/jam/own/my-slug?token=SECRET4`,
        $prev_pageview_pathname: '/jam/SECRET5',
        $referrer: `${origin}/share/artifact/SECRET6#x`,
        $initial_referrer: `${origin}/share/SECRET7?code=SECRET8&state=SECRET9`,
        $set: { $current_url: `${origin}/invite/SECRET10` },
        $set_once: { $initial_current_url: `${origin}/acme?token=SECRET11` },
        title: 'Shared /share/file/abc notes',
        $direct: '$direct',
        $browser: 'Chrome',
        $screen_height: 900,
      },
      $set_once: { $initial_current_url: `${origin}/jam/own/slug?token=SECRET12`, $initial_pathname: '/share/file/SECRET13' },
      $set: { $referrer: `${origin}/acme#SECRET14` },
    })!;
    const props = event.properties;
    expect(props.$current_url).toBe(`${origin}/auth/callback?next=%2Facme`);
    expect(props.$pathname).toBe('/auth/callback');
    expect(props.$session_entry_url).toBe(`${origin}/acme?tab=files`);
    expect(props.$session_entry_referrer).toBe(`${origin}/share/file/:token`);
    expect(props.$session_entry_pathname).toBe('/invite/:token');
    expect(props.$prev_pageview_url).toBe(`${origin}/jam/own/:token`);
    expect(props.$prev_pageview_pathname).toBe('/jam/:token');
    expect(props.$referrer).toBe(`${origin}/share/artifact/:token`);
    expect(props.$initial_referrer).toBe(`${origin}/share/:token`);
    expect((props.$set as Record<string, string>).$current_url).toBe(`${origin}/invite/:token`);
    expect((props.$set_once as Record<string, string>).$initial_current_url).toBe(`${origin}/acme`);
    expect(event.$set_once.$initial_current_url).toBe(`${origin}/jam/own/:token`);
    expect(event.$set_once.$initial_pathname).toBe('/share/file/:token');
    expect(event.$set.$referrer).toBe(`${origin}/acme`);
    expect(props.title).toBe('Shared /share/file/abc notes');
    expect(props.$direct).toBe('$direct');
    expect(props.$browser).toBe('Chrome');
    expect(props.$screen_height).toBe(900);
    expect(JSON.stringify(event)).not.toContain('SECRET');
  });

  it('leaves non-URL strings under URL-like keys untouched and keeps $pathname a path', () => {
    const beforeSend = loadFilter();
    const event = beforeSend({ event: '$pageview', properties: {
      $referrer: '$direct', $referring_domain: '$direct', link_href_label: 'Open docs',
      $pathname: '/share/file/abc?token=SECRET#frag',
    } })!;
    expect(event.properties.$referrer).toBe('$direct');
    expect(event.properties.link_href_label).toBe('Open docs');
    expect(event.properties.$pathname).toBe('/share/file/:token');
  });

  it('drops replay snapshots whose page meta points at a Jam page', () => {
    const beforeSend = loadFilter();
    expect(beforeSend({ event: '$snapshot', properties: { $snapshot_data: [
      { type: 4, data: { href: 'https://workspace.openagents.org/jam/own/slug?token=SECRET' } },
    ] } })).toBeNull();
    expect(beforeSend({ event: '$snapshot', properties: { $snapshot_data: [
      { type: 4, data: { href: 'https://workspace.openagents.org/acme' } }, { type: 3, data: {} },
    ] } })).not.toBeNull();
  });

  it('pauses replay on entering a Jam page and resumes it on leaving only if it was recording', () => {
    const listeners: Record<string, () => void> = {};
    const location = { hostname: 'workspace.openagents.org', pathname: '/acme', origin: 'https://workspace.openagents.org' };
    const nativePush = vi.fn((_s: unknown, _t: string, url: string) => { location.pathname = url; });
    const history = {
      pushState: nativePush as (s: unknown, t: string, url: string) => void,
      replaceState: vi.fn(),
    };
    let recording = true;
    const posthog = {
      __SV: 1, init: vi.fn(),
      sessionRecordingStarted: () => recording,
      stopSessionRecording: vi.fn(() => { recording = false; }),
      startSessionRecording: vi.fn(() => { recording = true; }),
    };
    const window = {
      location, history, posthog,
      addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; },
    };
    runInNewContext(workspaceAnalyticsScript('key', 'https://ingest.example', 'production')!, {
      window, navigator: { webdriver: false }, document: {}, posthog, URL,
    });
    posthog.init.mock.calls[0][1].loaded(posthog);
    expect(posthog.stopSessionRecording).not.toHaveBeenCalled();
    window.history.pushState(null, '', '/jam/own/slug');
    expect(posthog.stopSessionRecording).toHaveBeenCalledTimes(1);
    expect(nativePush).toHaveBeenCalledTimes(1);
    window.history.pushState(null, '', '/acme');
    expect(posthog.startSessionRecording).toHaveBeenCalledTimes(1);

    // Not recording before the Jam visit: leaving it must not start a recording.
    posthog.stopSessionRecording.mockClear();
    recording = false;
    window.history.pushState(null, '', '/jam/setup');
    location.pathname = '/acme';
    listeners.popstate();
    expect(posthog.stopSessionRecording).not.toHaveBeenCalled();
    expect(posthog.startSessionRecording).toHaveBeenCalledTimes(1);
  });
});
