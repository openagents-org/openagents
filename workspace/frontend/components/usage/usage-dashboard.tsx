'use client';

import Link from 'next/link';
import { ArrowDownRight, ArrowUpRight, ChartNoAxesColumn, CircleSlash, Lock } from 'lucide-react';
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
    <Card className="gap-0 py-4 [--card-spacing:--spacing(4)]">
      <CardContent className="flex flex-col gap-1.5">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p className="font-heading text-[1.75rem] leading-8 font-semibold tracking-tight tabular-nums">{value}</p>
        <p className="flex min-h-5 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          {change != null && (
            <span className="inline-flex items-center gap-0.5 rounded-md bg-muted px-1 py-0.5 font-medium text-foreground tabular-nums">
              <Arrow className="size-3" aria-hidden />
              {formatNumber(Math.abs(change), { style: 'percent', maximumFractionDigits: Math.abs(change) < 0.1 ? 1 : 0 })}
            </span>
          )}
          <span>{detail}</span>
        </p>
      </CardContent>
    </Card>
  );
}

const MIX_INK = ['bg-foreground/85', 'bg-foreground/55', 'bg-foreground/35', 'bg-foreground/20'];

/** Input, output and the two cache counts as parts of the total: one bar,
 * four named parts. One neutral ink in four steps: these are parts of one
 * number, not four agents, so they do not borrow the agents' colours. */
