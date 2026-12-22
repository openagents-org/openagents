'use client';

/**
 * Import past sessions: a person's own Claude Code, Codex, OpenCode or Hermes
 * sessions on one of their devices, brought in as private threads.
 *
 * The device lists its sessions (node command `list_local_sessions`, owner
 * only) and, for each one picked, reads it and uploads the conversation
 * (`import_local_session`) — the session never leaves the device until it is
 * picked. Each becomes a thread with the chosen agent in it; an agent of the
 * same tool on the same device continues the real session from a copy.
 */

import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { workspaceApi } from '@/lib/api';
import { useFormatters, useT } from '@/lib/i18n';
import { useWorkspace } from '@/lib/workspace-context';
import { useLayout } from '@/components/layout/layout-context';
import { threadFilterFor } from '@/lib/inbox';
import { useHiddenThreads } from '@/lib/hidden-threads';
import { isOwnedAgent } from '@/lib/sidebar-agents';
import type { NodeCommand, WorkspaceNode } from '@/lib/types';
import { Spinner } from '@/components/ui/spinner';

export const IMPORTABLE_TYPES = ['claude', 'codex', 'opencode', 'hermes'] as const;
export type ImportableType = typeof IMPORTABLE_TYPES[number];
export const IMPORT_TOOL_LABELS: Record<ImportableType, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', hermes: 'Hermes' };
const TOOL_LABELS = IMPORT_TOOL_LABELS;

export function isImportableType(type: string | null | undefined): type is ImportableType {
  return !!type && (IMPORTABLE_TYPES as readonly string[]).includes(type);
}

export interface LocalSession { id: string; type: string; title: string; cwd: string | null; updatedAt: string; messageCount: number | null }
/** What the device says the list can't show (older devices send nothing). */
export interface LocalSessionNotices { opencodeV2Sessions?: number }
type ImportedThread = { channel: string; channelStatus?: 'active' | 'archived'; existing?: boolean };
type Outcome =
  | { state: 'running' }
  | { state: 'pending'; commandId: string }
  | ({ state: 'done' } & ImportedThread)
  | { state: 'error'; message: string };

/** Wait for a device command to finish: up to ~2 minutes (the device picks it up within ~10 s). */
export async function waitForNodeCommand(nodeId: string, commandId: string, tries = 80): Promise<NodeCommand | null> {
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const c = await workspaceApi.getNodeCommand(nodeId, commandId).catch(() => null);
    if (c && (c.status === 'done' || c.status === 'error')) return c;
  }
  return null;
}

