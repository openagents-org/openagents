'use client';

import Link from 'next/link';
import { ArrowDownRight, ArrowUpRight, ChartNoAxesColumn, Lock } from 'lucide-react';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useFormatters, useT } from '@/lib/i18n';
import { threadPath } from '@/lib/thread-link';
import {
  changeFrom, dailySeries, formatCost, formatTokens, type UsageMissingAgent, type UsageRow, type UsageSummary,
} from '@/lib/token-usage';
import { cn } from '@/lib/utils';
import { UsageChart, seriesColor } from './usage-chart';

function Stat({ label, value, detail, change }: { label: string; value: string; detail?: string; change?: number | null }) {
  const { formatNumber } = useFormatters();
  const Arrow = change != null && change < 0 ? ArrowDownRight : ArrowUpRight;
  return (
    <Card className="gap-1 py-4 [--card-spacing:--spacing(4)]">
      <CardContent className="flex flex-col gap-1">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="font-heading text-2xl font-semibold tabular-nums">{value}</p>
        <p className="flex min-h-4 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
          {change != null && (
            <span className="inline-flex items-center gap-0.5 font-medium text-foreground tabular-nums">
              <Arrow className="size-3.5" aria-hidden />
              {formatNumber(Math.abs(change), { style: 'percent', maximumFractionDigits: Math.abs(change) < 0.1 ? 1 : 0 })}
            </span>
          )}
          {detail}
        </p>
      </CardContent>
    </Card>
  );
}

/** Input, output and the two cache counts as shares of the total. One neutral
 * ink: these are four parts of one number, not four agents. */
function TokenMix({ totals }: { totals: UsageRow }) {
  const t = useT();
  const { locale, formatNumber } = useFormatters();
  const parts: { label: string; hint: string; value: number }[] = [
    { label: t('usage.cacheRead'), hint: t('usage.cacheReadHint'), value: totals.cacheRead },
    { label: t('usage.cacheWrite'), hint: t('usage.cacheWriteHint'), value: totals.cacheWrite },
    { label: t('usage.input'), hint: t('usage.inputHint'), value: totals.input },
    { label: t('usage.output'), hint: t('usage.outputHint'), value: totals.output },
  ];
  const max = Math.max(1, ...parts.map((p) => p.value));
  return (
    <ul className="flex flex-col gap-3.5">
      {parts.map((part) => (
        <li key={part.label} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span>{part.label}</span>
            <span className="tabular-nums">
              {formatTokens(part.value, locale)}
              <span className="ml-1.5 text-xs text-muted-foreground">
                {formatNumber(totals.total ? part.value / totals.total : 0, { style: 'percent', maximumFractionDigits: 1 })}
              </span>
            </span>
          </div>
          <div className="h-1.5 rounded-full bg-muted">
            <div className="h-full min-w-px rounded-full bg-foreground/70" style={{ width: `${(part.value / max) * 100}%` }} />
          </div>
          <p className="text-xs text-muted-foreground">{part.hint}</p>
        </li>
      ))}
    </ul>
  );
}

interface RankedRow extends UsageRow { key: string; name: React.ReactNode; swatch?: string }