function TokenMix({ totals }: { totals: UsageRow }) {
  const t = useT();
  const { locale, formatNumber } = useFormatters();
  const parts = [
    { label: t('usage.cacheRead'), hint: t('usage.cacheReadHint'), value: totals.cacheRead },
    { label: t('usage.cacheWrite'), hint: t('usage.cacheWriteHint'), value: totals.cacheWrite },
    { label: t('usage.output'), hint: t('usage.outputHint'), value: totals.output },
    { label: t('usage.input'), hint: t('usage.inputHint'), value: totals.input },
  ];
  const share = (value: number) => formatNumber(totals.total ? value / totals.total : 0, { style: 'percent', maximumFractionDigits: 1 });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={parts.map((p) => `${p.label} ${share(p.value)}`).join(', ')}>
        {parts.map((part, i) => part.value > 0 && (
          <div key={part.label} className={cn('min-w-1', MIX_INK[i])} style={{ flexGrow: part.value, flexBasis: 0 }} />
        ))}
      </div>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-4">
        {parts.map((part, i) => (
          <li key={part.label} className="flex flex-col gap-0.5">
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className={cn('size-2 rounded-[2px]', MIX_INK[i])} />
              {part.label}
            </span>
            <span className="text-base font-semibold tabular-nums">
              {formatTokens(part.value, locale)}
              <span className="ml-1.5 text-xs font-normal text-muted-foreground">{share(part.value)}</span>
            </span>
            <span className="text-xs leading-4 text-muted-foreground">{part.hint}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface RankedRow extends UsageRow { key: string; name: React.ReactNode; swatch?: string; onPick?: () => void }

/** A ranked table: who or what, its share of the range as a bar, and the counts. */
function Ranked({ heading, rows, total, showCost }: { heading: string; rows: RankedRow[]; total: number; showCost: boolean }) {
  const t = useT();
  const { locale, formatNumber, timeAgo } = useFormatters();
  if (!rows.length) return <p className="py-8 text-center text-sm text-muted-foreground">{t('usage.noRows')}</p>;
  const max = Math.max(1, ...rows.map((r) => r.total));
  return (
    <Table>
      <TableHeader>
        <TableRow className="text-xs hover:bg-transparent [&>th]:h-9 [&>th]:font-medium [&>th]:text-muted-foreground">
          <TableHead>{heading}</TableHead>
          <TableHead className="hidden w-[22%] min-w-24 sm:table-cell">{t('usage.share')}</TableHead>
          <TableHead className="text-right">{t('usage.tokens')}</TableHead>
          <TableHead className="text-right">{t('usage.replies')}</TableHead>
          <TableHead className="hidden text-right sm:table-cell">{t('usage.perReply')}</TableHead>
          {showCost && <TableHead className="hidden text-right sm:table-cell">{t('usage.costShort')}</TableHead>}
          <TableHead className="hidden text-right lg:table-cell">{t('usage.lastUsed')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.key} className={r.onPick ? 'cursor-pointer' : undefined} onClick={r.onPick}>
            <TableCell className="max-w-52 font-medium"><div className="flex min-w-0 items-center gap-2.5">{r.name}</div></TableCell>
            <TableCell className="hidden sm:table-cell">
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
    <div className="flex flex-col gap-3 rounded-xl border border-dashed p-4">
      <p className="text-sm">
        <CircleSlash className="mr-2 inline size-4 align-[-3px] text-muted-foreground" aria-hidden />
        <span className="font-medium">{t('usage.missingTitle')}</span>
        <span className="ml-2 text-muted-foreground">{t('usage.missingBody')}</span>
      </p>
      {groups.filter(([, list]) => list.length > 0).map(([label, list]) => (
        <div key={label} className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-sm">
          <span className="text-muted-foreground">{label}</span>
          {list.map((a) => (
            <span key={a.agent} className="flex items-center gap-1.5 rounded-full bg-muted py-0.5 pr-2.5 pl-0.5">
              <AgentAvatar name={a.agent} size={18} />
              <span className="max-w-40 truncate">{a.displayName || a.agent}</span>
            </span>
          ))}
        </div>
      ))}
    </div>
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

export function UsageDashboard({ summary, workspaceId, query, order, onPickAgent }: {
  summary: UsageSummary;
  workspaceId: string;
  query: string;
  /** Agent names ranked for the whole view (no agent filter): fixes each agent's colour. */
  order: string[];
  onPickAgent?: (agent: string) => void;
}) {
  const t = useT();
  const { locale, formatNumber, formatDate } = useFormatters();
  const { totals } = summary;
  if (!totals.replies) return <div className="flex flex-col gap-4"><UsageEmpty /><NotReporting agents={summary.notReporting} /></div>;

  const series = dailySeries(summary, order);
  const label = (name: string) => summary.agents.find((a) => a.agent === name)?.displayName || name;
  const legend = [...series.names.map(label), ...(series.hasOther ? [t('usage.otherAgents')] : [])];
  const showCost = totals.costUsd !== null;
  const busiest = series.days.reduce((best, d) => (d.total > best.total ? d : best), series.days[0]);
  const activeDays = series.days.filter((d) => d.total > 0).length;

  const agentRows: RankedRow[] = summary.agents.map((a) => ({
    ...a, key: a.agent, swatch: seriesColor(series.names.indexOf(a.agent), series.names.length),
    onPick: onPickAgent && !summary.agent ? () => onPickAgent(a.agent) : undefined,
    name: (
      <>
        <AgentAvatar name={a.agent} size={24} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate">{a.displayName || a.agent}</span>
          {(a.agentType || a.ownerEmail) && (
            <span className="truncate text-xs font-normal text-muted-foreground">
              {[a.agentType, a.ownerEmail].filter(Boolean).join(' · ')}
            </span>
          )}
        </span>
      </>
    ),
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
  const tabs: { value: string; label: string; heading: string; rows: RankedRow[] }[] = [
    { value: 'agents', label: t('usage.byAgent'), heading: t('usage.agent'), rows: agentRows },
    { value: 'threads', label: t('usage.byThread'), heading: t('usage.thread'), rows: threadRows },
    { value: 'people', label: t('usage.byPerson'), heading: t('usage.person'), rows: peopleRows },
    { value: 'models', label: t('usage.byModel'), heading: t('usage.model'), rows: modelRows },
  ];

  return (
    <div className="usage-viz flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label={t('usage.tokens')}
          value={formatTokens(totals.total, locale)}
          change={changeFrom(summary.previousTotal, totals.total)}
          detail={summary.previousTotal ? t('usage.vsPrevious', { days: summary.days }) : t('usage.exactTokens', { tokens: formatNumber(totals.total) })}
        />
        <Stat label={t('usage.replies')} value={formatNumber(totals.replies)} detail={t('usage.repliesDetail', { count: summary.agents.length })} />
        <Stat label={t('usage.perReply')} value={formatTokens(totals.total / totals.replies, locale)} detail={t('usage.perReplyDetail')} />
        <Stat
          label={t('usage.estimatedCost')}
          value={showCost ? formatCost(totals.costUsd as number, locale) : '–'}
          detail={showCost ? t('usage.costDetail') : t('usage.costMissing')}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t('usage.dailyTitle')}</CardTitle>
          <CardDescription>
            {t('usage.dailyBody', {
              active: activeDays,
              days: series.days.length,
              date: formatDate(`${busiest.date}T00:00:00Z`, { month: 'short', day: 'numeric', timeZone: 'UTC' }),
              tokens: formatTokens(busiest.total, locale),
            })}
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

      <Card>
        <CardContent>
          <Tabs defaultValue="agents" className="gap-3">
            <TabsList className="max-w-full justify-start overflow-x-auto">
              {tabs.map((tab) => (
                <TabsTrigger key={tab.value} value={tab.value}>
                  {tab.label}
                  <span className="ml-1 text-xs text-muted-foreground tabular-nums">{tab.rows.length}</span>
                </TabsTrigger>
              ))}
            </TabsList>
            {tabs.map((tab) => (
              <TabsContent key={tab.value} value={tab.value}>
                <Ranked heading={tab.heading} rows={tab.rows} total={totals.total} showCost={showCost} />
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>

      <NotReporting agents={summary.notReporting} />

      <p className="text-xs leading-5 text-muted-foreground">{t('usage.footnote')}</p>
    </div>
  );
}
