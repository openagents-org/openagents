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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useAdminSettings, canAdminister } from '@/components/settings/admin-context';
import { SectionHeader } from '@/components/settings/section-chrome';
import { UsageDashboard } from '@/components/usage/usage-dashboard';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { UsageRange, UsageScope, UsageSummary } from '@/lib/token-usage';

const RANGES: UsageRange[] = [7, 30, 90];

const ALL_AGENTS = '__all__';

export default function UsageSettingsPage() {
  const { me, workspaceId, query } = useAdminSettings();
  const t = useT();
  const admin = canAdminister(me);
  const [days, setDays] = useState<UsageRange>(30);
  const [scope, setScope] = useState<UsageScope>(admin ? 'workspace' : 'mine');
  const [agent, setAgent] = useState<string | null>(null);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  // The agents of the whole view (no agent filter): the filter's choices, and
  // the ranking that fixes each agent's colour.
  const [agents, setAgents] = useState<{ agent: string; label: string }[]>([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    workspaceApi.getTokenUsage(days, admin ? scope : undefined, agent)
      .then((data) => {
        if (cancelled) return;
        setSummary(data);
        setFailed(false);
        if (!data.agent) setAgents(data.agents.map((a) => ({ agent: a.agent, label: a.displayName || a.agent })));
      })
      .catch(() => { if (!cancelled) setFailed(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [days, scope, admin, agent]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-4">
        <SectionHeader
          title={t('usage.title')}
          description={admin && scope === 'workspace' ? t('usage.descriptionWorkspace') : t('usage.descriptionMine')}
        />
        <div className="flex flex-wrap items-center gap-2">
          {admin && (
            <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={scope} aria-label={t('usage.scopeLabel')}
              onValueChange={(value) => { if (value === 'workspace' || value === 'mine') { setScope(value); setAgent(null); } }}>
              <ToggleGroupItem value="workspace">{t('usage.scopeWorkspace')}</ToggleGroupItem>
              <ToggleGroupItem value="mine">{t('usage.scopeMine')}</ToggleGroupItem>
            </ToggleGroup>
          )}
          {agents.length > 1 && (
            <Select value={agent || ALL_AGENTS} onValueChange={(value) => setAgent(value === ALL_AGENTS ? null : value)}>
              <SelectTrigger size="sm" className="w-44" aria-label={t('usage.agentFilter')}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_AGENTS}>{t('usage.allAgents')}</SelectItem>
                {agents.map((a) => <SelectItem key={a.agent} value={a.agent}>{a.label}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={String(days)} aria-label={t('usage.rangeLabel')} className="ml-auto"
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
            {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-28 rounded-xl" />)}
          </div>
          <Skeleton className="h-80 rounded-xl" />
          <Skeleton className="h-36 rounded-xl" />
          <Skeleton className="h-64 rounded-xl" />
        </div>
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
          <UsageDashboard
            summary={summary}
            workspaceId={workspaceId}
            query={query}
            order={agents.map((a) => a.agent)}
            onPickAgent={agents.length > 1 ? setAgent : undefined}
          />
        </div>
      )}
    </div>
  );
}
