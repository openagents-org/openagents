'use client';
/**
 * Hand a message already sent without an @ to one or more agents in the
 * thread: pick several, see who is picked, confirm once. Agents it already
 * went to are marked and cannot be picked twice; an agent that could not take
 * it stays picked with the reason, so Retry sends to just that one.
 */
import { useEffect, useRef, useState } from 'react';
import { Search, UserPlus } from 'lucide-react';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { setRoutingOverride, type RoutingOverride } from '@/lib/routing-overrides';
import type { WorkspaceMessage } from '@/lib/types';

interface Option { name: string; label: string }

export function AssignAgentsPicker({ message, assigned, addMore = false }: {
  message: WorkspaceMessage;
  /** Agents the message has already been handed to. */
  assigned: string[];
  /** The message already went to someone: the trigger reads "Add agents". */
  addMore?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Option[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  // A partial success is held back until the picker closes: applying it at
  // once re-renders the message as "sent to agents", which replaces this
  // picker — and the failures and Retry with it.
  const heldOverride = useRef<RoutingOverride | null>(null);
  const applyHeld = () => {
    if (heldOverride.current) setRoutingOverride(message.messageId, heldOverride.current);
    heldOverride.current = null;
  };

  useEffect(() => {
    if (!open) { setSearch(''); return; }
    let active = true;
    setOptions(null); setLoadError('');
    Promise.all([workspaceApi.getChannelParticipants(message.sessionId), workspaceApi.discover()])
      .then(([participants, discovery]) => {
        if (!active) return;
        const members = new Set(participants.agents.map(agent => agent.agent_name));
        setOptions(discovery.agents.filter(agent => !agent.builtin && agent.status === 'online')
          .map(agent => {
            const name = agent.address.replace(/^openagents:/, '');
            return { name, label: agent.display_name?.trim() || name };
          })
          .filter(agent => members.has(agent.name)));
      }).catch(e => { if (active) setLoadError(e instanceof Error ? e.message : String(e)); });
    return () => { active = false; };
  }, [open, message.sessionId]);

  const toggle = (name: string, on: boolean) => {
    setPicked(previous => on ? [...previous.filter(n => n !== name), name] : previous.filter(n => n !== name));
    setFailures(previous => { const next = { ...previous }; delete next[name]; return next; });
  };

  const submit = async () => {
    if (submitting.current || picked.length === 0) return;
    submitting.current = true; setBusy(true); setFailures({});
    try {
      const result = await workspaceApi.assignRoutingAgents(message.messageId, picked);
      const outcome = result.results || {};
      const failed = Object.fromEntries(Object.entries(outcome).filter(([, v]) => v !== 'assigned' && v !== 'already_assigned'));
      if (result.status === 'assigned') heldOverride.current = { status: result.status, agent: result.agent, agents: result.agents, assignment_event_ids: result.assignment_event_ids };
      // Who went through is done; who did not stays picked, with the reason, for Retry.
      setPicked(previous => previous.filter(name => name in failed));
      setFailures(failed);
      if (Object.keys(failed).length === 0) { setOpen(false); applyHeld(); }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      setFailures(Object.fromEntries(picked.map(name => [name, reason])));
    } finally {
      submitting.current = false; setBusy(false);
    }
  };

  const filtered = options?.filter(agent => `${agent.label} ${agent.name}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const labelOf = (name: string) => options?.find(o => o.name === name)?.label || name;
  const retrying = Object.keys(failures).length > 0;

  return (
    <Popover open={open} onOpenChange={next => { if (busy) return; setOpen(next); if (!next) applyHeld(); }}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs" disabled={busy} className="text-muted-foreground">
          {addMore && <UserPlus data-icon="inline-start" />}
          {addMore ? t('routing.addAgents') : t('routing.askAgent')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 max-w-[calc(100vw-2rem)] gap-0 overflow-hidden p-0" aria-label={t('routing.chooseAgents')}>
        <div className="border-b p-1.5">
          <InputGroup>
            <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
            <InputGroupInput type="search" value={search} onChange={e => setSearch(e.target.value)} aria-label={t('routing.searchAgents')}
              placeholder={t('routing.searchAgents')} className="text-xs md:text-xs" />
          </InputGroup>
        </div>
        <div role="group" aria-label={t('routing.chooseAgents')} className="no-scrollbar max-h-56 overflow-y-auto p-1">
          {!options && !loadError && <div role="status" className="flex items-center gap-2 px-3 py-5 text-xs text-muted-foreground"><Spinner className="size-3.5" />{t('common.loading')}</div>}
          {filtered?.map(agent => {
            const done = assigned.includes(agent.name);
            const id = `assign-${message.messageId}-${agent.name}`;
            return (
              <label key={agent.name} htmlFor={id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-xs hover:bg-muted has-disabled:cursor-default has-disabled:opacity-70">
                <Checkbox id={id} checked={done || picked.includes(agent.name)} disabled={done || busy} onCheckedChange={v => toggle(agent.name, v === true)} />
                <AgentAvatar name={agent.name} size={20} />
                <span className="min-w-0 flex-1 truncate">{agent.label}</span>
                {done && <Badge variant="secondary">{t('routing.alreadyAssigned')}</Badge>}
              </label>
            );
          })}
          {filtered?.length === 0 && <p className="px-3 py-5 text-center text-xs text-muted-foreground">{options?.length ? t('routing.noMatches') : t('routing.noOnlineAgents')}</p>}
        </div>
        {loadError && <p role="alert" className="border-t px-3 py-2 text-xs text-destructive">{loadError}</p>}
        {retrying && (
          <ul role="alert" className="flex flex-col gap-0.5 border-t px-3 py-2 text-xs text-destructive">
            {Object.entries(failures).map(([name, reason]) => <li key={name} className="wrap-break-word">{labelOf(name)}: {reason}</li>)}
          </ul>
        )}
        <div className="flex items-center gap-2 border-t p-2">
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={picked.map(labelOf).join(', ')}>
            {picked.length ? picked.map(labelOf).join(', ') : t('routing.pickAgentsHint')}
          </span>
          <Button size="xs" disabled={busy || picked.length === 0} onClick={() => void submit()}>
            {busy && <Spinner data-icon="inline-start" />}
            {retrying ? t('routing.retryAssign') : t('routing.sendToCount', { count: picked.length })}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
