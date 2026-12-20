'use client';

/**
 * Usage: the tokens agents reported for their replies.
 *
 * Admins and owners see the whole workspace or only their own part; everyone
 * else sees what they asked for plus what their own agents spent (the backend
 * decides, see GET /v1/usage).
 */

import { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useAdminSettings, canAdminister } from '@/components/settings/admin-context';
import { SectionHeader } from '@/components/settings/section-chrome';
import { UsageDashboard } from '@/components/usage/usage-dashboard';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { UsageRange, UsageScope, UsageSummary } from '@/lib/token-usage';

const RANGES: UsageRange[] = [7, 30, 90];

export default function UsageSettingsPage() {
  const { me, workspaceId, query } = useAdminSettings();
  const t = useT();
  const admin = canAdminister(me);
  const [days, setDays] = useState<UsageRange>(30);
  const [scope, setScope] = useState<UsageScope>(admin ? 'workspace' : 'mine');
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    workspaceApi.getTokenUsage(days, admin ? scope : undefined)
      .then((data) => { if (!cancelled) { setSummary(data); setFailed(false); } })
      .catch(() => { if (!cancelled) setFailed(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [days, scope, admin]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <SectionHeader
          title={t('usage.title')}
          description={admin && scope === 'workspace' ? t('usage.descriptionWorkspace') : t('usage.descriptionMine')}
        />
        <div className="flex flex-wrap items-center gap-2">
          {admin && (
            <ToggleGroup type="single" variant="outline" size="sm" value={scope} aria-label={t('usage.scopeLabel')}
              onValueChange={(value) => { if (value === 'workspace' || value === 'mine') setScope(value); }}>
              <ToggleGroupItem value="workspace">{t('usage.scopeWorkspace')}</ToggleGroupItem>
              <ToggleGroupItem value="mine">{t('usage.scopeMine')}</ToggleGroupItem>
            </ToggleGroup>
          )}
          <ToggleGroup type="single" variant="outline" size="sm" value={String(days)} aria-label={t('usage.rangeLabel')}
            onValueChange={(value) => { const next = RANGES.find((r) => String(r) === value); if (next) setDays(next); }}>
            {RANGES.map((range) => (
              <ToggleGroupItem key={range} value={String(range)}>{t('usage.rangeDays', { days: range })}</ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      </div>

      {failed && !summary ? (
        <Alert variant="destructive"><AlertDescription>{t('usage.loadFailed')}</AlertDescription></Alert>
      ) : !summary ? (
        <div className="flex flex-col gap-4" aria-busy>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24 rounded-xl" />)}
          </div>
          <Skeleton className="h-72 rounded-xl" />
          <Skeleton className="h-64 rounded-xl" />
        </div>
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
          <UsageDashboard summary={summary} workspaceId={workspaceId} query={query} />
        </div>
      )}
    </div>
  );
}
