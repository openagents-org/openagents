'use client';

import { useEffect, useState } from 'react';
import { Check, SmilePlus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Input } from '@/components/ui/input';
import { ThreadIconTile, THREAD_ICON_TILE } from '@/components/threads/thread-icon';
import { useT } from '@/lib/i18n';
import {
  DEFAULT_THREAD_ICON_COLOR, formatThreadIcon, parseThreadIcon, THREAD_ICON_COLORS, THREAD_ICON_GLYPHS,
  type ThreadIconColor,
} from '@/lib/thread-icon';
import { cn } from '@/lib/utils';

/**
 * The thread's icon beside its title in Thread settings. For the owner it is
 * a button that opens the picker in a popover, so the choice takes one tile of
 * the panel rather than a section of it; for everyone else it is just the icon.
 */
export function ThreadIconButton({ value, editable, busy, onSave }: {
  value: string | null;
  editable: boolean;
  busy: boolean;
  onSave: (icon: string | null) => void | Promise<void>;
}) {
  const t = useT();
  const has = parseThreadIcon(value) !== null;
  if (!editable) return has ? <ThreadIconTile value={value} size={36} label={t('threadSettings.icon')} /> : null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={t('threadSettings.changeIcon')} title={t('threadSettings.changeIcon')} data-testid="thread-icon-button"
          className="shrink-0 rounded-lg outline-none transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
          {has
            ? <ThreadIconTile value={value} size={36} />
            : <span className="flex size-9 items-center justify-center rounded-lg border border-dashed text-muted-foreground hover:text-foreground"><SmilePlus className="size-4.5" /></span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[22rem] max-w-[calc(100vw-2rem)] p-3"
        // Opening must not ring the first colour as if it were chosen.
        onOpenAutoFocus={(event) => event.preventDefault()}>
        <ThreadIconPicker value={value} busy={busy} onSave={onSave} />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The icon choice itself: a colour, then one of the drawn icons, each shown as
 * the tile the thread list will carry. An emoji or a letter or two can still
 * be typed instead. Every pick saves at once.
 */
export function ThreadIconPicker({ value, busy, onSave }: {
  value: string | null;
  busy: boolean;
  onSave: (icon: string | null) => void | Promise<void>;
}) {
  const t = useT();
  const current = parseThreadIcon(value);
  const [color, setColor] = useState<ThreadIconColor>(current?.kind === 'glyph' ? current.color : DEFAULT_THREAD_ICON_COLOR);
  const [typed, setTyped] = useState(current?.kind === 'text' ? current.text : '');
  useEffect(() => {
    const next = parseThreadIcon(value);
    if (next?.kind === 'glyph') setColor(next.color);
    setTyped(next?.kind === 'text' ? next.text : '');
  }, [value]);

  const pickColor = (next: ThreadIconColor) => {
    setColor(next);
    // Recolour the icon already chosen; with none chosen it only sets the palette.
    if (current?.kind === 'glyph' && current.color !== next) void onSave(formatThreadIcon(current.glyph, next));
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium">{t('threadSettings.icon')}</p>
      <div role="radiogroup" aria-label={t('threadSettings.iconColor')} className="flex flex-wrap items-center gap-2">
        {THREAD_ICON_COLORS.map((name) => (
          <button key={name} type="button" role="radio" aria-checked={color === name} aria-label={name} disabled={busy}
            onClick={() => pickColor(name)}
            className={cn(
              'flex size-6 items-center justify-center rounded-full text-white outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50',
              THREAD_ICON_TILE[name],
              color === name && 'ring-2 ring-foreground/70 ring-offset-2 ring-offset-background',
            )}>
            {color === name && <Check className="size-3.5" strokeWidth={3} />}
          </button>
        ))}
      </div>
      <div role="radiogroup" aria-label={t('threadSettings.icon')} className="grid grid-cols-8 gap-1">
        {THREAD_ICON_GLYPHS.map((glyph) => {
          const selected = current?.kind === 'glyph' && current.glyph === glyph;
          return (
            <button key={glyph} type="button" role="radio" aria-checked={selected} aria-label={glyph} title={glyph} disabled={busy}
              data-testid={`thread-icon-${glyph}`}
              onClick={() => void onSave(formatThreadIcon(glyph, color))}
              className={cn(
                'flex aspect-square items-center justify-center rounded-lg outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                selected && 'bg-accent ring-2 ring-foreground/60',
              )}>
              <ThreadIconTile value={formatThreadIcon(glyph, color)} size={28} />
            </button>
          );
        })}
      </div>
      <div className="flex gap-2">
        <Input id="thread-icon" aria-label={t('threadSettings.iconTyped')} placeholder={t('threadSettings.iconTyped')} maxLength={8}
          value={typed} onChange={(e) => setTyped(e.target.value)} className="min-w-0 flex-1" />
        <Button variant="outline" disabled={busy || !typed.trim() || typed.trim().startsWith('oa:')} onClick={() => void onSave(typed.trim())}>{t('common.save')}</Button>
        <Button variant="outline" disabled={busy || !value} onClick={() => void onSave(null)}>{t('threadSettings.resetIcon')}</Button>
      </div>
    </div>
  );
}
