import { describe, expect, it } from 'vitest';
import { formatThreadIcon, parseThreadIcon, THREAD_ICON_COLORS, THREAD_ICON_GLYPHS } from './thread-icon';

describe('thread icon', () => {
  it('round-trips every drawn icon and colour within the 32 characters the server allows', () => {
    for (const glyph of THREAD_ICON_GLYPHS) {
      for (const color of THREAD_ICON_COLORS) {
        const value = formatThreadIcon(glyph, color);
        expect(value.length).toBeLessThanOrEqual(32);
        expect(parseThreadIcon(value)).toEqual({ kind: 'glyph', glyph, color });
      }
    }
  });

  it('shows an emoji or letters as typed', () => {
    expect(parseThreadIcon('🚀')).toEqual({ kind: 'text', text: '🚀' });
    expect(parseThreadIcon(' QA ')).toEqual({ kind: 'text', text: 'QA' });
  });

  it('has no icon for an empty value', () => {
    expect(parseThreadIcon('')).toBeNull();
    expect(parseThreadIcon(null)).toBeNull();
    expect(parseThreadIcon('   ')).toBeNull();
  });

  it('falls back on an unknown colour and hides an unknown drawn icon', () => {
    expect(parseThreadIcon('oa:rocket:chartreuse')).toEqual({ kind: 'glyph', glyph: 'rocket', color: 'blue' });
    expect(parseThreadIcon('oa:rocket')).toEqual({ kind: 'glyph', glyph: 'rocket', color: 'blue' });
    expect(parseThreadIcon('oa:hovercraft:red')).toBeNull();
  });
});
