import { describe, expect, it } from 'vitest';
import { guestPreviewUrl } from './owner-panel';

describe('guestPreviewUrl', () => {
  const app = 'https://workspace.example';

  it('opens the guest page of this app for a short Jam-host link', () => {
    // The link people get is https://<jam host>/<token>; its path alone is a workspace address here.
    expect(guestPreviewUrl('https://jam.example/0q1d891L61', app)).toBe('https://workspace.example/jam/0q1d891L61?preview=1');
  });

  it('keeps working for the web app\'s own link and for a bare path', () => {
    expect(guestPreviewUrl('https://workspace.example/jam/0q1d891L61', app)).toBe('https://workspace.example/jam/0q1d891L61?preview=1');
    expect(guestPreviewUrl('/jam/0q1d891L61', app)).toBe('https://workspace.example/jam/0q1d891L61?preview=1');
    expect(guestPreviewUrl('https://jam.example/0q1d891L61/?x=1#y', app)).toBe('https://workspace.example/jam/0q1d891L61?preview=1');
  });
});
