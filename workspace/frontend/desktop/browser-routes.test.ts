import { expect, it } from 'vitest';
import { isBrowserRoute } from './browser-routes';

it('picks out the Jam pages and nothing else', () => {
  expect(isBrowserRoute('/jams')).toBe(true);
  expect(isBrowserRoute('/jams/reports')).toBe(true);
  expect(isBrowserRoute('#/jam/abc?preview=1')).toBe(true);
  expect(isBrowserRoute('/jam/own/demo?token=t')).toBe(true);
  // A workspace whose slug merely starts with "jam" is still a workspace.
  expect(isBrowserRoute('/jamboree')).toBe(false);
  expect(isBrowserRoute('/acme/threads/jam')).toBe(false);
  expect(isBrowserRoute('/')).toBe(false);
  expect(isBrowserRoute('/?desktop_resume=1')).toBe(false);
});
