'use client';

import { useState } from 'react';
import { Radio } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { GuestThreadError } from '@/lib/guest-thread-api';
import type { JamCredentials } from '@/lib/jam-api';
import type { JamPublicState } from '@/lib/jam-fork';
import { LIVE_HOURS, LIVE_MAX_CHARS, localClock, planOf, scheduleOf, setLive, type JamLivePublic, type JamLiveSchedule, type LivePlan } from '@/lib/jam-live';
import { useFormatters, useT } from '@/lib/i18n';

const said = (e: unknown, fallback: string) => (e instanceof GuestThreadError && e.status !== null && e.status < 500 && e.message ? e.message : fallback);
const pad = (n: number) => String(n).padStart(2, '0');

/** "Every day at 09:00" (the reader's clock) or "Every 4 hours". */
export function useLiveScheduleText() {
  const t = useT();
  return (schedule: JamLiveSchedule) => {
    const clock = localClock(schedule);
    if (clock) return t('jamFork.liveDaily', { time: clock });
    return t('jamFork.liveEvery', { count: Math.max(1, Math.round((schedule.intervalMinutes ?? 60) / 60)) });
  };
}

/** On a published jam's page: it posts by itself, how often, and when it last did. */
export function LiveBadge({ live }: { live: JamLivePublic }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const describe = useLiveScheduleText();
  const detail = live.lastAt ? t('jamFork.liveBadgeUpdated', { schedule: describe(live.schedule), ago: timeAgo(live.lastAt) }) : describe(live.schedule);
  return (
    <Badge variant="secondary" className="hidden shrink-0 gap-1 sm:inline-flex" title={detail} data-jam-live-badge="">
      <Radio aria-hidden="true" />{t('jamFork.liveBadge')}<span className="hidden font-normal text-muted-foreground lg:inline">· {detail}</span>
    </Badge>
  );
}

/**
 * Publish dialog: scheduled posts. The owner says what the agent should post and when;
 * each post runs on the owner's credits and is read by every visitor.
 */
export function LiveSettingRow({ creds, state, onChange }: { creds: JamCredentials; state: JamPublicState; onChange: (next: JamPublicState) => void }) {
  const t = useT();
  const { formatDateTime, timeAgo } = useFormatters();
  const describe = useLiveScheduleText();
  const live = state.live ?? null;
  const on = !!live?.on;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(live?.instruction ?? '');
  const [plan, setPlan] = useState<LivePlan>(() => planOf(live?.schedule));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const possible = !!state.cloudReady;
  const edit = () => { setText(live?.instruction ?? ''); setPlan(planOf(live?.schedule)); setError(null); setEditing(true); };
  const send = (body: Parameters<typeof setLive>[1]) => {
    setError(null); setBusy(true);
    return setLive(creds, body).then((next) => { onChange(next); setEditing(false); }).catch((e) => setError(said(e, t('jamFork.failed')))).finally(() => setBusy(false));
  };
  return (
    <div data-jam-live-settings={on ? 'on' : 'off'}>
      <label className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 ${possible ? '' : 'cursor-default opacity-60'}`}>
        <span className="grid gap-0.5">
          <span className="flex items-center gap-1.5 text-sm font-medium leading-tight">{t('jamFork.liveTitle')}{busy && <Spinner className="size-3.5" />}</span>
          <span className="text-xs text-muted-foreground">{t('jamFork.liveHint')}</span>
        </span>
        <Switch checked={on || editing} disabled={busy || !possible} aria-label={t('jamFork.liveTitle')} data-jam-live-switch=""
          onCheckedChange={(next) => { if (next) edit(); else if (on) void send({ on: false }); else setEditing(false); }} />
      </label>
      {!editing && live && (on || live.stopped) && (
        <div className="grid gap-1 px-3 pb-2.5 text-xs" data-jam-live-summary="">
          {on && <p className="line-clamp-2 text-foreground">{live.instruction}</p>}
          {on && <p className="text-muted-foreground">
            {describe(live.schedule)}
            {live.nextAt ? ` · ${t('jamFork.liveNext', { when: formatDateTime(live.nextAt) })}` : ''}
            {live.lastAt && live.lastStatus === 'done' ? ` · ${t('jamFork.liveLast', { ago: timeAgo(live.lastAt) })}` : ''}
          </p>}
          {live.lastError && <p className="text-destructive" data-jam-live-problem="">{t(live.stopped ? 'jamFork.liveStopped' : 'jamFork.liveLastFailed', { reason: live.lastError })}</p>}
          {on && <div><Button size="xs" variant="outline" className="bg-background" onClick={edit} data-jam-live-edit="">{t('common.edit')}</Button></div>}
        </div>
      )}
      {editing && (
        <div className="grid gap-2.5 px-3 pb-3" data-jam-live-form="">
          <Textarea value={text} maxLength={LIVE_MAX_CHARS} rows={3} placeholder={t('jamFork.livePlaceholder')} aria-label={t('jamFork.liveWhat')}
            disabled={busy} onChange={(e) => setText(e.target.value)} data-jam-live-instruction="" />
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={plan.type} disabled={busy}
              onValueChange={(v) => { if (v) setPlan((p) => ({ ...p, type: v as LivePlan['type'] })); }}>
              <ToggleGroupItem value="daily" data-jam-live-type="daily">{t('jamFork.liveTypeDaily')}</ToggleGroupItem>
              <ToggleGroupItem value="interval" data-jam-live-type="interval">{t('jamFork.liveTypeInterval')}</ToggleGroupItem>
            </ToggleGroup>
            {plan.type === 'daily'
              ? <Select value={String(plan.localHour)} onValueChange={(v) => setPlan((p) => ({ ...p, localHour: Number(v) }))} disabled={busy}>
                  <SelectTrigger size="sm" className="w-24" aria-label={t('jamFork.liveAt')}><SelectValue /></SelectTrigger>
                  <SelectContent><SelectGroup>{Array.from({ length: 24 }, (_, h) => <SelectItem key={h} value={String(h)}>{pad(h)}:00</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              : <Select value={String(plan.hours)} onValueChange={(v) => setPlan((p) => ({ ...p, hours: Number(v) }))} disabled={busy}>
                  <SelectTrigger size="sm" className="w-40" aria-label={t('jamFork.liveTypeInterval')}><SelectValue /></SelectTrigger>
                  <SelectContent><SelectGroup>{LIVE_HOURS.map((h) => <SelectItem key={h} value={String(h)}>{t('jamFork.liveEvery', { count: h })}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>}
            {plan.type === 'daily' && <span className="text-xs text-muted-foreground">{t('jamFork.liveYourTime')}</span>}
          </div>
          <p className="text-xs text-muted-foreground">{t('jamFork.liveCost')}</p>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy || !text.trim()} onClick={() => void send({ on: true, instruction: text.trim(), schedule: scheduleOf(plan) })} data-jam-live-save="">
              {busy && <Spinner data-icon="inline-start" />}{t(on ? 'common.save' : 'jamFork.liveStart')}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(false)}>{t('common.cancel')}</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="px-3 pb-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}
