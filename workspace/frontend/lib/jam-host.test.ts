import { afterEach, expect, it, vi } from 'vitest';
import { appHref, jamPath, ownerPageHref } from './jam-host';
import { jamHostPairs, jamHostRedirects } from '../jam-host-redirects.mjs';

afterEach(() => vi.unstubAllGlobals());

it('gives a jam page its short path on the Jam host and the app path elsewhere', () => {
  expect(jamPath('/jam/AbCdEf1234', true)).toBe('/AbCdEf1234');
  expect(jamPath('/jam/own/abc', true)).toBe('/own/abc');
  expect(jamPath('/jam/own/abc', false)).toBe('/jam/own/abc');
  expect(appHref('/jams', 'https://workspace.openagents.org')).toBe('https://workspace.openagents.org/jams');
  expect(appHref('/jams', null)).toBe('/jams');
});

it('opens an owner page at the jam\'s own address', () => {
  vi.stubGlobal('window', { location: { hostname: 'workspace.openagents.org' } });
  expect(ownerPageHref('abc')).toBe('https://jam.openagents.org/own/abc');
  vi.stubGlobal('window', { location: { hostname: 'jam.openagents.org' } });
  expect(ownerPageHref('abc')).toBe('/own/abc');
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  expect(ownerPageHref('abc')).toBe('/jam/own/abc');
});

it('forwards the web app\'s Jam pages to the Jam host, except when the Jam host itself asks', () => {
  expect(jamHostPairs('jam.example.com=https://app.example.com, bad=http://x, ')).toEqual([
    ['jam.openagents.org', 'workspace.openagents.org'], ['jam.example.com', 'app.example.com'],
  ]);
  const rules = jamHostRedirects([['jam.example.com', 'app.example.com']]);
  expect(rules).toHaveLength(2);
  for (const rule of rules) {
    expect(rule.permanent).toBe(false);
    expect(rule.has).toEqual([{ type: 'host', value: 'app\\.example\\.com' }]);
    expect(rule.missing).toEqual([{ type: 'header', key: 'x-oa-jam-host' }]);
  }
  expect(rules[0]).toMatchObject({ source: '/jam/own/:slug([A-Za-z0-9_-]{1,64})', destination: 'https://jam.example.com/own/:slug' });
  expect(rules[1]).toMatchObject({ destination: 'https://jam.example.com/:token' });
  // The token pattern leaves the app's other Jam routes alone.
  const token = /^[A-Za-z0-9_-]{8,64}$/;
  for (const route of ['setup', 'own', 'og', 'p', 'explore']) expect(token.test(route)).toBe(false);
  expect(token.test('16Z8bjj1A3')).toBe(true);
});
