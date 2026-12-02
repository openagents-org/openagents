'use client';

import { useMemo, useState } from 'react';
import { Plus, CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight, CornerDownRight, MessagesSquare, Paperclip, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Input } from '@/components/ui/input';
import { excerptAround, fileReference, groupExchanges, matchExchanges, plainPreview, type JamMessage } from '@/lib/jam-exchanges';
import { useFormatters, useT } from '@/lib/i18n';

const PAGE_SIZE = 6;

function MarkMatch({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  const at = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark className="rounded bg-amber-200 px-0.5 text-zinc-950">{text.slice(at, at + needle.length)}</mark>{text.slice(at + needle.length)}</>;
}

interface Props {
  messages: JamMessage[];
  files: string[];
  owner: string;
  agent: string;
  selected: boolean[];
  selectedFiles: boolean[];
  change: (indices: number[], include: boolean) => void;
  toggleFile: (index: number) => void;
  focusIndex: number | null;
  clearFocus: () => void;
}

export function JamConversationPicker({ messages, files, owner, agent, selected, selectedFiles, change, toggleFile, focusIndex, clearFocus }: Props) {
  const t = useT();
  const { formatNumber } = useFormatters();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('all');
  const [day, setDay] = useState('');
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<number | null>(null);
  const exchanges = useMemo(() => groupExchanges(messages), [messages]);
  const filePatterns = useMemo(() => files.map(fileReference), [files]);
  const days = useMemo(() => Array.from(new Set(exchanges.map(g => g.day).filter(Boolean))).reverse(), [exchanges]);
  const matches = useMemo(() => matchExchanges(exchanges, messages, selected, query, scope, day),
    [exchanges, messages, selected, query, scope, day]);
  const focused = focusIndex === null ? undefined : exchanges.find(group => group.indices.includes(focusIndex));
  const pageCount = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);
  const end = matches.length - current * PAGE_SIZE;
  const start = Math.max(0, end - PAGE_SIZE);
  const visible = focused ? [focused] : matches.slice(start, end);
  const rangeLabel = matches.length ? t('jamSetup.rangeLabel', {
    count: matches.length, start: formatNumber(start + 1), end: formatNumber(end), total: formatNumber(matches.length),
  }) : t('jamSetup.noExchanges');
  function turnPage(index: number) { setPage(index); setExpanded(null); }
  const resetPage = () => { setPage(0); setExpanded(null); clearFocus(); };
  const resetFilters = () => { setQuery(''); setDay(''); setScope('all'); resetPage(); };
  const hasFilter = Boolean(query || day || scope !== 'all');

  return <section aria-label={t('jamSetup.conversationLabel')}>
    <div className="space-y-3 px-4 pt-4 sm:px-5 sm:pt-5">
      <div className="relative">
        <Search size={16} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input value={query} onChange={e => { setQuery(e.target.value); resetPage(); }} aria-label={t('jamSetup.searchMessages')}
          onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
          placeholder={t('jamSetup.searchPlaceholder', { count: formatNumber(messages.length) })} type="search" className="h-10 bg-muted/40 pl-9 shadow-none" />
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select aria-label={t('jamSetup.filterMessages')} value={scope} onChange={e => { setScope(e.target.value); resetPage(); }}
          className="h-8 rounded-lg border bg-background px-2 text-xs font-medium">
          <option value="all">{t('jamSetup.allAuthors')}</option><option value="owner">{owner}</option><option value="agent">@{agent}</option><option value="selected">{t('jamSetup.selectedMessages')}</option>
        </select>
        {days.length > 1 && <label className="inline-flex h-8 items-center gap-1 rounded-lg border bg-background pl-2">
          <CalendarDays size={13} aria-hidden className="text-muted-foreground" />
          <select aria-label={t('jamSetup.filterByDate')} value={day} onChange={e => { setDay(e.target.value); resetPage(); }} className="h-full rounded-lg bg-transparent pr-1 text-xs font-medium">
            <option value="">{t('jamSetup.allDates')}</option>{days.map(date => <option key={date}>{date}</option>)}
          </select></label>}
        {hasFilter && <button type="button" className="inline-flex min-h-8 items-center gap-1 text-muted-foreground hover:text-foreground" onClick={resetFilters}><X size={13} /> {t('jamSetup.reset')}</button>}
      </div>
    </div>
    <div className="mt-4 flex min-h-10 items-center justify-between gap-2 border-y bg-muted/35 px-4 text-xs text-muted-foreground sm:px-5">
      {focused || pageCount < 2 ? <span aria-live="polite">{focused ? t('jamSetup.messageInContext') : rangeLabel}</span> :
        <Popover><PopoverTrigger asChild>
          <button type="button" className="inline-flex min-h-9 items-center gap-1 text-left hover:text-foreground" aria-label={t('jamSetup.jumpWithin', { range: rangeLabel })}>
            <span className="hidden sm:inline">{rangeLabel}</span><span aria-hidden className="sm:hidden">{start + 1}–{end} / {matches.length}</span><ChevronDown size={12} /></button>
        </PopoverTrigger><PopoverContent align="start" className="w-64 gap-2.5 p-4" aria-label={t('jamSetup.jumpWithinLabel')}>
          <div className="flex items-center justify-between gap-2"><strong className="text-sm">{t('jamSetup.jumpTo')}</strong>
            <span className="text-xs tabular-nums text-muted-foreground">{start + 1}–{end}</span></div>
          <input type="range" aria-label={t('jamSetup.positionLabel')} aria-valuetext={rangeLabel}
            min={1} max={pageCount} value={pageCount - current} onChange={e => turnPage(pageCount - Number(e.target.value))}
            className="w-full accent-violet-700" />
          <div className="flex justify-between text-xs text-muted-foreground">
            <button type="button" className="hover:underline" onClick={() => turnPage(pageCount - 1)}>{t('jamSetup.earliest')}</button>
            <button type="button" className="hover:underline" onClick={() => turnPage(0)}>{t('jamSetup.latest')}</button></div>
          <p className="line-clamp-2 border-t pt-2 text-xs leading-relaxed">{visible[0].day && <strong>{visible[0].day} · </strong>}{plainPreview(messages[visible[0].start].text)}</p>
        </PopoverContent></Popover>}
      {focused ? <Button type="button" size="xs" variant="ghost" onClick={clearFocus}>{t('jamSetup.backToResults')}</Button> : <div className="flex gap-1">
        <Button type="button" size="xs" variant="ghost" disabled={current + 1 >= pageCount} onClick={() => turnPage(current + 1)}><ChevronLeft /> {t('jamSetup.older')}</Button>
        <Button type="button" size="xs" variant="ghost" disabled={!current} onClick={() => turnPage(current - 1)}>{t('jamSetup.newer')} <ChevronRight /></Button>
      </div>}
    </div>
    <div className="divide-y">
      {visible.map(group => {
        const first = messages[group.start];
        const count = group.indices.filter(i => selected[i]).length;
        const all = count === group.indices.length;
        const open = expanded === group.start || focused === group;
        const reply = group.indices.slice(1).map(i => messages[i]);
        const matchingReply = query.trim() && reply.find(m => m.text.toLowerCase().includes(query.trim().toLowerCase()));
        const sample = matchingReply || reply[0];
        const filenameIds = filePatterns.flatMap((pattern, i) => group.indices.some(n => pattern.test(messages[n].text)) ? [i] : []);
        const groupTitle = first.text;
        return <article key={group.start} className={count ? 'bg-violet-500/[.045]' : ''}>
          <div className="flex items-start gap-3 px-4 py-4 sm:px-5">
            <input type="checkbox" aria-label={t('jamSetup.shareExchange', { index: group.start + 1 })}
              checked={all} ref={input => { if (input) input.indeterminate = count > 0 && !all; }}
              onChange={() => change(group.indices, !all)} className="mt-1 size-4 shrink-0 cursor-pointer" />
            <button type="button" className="group min-w-0 flex-1 text-left" aria-expanded={open}
              onClick={() => { if (focused) clearFocus(); setExpanded(open ? null : group.start); }}>
              <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="font-medium text-foreground">{first.author === 'owner' ? owner : agent}</span>
                {first.time && <time>{first.time}</time>}
                <span className="ml-auto inline-flex items-center gap-1">{count ? t('jamSetup.groupSelected', { count, total: group.indices.length }) : t('jamSetup.groupMessages', { count: group.indices.length })}
                  <ChevronDown size={13} className={open ? 'rotate-180' : ''} /></span>
              </span>
              <span className="mt-1 block break-words text-sm font-semibold leading-relaxed group-hover:underline decoration-muted-foreground/40 underline-offset-2">
                <MarkMatch text={excerptAround(groupTitle, query, 190)} query={query} /></span>
              {!open && sample && <span className="mt-1 flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
                <CornerDownRight size={13} className="mt-0.5 shrink-0" />
                <span className="line-clamp-2 break-words"><MarkMatch text={excerptAround(sample.text, query)} query={query} /></span>
              </span>}
            </button>
          </div>
          {open && <div className="mx-4 mb-3 space-y-1 rounded-xl border bg-background/75 p-1 sm:ml-12 sm:mr-5">
            {group.indices.map(i => <label key={i} className={`flex cursor-pointer items-start gap-3 rounded-lg p-3 ${i === focusIndex ? 'bg-violet-500/[.08]' : 'hover:bg-muted/60'}`}>
              <input type="checkbox" className="mt-1 size-4 shrink-0" checked={selected[i]} onChange={() => change([i], !selected[i])} />
              <span className="min-w-0"><strong className="text-xs font-semibold">{messages[i].author === 'owner' ? owner : agent}</strong>
                <span className="mt-1 block whitespace-pre-wrap break-words text-sm leading-relaxed"><MarkMatch text={messages[i].text} query={query} /></span></span>
            </label>)}
          </div>}
          {filenameIds.length > 0 && <div className="-mt-1 mb-3 ml-11 mr-4 flex flex-wrap gap-1.5 sm:ml-12">
            {filenameIds.map(i => <button type="button" key={i} aria-pressed={selectedFiles[i]} aria-label={t('jamSetup.includeFile', { name: files[i] })} onClick={() => toggleFile(i)}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${selectedFiles[i] ? 'border-violet-500/35 bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'bg-background text-muted-foreground hover:text-foreground'}`}>
              {selectedFiles[i] ? <Check size={12} /> : <Paperclip size={12} />}<span className="truncate">{files[i]}</span>{!selectedFiles[i] && <Plus size={11} />}</button>)}
          </div>}
        </article>;
      })}
      {!visible.length && <div className="grid justify-items-center gap-2 px-6 py-10 text-center">
        <MessagesSquare className="size-5 text-muted-foreground" />
        <p className="text-sm font-medium">{!messages.length ? t('jamSetup.noMessages') : scope === 'selected' && !selected.some(Boolean) ? t('jamSetup.noSelectedMessages') : t('jamSetup.noMatchingExchanges')}</p>
        {hasFilter && <Button type="button" variant="outline" size="sm" onClick={resetFilters}>{t('jamSetup.showAllExchanges')}</Button>}
      </div>}
    </div>
  </section>;
}
