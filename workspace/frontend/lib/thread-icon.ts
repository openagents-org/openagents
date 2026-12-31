/**
 * A thread's icon is one short string on the thread. Two shapes:
 *
 *   "oa:<glyph>:<colour>"   a drawn icon on a coloured tile, picked in Thread settings
 *   anything else           shown as typed: an emoji or a letter or two
 *
 * The drawn form is plain text on purpose: it needs no schema change, and a
 * client that does not know it yet shows nothing worse than that text.
 */

export const THREAD_ICON_GLYPHS = [
  'chat', 'team', 'handshake', 'rocket', 'idea', 'tools', 'chart', 'target', 'design', 'book',
  'code', 'bug', 'terminal', 'branch', 'bot', 'chip', 'database', 'package', 'lab', 'spark',
  'megaphone', 'mail', 'calendar', 'search', 'document', 'write', 'globe', 'map', 'shield', 'bolt',
  'flag', 'star', 'heart', 'work', 'study', 'money', 'cart', 'camera', 'music', 'home',
] as const;
export type ThreadIconGlyph = (typeof THREAD_ICON_GLYPHS)[number];

export const THREAD_ICON_COLORS = ['slate', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'] as const;
export type ThreadIconColor = (typeof THREAD_ICON_COLORS)[number];

export const DEFAULT_THREAD_ICON_COLOR: ThreadIconColor = 'blue';

export type ThreadIcon =
  | { kind: 'glyph'; glyph: ThreadIconGlyph; color: ThreadIconColor }
  | { kind: 'text'; text: string };

const PREFIX = 'oa:';

export function parseThreadIcon(value: string | null | undefined): ThreadIcon | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  if (text.startsWith(PREFIX)) {
    const [glyph, color] = text.slice(PREFIX.length).split(':');
    if ((THREAD_ICON_GLYPHS as readonly string[]).includes(glyph)) {
      return {
        kind: 'glyph',
        glyph: glyph as ThreadIconGlyph,
        // A colour this build does not know (added later) falls back rather than breaks.
        color: (THREAD_ICON_COLORS as readonly string[]).includes(color) ? color as ThreadIconColor : DEFAULT_THREAD_ICON_COLOR,
      };
    }
    // A drawn icon from a newer build: show nothing rather than its code.
    return null;
  }
  return { kind: 'text', text };
}

export function formatThreadIcon(glyph: ThreadIconGlyph, color: ThreadIconColor): string {
  return `${PREFIX}${glyph}:${color}`;
}
