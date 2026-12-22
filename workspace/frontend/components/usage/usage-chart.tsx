'use client';

import { useState } from 'react';
import { useFormatters, useT } from '@/lib/i18n';
import { formatTokens, niceScale, type DailySeries } from '@/lib/token-usage';
import { cn } from '@/lib/utils';

/** Series colours by position: the largest agents get slots 1 to 5, the rest are "Other". */
export function seriesColor(index: number, names: number): string {
  return index >= 0 && index < names ? `var(--usage-series-${index + 1})` : 'var(--usage-series-other)';
}

const PLOT_HEIGHT = 224;

/**
 * Tokens per day, one column per day, stacked by agent. One hue per agent in
 * a fixed order for the whole range; hover or focus a day for its numbers.
 */
export function UsageChart({ series, labels }: { series: DailySeries; labels: string[] }) {
  const t = useT();
  const { locale, formatDate, formatNumber } = useFormatters();
  const [active, setActive] = useState<number | null>(null);
  const { top, step } = niceScale(series.max);
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const count = series.days.length;
  // A date under every column would collide: label about seven of them.
  const every = Math.max(1, Math.ceil(count / 7));
  const day = (date: string, long = false) => formatDate(`${date}T00:00:00Z`, long
    ? { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }
    : { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const shown = active !== null ? series.days[active] : null;
  // Only the series with something in this range are in the legend.
  const present = labels.map((_, s) => series.days.some((d) => d.values[s] > 0));
  const rightHalf = active !== null && active / count > 0.5;

  return (
    <div className="flex flex-col gap-4">
      <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
        {labels.map((label, i) => present[i] && (
          <li key={label} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-[3px]" style={{ background: seriesColor(i, series.names.length) }} />
            <span className="max-w-40 truncate">{label}</span>
          </li>
        ))}
      </ul>

      <div className="flex gap-3">
        <div className="relative w-9 shrink-0 text-right text-[11px] text-muted-foreground tabular-nums" style={{ height: PLOT_HEIGHT }} aria-hidden>
          {ticks.map((tick) => (
            <span key={tick} className="absolute right-0 -translate-y-1/2" style={{ top: `${100 - (tick / top) * 100}%` }}>
              {formatTokens(tick, locale)}
            </span>
          ))}
        </div>

        <div className="relative min-w-0 flex-1" onMouseLeave={() => setActive(null)}>
          <div className="relative" style={{ height: PLOT_HEIGHT }}>
            {ticks.map((tick) => (
              <div key={tick} className={cn('absolute inset-x-0 border-t', tick === 0 ? 'border-border' : 'border-border/60')} style={{ top: `${100 - (tick / top) * 100}%` }} aria-hidden />
            ))}
            <div className="absolute inset-0 flex items-stretch">
              {series.days.map((d, i) => (
                <button
                  key={d.date}
                  type="button"
                  className={cn('group relative flex min-w-0 flex-1 cursor-default flex-col items-center justify-end outline-none transition-opacity', active !== null && active !== i && 'opacity-45')}
                  onMouseEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive((current) => (current === i ? null : current))}
                  aria-label={t('usage.dayLabel', { date: day(d.date, true), tokens: formatNumber(d.total) })}
                >
                  <span
                    className="flex w-[68%] max-w-7 min-w-[3px] flex-col-reverse gap-px overflow-hidden rounded-t-[4px] group-focus-visible:ring-2 group-focus-visible:ring-ring"
                    style={{ height: `${(d.total / top) * 100}%` }}
                  >
                    {d.values.map((value, s) => value > 0 && (
                      <span key={s} className="w-full" style={{ flexGrow: value, flexBasis: 0, background: seriesColor(s, series.names.length) }} />
                    ))}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="mt-2 flex text-[11px] text-muted-foreground" aria-hidden>
            {series.days.map((d, i) => (
              <span key={d.date} className="relative h-4 min-w-0 flex-1">
                {(count - 1 - i) % every === 0 && (
                  // Every second date drops out on a phone, where they would touch.
                  <span className={cn('absolute top-0 whitespace-nowrap', i === count - 1 ? 'right-0' : 'left-1/2 -translate-x-1/2', ((count - 1 - i) / every) % 2 === 1 && 'hidden sm:inline')}>{day(d.date)}</span>
                )}
              </span>
            ))}
          </div>

          {shown && active !== null && (
            <div
              role="status"
              className={cn('pointer-events-none absolute top-0 z-10 w-56 rounded-lg border bg-popover p-3 text-xs text-popover-foreground shadow-lg', rightHalf && '-translate-x-full')}
              style={{ left: `calc(${((active + (rightHalf ? 0 : 1)) / count) * 100}% + ${rightHalf ? -8 : 8}px)` }}
            >
              <p className="flex items-baseline justify-between gap-3">
                <span className="font-medium">{day(shown.date, true)}</span>
                <span className="font-medium tabular-nums">{formatNumber(shown.total)}</span>
              </p>
              {shown.total > 0 && (
                <ul className="mt-2 flex flex-col gap-1 border-t pt-2">
                  {labels.map((label, s) => shown.values[s] > 0 && (
                    <li key={label} className="flex items-center gap-1.5">
                      <span className="size-2 shrink-0 rounded-[2px]" style={{ background: seriesColor(s, series.names.length) }} />
                      <span className="min-w-0 flex-1 truncate text-muted-foreground">{label}</span>
                      <span className="tabular-nums">{formatNumber(shown.values[s])}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
