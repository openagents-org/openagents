// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { coverCandidates, coverCrop, looksEmpty, pageSvg } from './jam-cover-draft';
import type { ShareFile } from './share-resources';

const file = (id: string, name: string, contentType: string, createdAt = '2026-12-01T00:00:00Z', size = 1000): ShareFile =>
  ({ id, name, path: name, contentType, size, createdAt, uploadedBy: 'openagents:a' });

describe('a cover made from an artifact', () => {
  const resources = {
    files: [
      file('n', 'notes.md', 'text/markdown'),
      file('p', 'index.html', 'text/html'),
      file('v', 'clip.mp4', 'video/mp4'),
      file('i1', 'old.png', 'image/png', '2026-12-01T00:00:00Z'),
      file('i2', 'new.png', 'image/png', '2026-12-05T00:00:00Z'),
      file('big', 'huge.png', 'image/png', '2026-12-06T00:00:00Z', 50 * 1024 * 1024),
      file('s', 'logo.svg', 'image/svg+xml'),
    ],
    browsers: [{ id: 'b', title: 'Docs', url: 'https://example.com' }],
    routines: [],
  };

  it('picks a page first, then pictures, video and browser; newest first; nothing for text or oversized files', () => {
    expect(coverCandidates(resources).map((c) => `${c.kind}:${c.id}`)).toEqual(['page:p', 'image:i2', 'image:i1', 'video:v', 'browser:b']);
  });

  it('leads with the artifact the owner put up', () => {
    expect(coverCandidates(resources, { kind: 'file', id: 'v' })[0]).toEqual({ kind: 'video', id: 'v', name: 'clip.mp4' });
    expect(coverCandidates(resources, { kind: 'browser', id: 'b' })[0].id).toBe('b');
    // One that has nothing to show changes nothing.
    expect(coverCandidates(resources, { kind: 'file', id: 'n' })[0].id).toBe('p');
    expect(coverCandidates({ files: [file('n', 'notes.md', 'text/markdown')], browsers: [], routines: [] })).toEqual([]);
  });

  it('turns a page into a picture without scripts, frames or outside files', () => {
    const svg = pageSvg('<!doctype html><html lang="en"><head><title>x</title><style>body{background:#123}</style><link rel="stylesheet" href="https://x/y.css"><script>alert(1)</script></head><body><h1>Budget &amp; plan</h1><br><iframe src="https://x"></iframe><script>steal()</script></body></html>');
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"')).toBe(true);
    expect(svg).toContain('body{background:#123}');
    expect(svg).toContain('<h1>Budget &amp; plan</h1>');
    expect(svg).toContain('<br />');
    expect(svg).not.toMatch(/<script|<iframe|<link|alert\(1\)|steal\(\)/);
    expect(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('parsererror')).toBeNull();
    // A style that tries to close the block early stays inside it.
    expect(new DOMParser().parseFromString(pageSvg('<style>a::after{content:"]]>"}</style><p>x</p>'), 'image/svg+xml').querySelector('parsererror')).toBeNull();
  });

  it('cuts the frame around the middle, or from the top for a page', () => {
    expect(coverCrop(2400, 2400)).toEqual({ sx: 0, sy: 570, sw: 2400, sh: 1260 });
    expect(coverCrop(2400, 2400, 'top').sy).toBe(0);
    const wide = coverCrop(4000, 630);
    expect(wide.sw).toBe(1200); expect(wide.sx).toBe(1400);
  });

  it('tells a flat picture from one with something on it', () => {
    const flat = new Uint8ClampedArray(64 * 64 * 4).fill(255);
    expect(looksEmpty(flat, 64, 64)).toBe(true);
    const drawn = new Uint8ClampedArray(64 * 64 * 4).fill(255);
    for (let i = 0; i < 64 * 32 * 4; i += 4) { drawn[i] = 20; drawn[i + 1] = 20; drawn[i + 2] = 20; }
    expect(looksEmpty(drawn, 64, 64)).toBe(false);
  });
});