export function ImportSessionsDialog({ open, onOpenChange, node, type: initialType, agentName }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  node: WorkspaceNode;
  /** The tool to start on; defaults to the agent's type. */
  type?: ImportableType;
  /** The agent the threads go to by default. */
  agentName?: string;
}) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const { workspace, agents, sessions: threads, refreshAgents, setCurrentSessionId, currentUser } = useWorkspace();
  const { hidden } = useHiddenThreads(workspace?.workspaceId || '', currentUser.id);
  const { openView, openMobileDetail, threadFilter, setThreadFilter } = useLayout();
  const [type, setType] = useState<ImportableType>(initialType || 'claude');
  const [sessions, setSessions] = useState<LocalSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notices, setNotices] = useState<LocalSessionNotices>({});
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState<string>(agentName || '');
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [phase, setPhase] = useState<'idle' | 'importing' | 'refreshing'>('idle');
  const importing = phase === 'importing';
  const busy = phase !== 'idle';

  // One deadline per batch, even if discovery updates the workspace context.
  const refreshThreads = useEffectEvent(() => refreshAgents({ panels: false }));
  useEffect(() => {
    if (phase !== 'refreshing') return;
    if (!open) { setPhase('idle'); return; }
    let active = true;
    const finish = () => { if (active) setPhase('idle'); };
    const timer = setTimeout(finish, 5000);
    void refreshThreads().then(finish, finish);
    return () => { active = false; clearTimeout(timer); };
  }, [phase, open]);

  // The device's sessions for the chosen tool.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSessions(null); setError(null); setNotices({}); setPicked(new Set()); setOutcomes({});
    (async () => {
      try {
        const cmd = await workspaceApi.enqueueNodeCommand(node.nodeId, 'list_local_sessions', { type });
        const done = await waitForNodeCommand(node.nodeId, cmd.commandId, 40);
        if (cancelled) return;
        if (!done) { setError(t('importSessions.deviceSilent')); return; }
        if (!done.result?.ok) { setError(done.result?.message || t('importSessions.listFailed')); return; }
        const data = done.result.data as { sessions?: LocalSession[]; notices?: LocalSessionNotices } | undefined;
        // Older devices may list multiple files for one ID, newest first.
        const byId = new Map<string, LocalSession>();
        for (const session of data?.sessions || []) {
          if (!byId.has(session.id)) byId.set(session.id, session);
        }
        setNotices(data?.notices || {});
        setSessions([...byId.values()]);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : t('importSessions.listFailed'));
      }
    })();
    return () => { cancelled = true; };
  }, [open, type, node.nodeId, t]);

  // Who can continue them: only the person's own agents — a private session
  // given to someone else's agent would hand it the whole history. The
  // device's own agents of this tool come first; Claude Code and Codex ones
  // continue the real session.
  const choices = useMemo(() => {
    const local = new Set(node.agents.filter((a) => a.type === type).map((a) => a.name));
    const resumes = (name: string) => local.has(name) && (type === 'claude' || type === 'codex');
    return [...agents]
      .filter((a) => a.role !== 'removed' && isOwnedAgent(a, currentUser.id))
      .sort((a, b) => Number(local.has(b.agentName)) - Number(local.has(a.agentName)))
      .map((a) => ({ name: a.agentName, label: a.displayName || a.agentName, resumes: resumes(a.agentName) }));
  }, [agents, node.agents, type, currentUser.id]);
  useEffect(() => {
    if (target && !choices.some((c) => c.name === target)) setTarget('');
    else if (!target && choices.length) setTarget(choices[0].name);
  }, [choices, target]);

  // OpenCode 2.x sessions (the desktop app's) that import can't read yet.
  const v2Sessions = type === 'opencode' && sessions !== null && !error ? (notices.opencodeV2Sessions || 0) : 0;
  const visible = (sessions || []).filter((s) => `${s.title} ${s.cwd || ''}`.toLowerCase().includes(query.toLowerCase()));
  const toggle = (id: string) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const runImport = async () => {
    const ids = [...picked];
    setPhase('importing');
    const running = Object.fromEntries<Outcome>(ids.map((id) => [id, { state: 'running' }]));
    setOutcomes((prev) => ({ ...prev, ...running }));
    const results = await Promise.all(ids.map(async (id) => {
      let outcome: Outcome;
      try {
        const previous = outcomes[id];
        // A timeout only ends the wait in this dialog. The device can still finish the command.
        const { commandId } = previous?.state === 'pending'
          ? previous
          : await workspaceApi.enqueueNodeCommand(node.nodeId, 'import_local_session', { type, id, agent: target || null });
        const done = await waitForNodeCommand(node.nodeId, commandId);
        const data = done?.result?.data as Partial<ImportedThread> | undefined;
        if (!done) {
          outcome = { state: 'pending', commandId };
        } else if (done.result?.ok && data?.channel) {
          outcome = { state: 'done', channel: data.channel, channelStatus: data.channelStatus, existing: data.existing };
        } else {
          outcome = { state: 'error', message: done.result?.message || t('importSessions.importFailed') };
        }
      } catch (e) {
        outcome = { state: 'error', message: e instanceof Error ? e.message : t('importSessions.importFailed') };
      }
      setOutcomes((prev) => ({ ...prev, [id]: outcome }));
      return outcome.state;
    }));
    setPicked(new Set());
    setPhase(results.includes('done') ? 'refreshing' : 'idle');
  };

  const finished = Object.entries(outcomes).filter(([, o]) => o.state === 'done') as [string, Extract<Outcome, { state: 'done' }>][];
  const openThread = ({ channel, channelStatus }: ImportedThread) => {
    const thread = threads.find((s) => s.sessionId === channel);
    setThreadFilter(threadFilterFor({
      status: channelStatus ?? thread?.status ?? 'active',
      starred: thread?.starred ?? false,
      isChannel: thread?.isChannel,
    }, threadFilter, hidden.has(channel)));
    onOpenChange(false);
    setCurrentSessionId(channel);
    openView('threads');
    openMobileDetail();
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!importing) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('importSessions.title')}</DialogTitle>
          <DialogDescription>{t('importSessions.description', { device: node.name || node.hostname || '' })}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          <div className="flex gap-2">
            <Select value={type} onValueChange={(v) => setType(v as ImportableType)} disabled={busy}>
              <SelectTrigger aria-label={t('importSessions.tool')} className="h-9 w-40"><SelectValue /></SelectTrigger>
              <SelectContent>{IMPORTABLE_TYPES.map((ty) => <SelectItem key={ty} value={ty}>{TOOL_LABELS[ty]}</SelectItem>)}</SelectContent>
            </Select>
            <div className="relative flex-1">
              <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('importSessions.search')} aria-label={t('importSessions.search')} className="h-9 pl-8" />
            </div>
          </div>

          {v2Sessions > 0 && (
            <p className="rounded-md border bg-muted/30 p-2 text-xs text-muted-foreground" data-testid="import-sessions-notice">
              {t('importSessions.opencodeV2Unsupported', { count: v2Sessions })}
            </p>
          )}
          <div className="max-h-72 overflow-y-auto rounded-md border" data-testid="import-sessions-list">
            {error ? <p className="p-4 text-sm text-muted-foreground">{error}</p>
              : sessions === null ? <p className="flex items-center gap-2 p-4 text-sm text-muted-foreground"><Spinner aria-hidden="true" className="size-4" />{t('importSessions.loading')}</p>
              : visible.length === 0 ? <p className="p-4 text-sm text-muted-foreground">{t(v2Sessions > 0 && !query ? 'importSessions.emptyOpencodeV1' : 'importSessions.empty', { tool: TOOL_LABELS[type] })}</p>
              : visible.map((s) => {
                const o = outcomes[s.id];
                return (
                  <label key={s.id} className="flex cursor-pointer items-start gap-3 border-b px-3 py-2 last:border-b-0 hover:bg-muted/40">
                    <Checkbox checked={picked.has(s.id)} onCheckedChange={() => toggle(s.id)} disabled={busy || o?.state === 'done'} aria-label={s.title} className="mt-1" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{s.title}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {[s.cwd, typeof s.messageCount === 'number' ? t(s.messageCount === 1 ? 'importSessions.message' : 'importSessions.messages', { count: s.messageCount }) : null, timeAgo(s.updatedAt)].filter(Boolean).join(' · ')}
                      </span>
                      {o?.state === 'error' && <span className="block text-xs text-destructive">{o.message}</span>}
                      {o?.state === 'pending' && <span className="block text-xs text-muted-foreground">{t('importSessions.stillImporting')}</span>}
                    </span>
                    {o?.state === 'running' && <Spinner aria-hidden="true" className="mt-1 size-4 text-muted-foreground" />}
                    {o?.state === 'done' && <Check className="mt-1 size-4 text-emerald-600" />}
                  </label>
                );
              })}
          </div>

          <div className="flex items-center gap-2">
            <span className="shrink-0 text-xs text-muted-foreground">{t('importSessions.agent')}</span>
            <Select value={target} onValueChange={setTarget} disabled={busy}>
              <SelectTrigger aria-label={t('importSessions.agent')} className="h-9 min-w-0 flex-1"><SelectValue placeholder={t('importSessions.noAgent')} /></SelectTrigger>
              <SelectContent>
                {choices.map((c) => <SelectItem key={c.name} value={c.name}>{c.label}{c.resumes ? ` · ${t('importSessions.continues')}` : ''}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <p className="text-xs text-muted-foreground">
            {!choices.length ? t('importSessions.noOwnAgents') : choices.find((c) => c.name === target)?.resumes ? t('importSessions.resumeHint') : t('importSessions.contextHint')}
            {' '}{t('importSessions.privacyHint')}
          </p>

          {finished.length > 0 && (
            <div className="rounded-md border bg-muted/30 p-2 text-sm" data-testid="import-sessions-done">
              <p className="mb-1 text-xs text-muted-foreground">{t('importSessions.imported', { count: finished.length })}</p>
              {finished.map(([id, o]) => (
                <Button key={id} type="button" variant="link" size="xs" disabled={busy} className="h-auto w-full justify-start px-0" onClick={() => openThread(o)}>
                  <span className="truncate">{(sessions || []).find((s) => s.id === id)?.title || id}</span>
                  {o.existing && <span className="shrink-0 text-muted-foreground">{t('importSessions.alreadyImported')}</span>}
                </Button>
              ))}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={importing}>{t('common.close')}</Button>
          <Button onClick={() => void runImport()} disabled={busy || picked.size === 0 || !!error || !target} data-testid="import-sessions-submit">
            {importing ? <Spinner aria-hidden="true" className="size-4" /> : null}
            {t('importSessions.import', { count: picked.size })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