/** A ranked table: who or what, its share of the range as a bar, and the counts. */
function Ranked({ heading, rows, total, showCost }: { heading: string; rows: RankedRow[]; total: number; showCost: boolean }) {
  const t = useT();
  const { locale, formatNumber, timeAgo } = useFormatters();
  if (!rows.length) return <p className="py-8 text-center text-sm text-muted-foreground">{t('usage.noRows')}</p>;
  const max = Math.max(1, ...rows.map((r) => r.total));
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead>{heading}</TableHead>
          <TableHead className="w-[26%] min-w-28">{t('usage.share')}</TableHead>
          <TableHead className="text-right">{t('usage.tokens')}</TableHead>
          <TableHead className="text-right">{t('usage.replies')}</TableHead>
          <TableHead className="hidden text-right sm:table-cell">{t('usage.perReply')}</TableHead>
          {showCost && <TableHead className="hidden text-right sm:table-cell">{t('usage.estimatedCost')}</TableHead>}
          <TableHead className="hidden text-right lg:table-cell">{t('usage.lastUsed')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.key}>
            <TableCell className="max-w-56 font-medium"><div className="flex min-w-0 items-center gap-2">{r.name}</div></TableCell>
            <TableCell>
              <div className="flex items-center gap-2">
                <div className="h-1.5 min-w-0 flex-1 rounded-full bg-muted">
                  <div className={cn('h-full min-w-px rounded-full', !r.swatch && 'bg-foreground/70')} style={{ width: `${(r.total / max) * 100}%`, background: r.swatch }} />
                </div>
                <span className="w-10 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                  {formatNumber(total ? r.total / total : 0, { style: 'percent', maximumFractionDigits: 0 })}
                </span>
              </div>
            </TableCell>
            <TableCell className="text-right tabular-nums" title={formatNumber(r.total)}>{formatTokens(r.total, locale)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(r.replies)}</TableCell>
            <TableCell className="hidden text-right tabular-nums sm:table-cell">{formatTokens(r.replies ? r.total / r.replies : 0, locale)}</TableCell>
            {showCost && <TableCell className="hidden text-right tabular-nums sm:table-cell">{r.costUsd !== null ? formatCost(r.costUsd, locale) : '–'}</TableCell>}
            <TableCell className="hidden text-right text-muted-foreground lg:table-cell">{r.lastAt ? timeAgo(r.lastAt) : '–'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** Agents we have no numbers for, and why: missing is fine, silent is not. */
function NotReporting({ agents }: { agents: UsageMissingAgent[] }) {
  const t = useT();
  if (!agents.length) return null;
  const groups: [string, UsageMissingAgent[]][] = [
    [t('usage.missingUnsupported'), agents.filter((a) => a.reason === 'unsupported')],
    [t('usage.missingNoCounts'), agents.filter((a) => a.reason === 'no_counts')],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('usage.missingTitle')}</CardTitle>
        <CardDescription>{t('usage.missingBody')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {groups.filter(([, list]) => list.length > 0).map(([label, list]) => (
          <div key={label} className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">{label}</p>
            <ul className="flex flex-wrap gap-2">
              {list.map((a) => (
                <li key={a.agent} className="flex items-center gap-1.5 rounded-full border py-1 pr-2.5 pl-1 text-sm">
                  <AgentAvatar name={a.agent} size={18} />
                  <span className="max-w-40 truncate">{a.displayName || a.agent}</span>
                  {a.agentType && <span className="text-xs text-muted-foreground">{a.agentType}</span>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

export function UsageEmpty() {
  const t = useT();
  return (
    <Card>
      <CardContent>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><ChartNoAxesColumn /></EmptyMedia>
            <EmptyTitle>{t('usage.emptyTitle')}</EmptyTitle>
            <EmptyDescription>{t('usage.emptyBody')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </CardContent>
    </Card>
  );
}

export function UsageDashboard({ summary, workspaceId, query }: { summary: UsageSummary; workspaceId: string; query: string }) {
  const t = useT();
  const { locale, formatNumber } = useFormatters();
  const { totals } = summary;
  if (!totals.replies) return <div className="flex flex-col gap-4"><UsageEmpty /><NotReporting agents={summary.notReporting} /></div>;

  const series = dailySeries(summary);
  const label = (name: string) => summary.agents.find((a) => a.agent === name)?.displayName || name;
  const legend = [...series.names.map(label), ...(series.hasOther ? [t('usage.otherAgents')] : [])];
  const showCost = totals.costUsd !== null;
  const busiest = series.days.reduce((best, d) => (d.total > best.total ? d : best), series.days[0]);

  const agentRows: RankedRow[] = summary.agents.map((a, i) => ({
    ...a, key: a.agent, swatch: seriesColor(i, series.names.length),
    name: <><AgentAvatar name={a.agent} size={20} /><span className="truncate">{a.displayName || a.agent}</span></>,
  }));
  const threadRows: RankedRow[] = summary.threads.map((r, i) => ({
    ...r, key: r.channel || `hidden-${i}`,
    name: r.channel
      ? <Link href={`${threadPath(workspaceId, r.channel)}${query}`} className="truncate underline-offset-2 hover:underline">{/^routines?:/.test(r.channel) ? t('usage.routineThread', { name: r.title || r.channel }) : r.title || t('usage.untitledThread')}</Link>
      : <span className="flex items-center gap-1.5 text-muted-foreground"><Lock className="size-3.5" aria-hidden />{r.deleted ? t('usage.deletedThread') : t('usage.privateThread')}</span>,
  }));
  const peopleRows: RankedRow[] = summary.people.map((p) => ({
    ...p, key: p.email || 'unattributed',
    name: p.email
      ? <span className="flex min-w-0 flex-col"><span className="truncate">{p.displayName || p.email}</span>{p.displayName && <span className="truncate text-xs font-normal text-muted-foreground">{p.email}</span>}</span>
      : <span className="text-muted-foreground">{t('usage.unattributed')}</span>,
  }));
  const modelRows: RankedRow[] = summary.models.map((m) => ({
    ...m, key: m.model || 'unknown',
    name: m.model ? <span className="truncate font-mono text-xs">{m.model}</span> : <span className="text-muted-foreground">{t('usage.unknownModel')}</span>,
  }));

  return (
    <div className="usage-viz flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label={t('usage.tokens')}
          value={formatTokens(totals.total, locale)}
          change={changeFrom(summary.previousTotal, totals.total)}
          detail={summary.previousTotal ? t('usage.vsPrevious', { days: summary.days }) : formatNumber(totals.total)}
        />
        <Stat label={t('usage.replies')} value={formatNumber(totals.replies)} detail={t('usage.repliesDetail', { count: summary.agents.length })} />
        <Stat label={t('usage.perReply')} value={formatTokens(totals.total / totals.replies, locale)} detail={t('usage.perReplyDetail')} />
        <Stat
          label={t('usage.estimatedCost')}
          value={showCost ? formatCost(totals.costUsd as number, locale) : '–'}
          detail={showCost ? t('usage.costDetail') : t('usage.costMissing')}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <Card>
          <CardHeader>
            <CardTitle>{t('usage.dailyTitle')}</CardTitle>
            <CardDescription>
              {t('usage.dailyBody', { date: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${busiest.date}T00:00:00Z`)), tokens: formatTokens(busiest.total, locale) })}
            </CardDescription>
          </CardHeader>
          <CardContent><UsageChart series={series} labels={legend} /></CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t('usage.mixTitle')}</CardTitle>
            <CardDescription>{t('usage.mixBody')}</CardDescription>
          </CardHeader>
          <CardContent><TokenMix totals={totals} /></CardContent>
        </Card>
      </div>

      <Card>
        <CardContent>
          <Tabs defaultValue="agents">
            <TabsList>
              <TabsTrigger value="agents">{t('usage.byAgent')}</TabsTrigger>
              <TabsTrigger value="threads">{t('usage.byThread')}</TabsTrigger>
              <TabsTrigger value="people">{t('usage.byPerson')}</TabsTrigger>
              <TabsTrigger value="models">{t('usage.byModel')}</TabsTrigger>
            </TabsList>
            <TabsContent value="agents"><Ranked heading={t('usage.agent')} rows={agentRows} total={totals.total} showCost={showCost} /></TabsContent>
            <TabsContent value="threads"><Ranked heading={t('usage.thread')} rows={threadRows} total={totals.total} showCost={showCost} /></TabsContent>
            <TabsContent value="people"><Ranked heading={t('usage.person')} rows={peopleRows} total={totals.total} showCost={showCost} /></TabsContent>
            <TabsContent value="models"><Ranked heading={t('usage.model')} rows={modelRows} total={totals.total} showCost={showCost} /></TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      <NotReporting agents={summary.notReporting} />

      <p className="text-xs text-muted-foreground">{t('usage.footnote')}</p>
    </div>
  );
}
