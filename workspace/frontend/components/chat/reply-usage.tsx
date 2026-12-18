'use client';

import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useFormatters, useT } from '@/lib/i18n';
import { formatCost, formatTokens, tokenCounts } from '@/lib/token-usage';

/**
 * "12.4K tokens" in a reply's header, with the split on hover. Shown only on
 * replies whose agent reported usage (Claude Code and Codex today).
 */
export function ReplyUsage({ usage }: { usage: unknown }) {
  const t = useT();
  const { locale, formatNumber } = useFormatters();
  const counts = tokenCounts(usage);
  if (!counts) return null;
  const rows: [string, number][] = [
    [t('usage.input'), counts.input],
    [t('usage.output'), counts.output],
    [t('usage.cacheRead'), counts.cacheRead],
    [t('usage.cacheWrite'), counts.cacheWrite],
  ];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className="cursor-default font-normal tabular-nums underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none">
          {t('usage.replyTokens', { tokens: formatTokens(counts.total, locale) })}
        </button>
      </TooltipTrigger>
      <TooltipContent className="flex flex-col gap-1.5 px-3 py-2">
        <span className="font-medium">{t('usage.replyTitle', { tokens: formatNumber(counts.total) })}</span>
        <span className="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 tabular-nums">
          {rows.filter(([, value]) => value > 0).map(([label, value]) => (
            <span key={label} className="contents">
              <span className="opacity-70">{label}</span>
              <span className="text-right">{formatNumber(value)}</span>
            </span>
          ))}
          {counts.costUsd !== null && (
            <span className="contents">
              <span className="opacity-70">{t('usage.costAtApiPrices')}</span>
              <span className="text-right">{formatCost(counts.costUsd, locale)}</span>
            </span>
          )}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
