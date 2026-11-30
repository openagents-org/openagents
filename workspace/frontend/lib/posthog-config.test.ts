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
    expect(elsewhere.properties.$referrer).toBe('https://workspace.openagents.org/jam/…');
    expect(JSON.stringify(elsewhere)).not.toContain('SECRET');
  });
});
