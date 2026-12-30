'use client';

import {
  BookOpen, Bot, Briefcase, Bug, CalendarDays, Camera, ChartColumn, Code, Cpu, Database, DollarSign, FileText, Flag,
  FlaskConical, GitBranch, Globe, GraduationCap, Handshake, Heart, House, Lightbulb, Mail, Map, Megaphone,
  MessagesSquare, Music, Package, Palette, PenLine, Rocket, Search, Shield, ShoppingCart, Sparkles, Star, Target,
  Terminal, Users, Wrench, Zap, type LucideIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { parseThreadIcon, type ThreadIconColor, type ThreadIconGlyph } from '@/lib/thread-icon';

const GLYPHS: Record<ThreadIconGlyph, LucideIcon> = {
  chat: MessagesSquare, team: Users, handshake: Handshake, rocket: Rocket, idea: Lightbulb, tools: Wrench,
  chart: ChartColumn, target: Target, design: Palette, book: BookOpen, code: Code, bug: Bug, terminal: Terminal,
  branch: GitBranch, bot: Bot, chip: Cpu, database: Database, package: Package, lab: FlaskConical, spark: Sparkles,
  megaphone: Megaphone, mail: Mail, calendar: CalendarDays, search: Search, document: FileText, write: PenLine,
  globe: Globe, map: Map, shield: Shield, bolt: Zap, flag: Flag, star: Star, heart: Heart, work: Briefcase,
  study: GraduationCap, money: DollarSign, cart: ShoppingCart, camera: Camera, music: Music, home: House,
};

/** Full class names, so the build keeps them. One soft gradient per colour, white icon on top. */
export const THREAD_ICON_TILE: Record<ThreadIconColor, string> = {
  slate: 'bg-linear-to-br from-slate-500 to-slate-700',
  red: 'bg-linear-to-br from-red-400 to-red-600',
  orange: 'bg-linear-to-br from-orange-400 to-orange-600',
  amber: 'bg-linear-to-br from-amber-400 to-amber-600',
  green: 'bg-linear-to-br from-emerald-400 to-emerald-600',
  teal: 'bg-linear-to-br from-teal-400 to-cyan-600',
  blue: 'bg-linear-to-br from-sky-400 to-blue-600',
  violet: 'bg-linear-to-br from-violet-400 to-violet-600',
  pink: 'bg-linear-to-br from-pink-400 to-rose-600',
};

/**
 * A thread's icon as a small rounded tile: a drawn icon in white on its
 * colour, or the emoji / letters someone typed on a quiet tile. Renders
 * nothing when the thread has no icon (or one this build cannot draw).
 */
export function ThreadIconTile({ value, size = 28, className, label }: {
  value: string | null | undefined;
  size?: number;
  className?: string;
  label?: string;
}) {
  const icon = parseThreadIcon(value);
  if (!icon) return null;
  const box = { width: size, height: size };
  if (icon.kind === 'text') {
    return (
      <span aria-label={label} style={{ ...box, fontSize: Math.round(size * 0.62) }}
        className={cn('flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted leading-none', className)}>
        {icon.text}
      </span>
    );
  }
  const Glyph = GLYPHS[icon.glyph];
  return (
    <span aria-label={label} style={box}
      className={cn('flex shrink-0 items-center justify-center rounded-lg text-white shadow-xs ring-1 ring-black/5 ring-inset', THREAD_ICON_TILE[icon.color], className)}>
      <Glyph style={{ width: Math.round(size * 0.57), height: Math.round(size * 0.57) }} strokeWidth={2.1} />
    </span>
  );
}
