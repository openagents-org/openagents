'use client';

import { useEffect, useMemo, useState, useCallback } from 'react';
import { ChevronDown, Circle, Clock, Timer, X } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { Button } from '@/components/ui/button';
import { useWorkspace } from '@/lib/workspace-context';
import { workspaceApi } from '@/lib/api';
import type { TimerItem } from '@/lib/types';
import { useT } from '@/lib/i18n';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

/** Countdown to a timer's next fire. Units stay in the compact `12m` shorthand. */
function timeUntil(dateStr: string, nowLabel: string): string {
  const diff = new Date(dateStr).getTime() - Date.now();
  if (diff <= 0) return nowLabel;
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h`;
}

export function ThreadStatusBar({ channelName }: { channelName: string }) {
  const { todos, refreshTodos, currentUser } = useWorkspace();
  const t = useT();
  const [timers, setTimers] = useState<TimerItem[]>([]);

  const pollTimers = useCallback(async () => {
    try {
      const result = await workspaceApi.listTimers(channelName);
      setTimers(result.timers);
    } catch {}
  }, [channelName]);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      const result = await workspaceApi.listTimers(channelName).catch(() => null);
      if (!cancelled && result) setTimers(result.timers);
    };
    poll();
    const interval = setInterval(poll, 15000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [channelName]);

  const [, setTick] = useState(0);
  useEffect(() => {
    if (!timers.length) return;
    const interval = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(interval);
  }, [timers.length]);

  const channelTodos = useMemo(() =>
    todos.filter((t) => t.channelName === channelName && (t.status === 'pending' || t.status === 'in_progress')),
    [todos, channelName]
  );

  const pendingCount = channelTodos.filter((t) => t.status === 'pending').length;
  const inProgressCount = channelTodos.filter((t) => t.status === 'in_progress').length;
  const activeTimers = timers.filter((t) => t.status === 'active');

  const handleCancelTimer = useCallback(async (timerId: string) => {
    setTimers((prev) => prev.filter((t) => t.id !== timerId));
    try {
      await workspaceApi.cancelTimer(timerId);
    } catch {}
    pollTimers();
  }, [pollTimers]);

  const handleCancelTodos = useCallback(async () => {
    const agents = Array.from(new Set(channelTodos.map((t) => t.createdBy)));
    for (const source of agents) {
      try {
        await workspaceApi.cancelChannelTodos(channelName, source);
      } catch {}
    }
    refreshTodos();
  }, [channelTodos, channelName, refreshTodos]);

  const hasContent = pendingCount > 0 || inProgressCount > 0 || activeTimers.length > 0;
  // v1.1 M1 / permission model: the access control lives on this bar (the chat header is owned
  // elsewhere), so the bar also renders for a plain channel with nothing queued.
  if (!hasContent) return null;

  return (
    <div className="flex flex-col gap-0.5 px-1 py-1 text-xs text-muted-foreground">
      {/* v1.1 permission model: "Private · N people" / "Public" + owner, owner controls, Join */}

      {/* Todos and timers row */}
      {(inProgressCount > 0 || pendingCount > 0 || activeTimers.length > 0) && (
        <div className="flex flex-wrap items-center gap-2.5">
          {(inProgressCount > 0 || pendingCount > 0) && (
            <span className="flex items-center gap-1">
              {/* The count alone read as "still working" after an agent had
                  finished. It opens the items, and with nothing in progress it
                  says they are waiting rather than "pending". */}
              <Popover>
                <PopoverTrigger asChild>
                  <button type="button" data-testid="thread-todos-trigger" className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-muted hover:text-foreground">
                    {inProgressCount > 0 && (
                      <>
                        <Spinner className="size-3 text-foreground" />
                        <span>{t('threadStatus.inProgress', { count: inProgressCount })}</span>
                      </>
                    )}
                    {inProgressCount > 0 && pendingCount > 0 && <span className="text-muted-foreground/30">·</span>}
                    {pendingCount > 0 && (
                      <>
                        {inProgressCount > 0 ? <Circle className="size-3" /> : <Clock className="size-3" />}
                        <span>{t(inProgressCount > 0 ? 'threadStatus.pending' : 'threadStatus.waiting', { count: pendingCount })}</span>
                      </>
                    )}
                    <ChevronDown className="size-3" />
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-80 p-3 text-xs">
                  <p className="mb-2 font-medium text-foreground">{t('threadStatus.openTasks')}</p>
                  {inProgressCount === 0 && <p className="mb-2 text-muted-foreground">{t('threadStatus.waitingHint')}</p>}
                  <ul className="flex flex-col gap-2" data-testid="thread-todos-list">
                    {[...channelTodos].sort((a, b) => (a.status === b.status ? a.position - b.position : a.status === 'in_progress' ? -1 : 1)).map((todo) => {
                      const owner = todo.assignee?.trim();
                      const ownerLabel = !owner ? t('threadStatus.byAgent', { agent: todo.createdBy.replace(/^openagents:/, '') })
                        : owner === currentUser.id || owner === `human:${currentUser.id}` ? t('threadStatus.waitingOnYou')
                        : t('threadStatus.waitingOn', { who: owner.replace(/^(openagents|human):/, '') });
                      return (
                        <li key={todo.id} className="flex gap-2">
                          {todo.status === 'in_progress' ? <Spinner className="mt-0.5 size-3 shrink-0 text-foreground" /> : <Circle className="mt-0.5 size-3 shrink-0" />}
                          <span className="min-w-0">
                            <span className="block text-foreground">{todo.content}</span>
                            <span className="block text-muted-foreground">{todo.status === 'in_progress' ? t('threadStatus.working') : ownerLabel}</span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </PopoverContent>
              </Popover>
              <WithTooltip label={t('threadStatus.cancelAllTasks')}>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={handleCancelTodos}
                  aria-label={t('threadStatus.cancelAllTasks')}
                >
                  <X />
                </Button>
              </WithTooltip>
            </span>
          )}
          {activeTimers.map((timer) => (
            <span key={timer.id} className="flex items-center gap-1">
              <Timer className="size-3 text-warning" />
              <span>{timer.message.length > 30 ? timer.message.slice(0, 30) + '…' : timer.message}</span>
              <span className="font-mono text-warning tabular-nums">{timeUntil(timer.firesAt, t('threadStatus.now'))}</span>
              <WithTooltip label={t('threadStatus.cancelTimer')}>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => handleCancelTimer(timer.id)}
                  aria-label={t('threadStatus.cancelTimer')}
                >
                  <X />
                </Button>
              </WithTooltip>
            </span>
          ))}
        </div>
      )}

    </div>
  );
}
