// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { aboutArea, describeAbout, findTextRange, parseAbout, withAnnotator } from './jam-annotate';

it('keeps a box in the "about" text and reads it back', () => {
  const about = aboutArea({ x: 0.1234, y: 0.3, w: 0.4, h: 0.2 }, '  Opening   hours · Mon-Fri ');
  expect(about).toBe('Opening hours · Mon-Fri [area 12.3,30,40,20]');
  expect(parseAbout(about)).toEqual({ text: 'Opening hours · Mon-Fri', area: { x: 0.123, y: 0.3, w: 0.4, h: 0.2 } });
  expect(parseAbout(aboutArea({ x: 0, y: 0, w: 1, h: 1 }))).toEqual({ text: '', area: { x: 0, y: 0, w: 1, h: 1 } });
  expect(parseAbout('just a passage')).toEqual({ text: 'just a passage', area: null });
  expect(parseAbout(null)).toEqual({ text: '', area: null });
});

it('says a box in words for an agent that cannot see it', () => {
  expect(describeAbout('Hero title [area 10,20,30,40]')).toBe('Hero title (an area 10% from the left and 20% from the top, 30% wide and 40% tall)');
  expect(describeAbout('[area 10,20,30,40]')).toBe('an area 10% from the left and 20% from the top, 30% wide and 40% tall');
  expect(describeAbout('a passage')).toBe('a passage');
});

it('finds a passage again across elements and uneven spacing', () => {
  document.body.innerHTML = '<article><h1>Load   test</h1><p>Run A stayed <b>under the\n limit</b> all day.</p></article>';
  const range = findTextRange(document.body, 'stayed under the limit');
  expect(range?.toString().replace(/\s+/g, ' ')).toBe('stayed under the limit');
  expect(findTextRange(document.body, 'not in the page')).toBeNull();
});

it('adds the helper to a page preview once, before the end of the body', () => {
  const out = withAnnotator('<html><body><h1>Hi</h1></body></html>');
  expect(out).toMatch(/<h1>Hi<\/h1><script data-oa-annotate="">[\s\S]+<\/script><\/body><\/html>$/);
  expect(withAnnotator('<p>fragment</p>')).toMatch(/^<p>fragment<\/p><script data-oa-annotate="">/);
});
