import { describe, it, expect } from 'vitest';
import { issueLinkId, requestedResource, requestedView, resourcePath, withoutRequestedView } from './resource-link';
describe('resource links', () => {
  it.each(['files', 'knowledge', 'issues'] as const)('round trips %s IDs without query arguments', view => {
    const path = resourcePath('workspace', view, 'id:one/two');
    expect(path).not.toContain('?');
    expect(requestedResource(`https://example.test${path}`)).toEqual({ view, id:'id:one/two' });
    expect(requestedResource(`https://desktop.test/#${path}`)).toEqual({ view, id:'id:one/two' });
    expect(requestedResource(resourcePath('workspace',view))).toEqual({view,id:null});
  });
  it('links issues by number, falling back to the id', () => {
    expect(issueLinkId({ id: 'a32aca5e-adeb', number: 42 })).toBe('42');
    expect(issueLinkId({ id: 'a32aca5e-adeb', number: null })).toBe('a32aca5e-adeb');
    expect(requestedResource(resourcePath('w', 'issues', '42'))).toEqual({ view: 'issues', id: '42' });
  });
  it('accepts legacy links and ignores malformed routes', () => {
    expect(requestedResource('/w?issue=one')).toEqual({view:'issues',id:'one'});
    expect(requestedResource('/w/files/%GG')).toBeNull();
    expect(requestedResource('/w/files/a/extra')).toBeNull();
    expect(requestedResource('/w/threads/a')).toBeNull();
  });
});

describe('view links', () => {
  it('reads ?view=connect from the page query or the desktop hash route', () => {
    expect(requestedView('https://example.test/acme?token=t&view=connect')).toBe('connect');
    expect(requestedView('app://workspace/index.html#/acme?view=connect')).toBe('connect');
    expect(requestedView('https://example.test/acme?view=elsewhere')).toBeNull();
    expect(requestedView('https://example.test/acme')).toBeNull();
  });

  it('drops only view= so a reload stays put', () => {
    expect(withoutRequestedView('https://example.test/acme?token=t&view=connect')).toBe('https://example.test/acme?token=t');
    expect(withoutRequestedView('app://workspace/index.html#/acme?view=connect')).toBe('app://workspace/index.html#/acme');
    expect(withoutRequestedView('https://example.test/acme')).toBe('https://example.test/acme');
  });
});

describe('inAppLinkPath', () => {
  const app = 'https://workspace.openagents.org';
  it('routes workspace links written as paths or as full URLs on this app', async () => {
    const { inAppLinkPath } = await import('./resource-link');
    expect(inAppLinkPath('/acme/issues/3', app)).toBe('/acme/issues/3');
    expect(inAppLinkPath('https://workspace.openagents.org/acme/files/f1?x=1#top', app)).toBe('/acme/files/f1?x=1');
  });
  it('leaves other sites, protocol-relative links and odd schemes alone', async () => {
    const { inAppLinkPath, opensInBrowser } = await import('./resource-link');
    expect(inAppLinkPath('https://example.com/acme/issues/3', app)).toBeNull();
    expect(inAppLinkPath('//evil.example/acme', app)).toBeNull();
    expect(inAppLinkPath('file:///etc/passwd', app)).toBeNull();
    expect(inAppLinkPath('https://workspace.openagents.org/share/artifact/tok', app)).toBeNull();
    expect(inAppLinkPath('/jams', app)).toBeNull();
    expect(inAppLinkPath('/acme/threads/t1', app)).toBe('/acme/threads/t1');
    expect(inAppLinkPath(undefined, app)).toBeNull();
    expect(opensInBrowser('https://example.com')).toBe(true);
    expect(opensInBrowser('mailto:a@b.co')).toBe(false);
  });
});
