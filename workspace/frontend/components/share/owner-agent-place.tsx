'use client';

import { useCallback, useEffect, useState } from 'react';
import { BookOpen, ChevronRight, Cloud, Laptop, Plug } from 'lucide-react';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { fetchJamAgentPlace, fetchJamKnowledge, moveJamAgent, saveJamKnowledge, type JamAgentPlace, type JamCredentials, type JamKnowledge, restoreJamKnowledge } from '@/lib/jam-api';
import { OwnerKnowledgeDialog } from './owner-knowledge-dialog';
import { useT } from '@/lib/i18n';

export interface AgentPlaceClient {
  load: () => Promise<JamAgentPlace>;
  move: (to: 'cloud' | 'local') => Promise<JamAgentPlace>;
  /** The saved knowledge summary: read and edit (absent on a client that can't). */
  loadKnowledge?: () => Promise<JamKnowledge>;
  saveKnowledge?: (knowledge: string) => Promise<JamKnowledge>;
  restoreKnowledge?: () => Promise<JamKnowledge>;
}

export function agentPlaceClient(creds: JamCredentials): AgentPlaceClient {
  return {
    load: () => fetchJamAgentPlace(creds), move: (to) => moveJamAgent(creds, to),
    loadKnowledge: () => fetchJamKnowledge(creds), saveKnowledge: (knowledge) => saveJamKnowledge(creds, knowledge),
    restoreKnowledge: () => restoreJamKnowledge(creds),
  };
}

// The same row as the Sharing card below it, so the two read as one sidebar.
const actionRow = 'flex min-h-7 w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-sidebar-accent focus-visible:bg-sidebar-accent focus-visible:outline-none max-lg:min-h-10 max-lg:text-sm [&_svg]:size-3.5 [&_svg]:shrink-0';

/**
 * Where the jam's one agent runs, for its owner: on their computer or as a cloud copy, with
 * the button that switches. Moving to the cloud needs nothing from the computer (the knowledge
 * summary was saved at setup); moving back shows what changes before it happens.
 */
export function OwnerAgentPlace({ client, agentName, onMoved, onConnect, sealedFrom }: { client: AgentPlaceClient | null; agentName: string; onMoved?: () => void;
  /** This jam is a fork: the agent's knowledge stays with the original owner (their name), so it can't be opened or moved here. */
  sealedFrom?: string;
  /** Opens "Connect agent" (one sentence with a pairing code): offered for a local agent, and shown right after moving back. */
  onConnect?: () => void }) {
  const t = useT();
  const [place, setPlace] = useState<JamAgentPlace | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);

  const load = useCallback(() => {
    if (!client) return;
    client.load().then(setPlace).catch(() => { /* the block stays hidden; the jam works without it */ });
  }, [client]);
  useEffect(load, [load]);

  if (!client || !place) return null;
  const cloud = place.mode === 'cloud';
  // A server that can't run cloud copies has nothing to offer for a local agent but connecting it.
  const canEditKnowledge = !!place.saved && !!client.loadKnowledge && !!client.saveKnowledge;
  if (!cloud && !place.available && !onConnect && !canEditKnowledge) return null;
  const to = cloud ? 'local' : 'cloud';
  // Back to the owner's computer with a pairing code: the jam switches when the agent there connects.
  const handBack = cloud && !!onConnect;

  const move = async () => {
    setBusy(true); setError(null);
    try {
      const next = await client.move(to);
      setPlace(next);
      setAsking(false);
      onMoved?.();
      // Back on the owner's computer: it has to be connected from there, so show how at once.
      if (next.mode === 'local') onConnect?.();
    } catch (e) {
      setError((e instanceof GuestThreadError && e.message) || t('jamPlace.moveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-xl border bg-background/70 p-2 text-xs shadow-xs" data-owner-agent-place={place.mode}>
      <div className="flex items-center gap-2.5 px-1">
        <AgentAvatar name={agentName || 'agent'} size={28} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium" title={agentName}>{agentName}</span>
          <span className="flex items-center gap-1 text-muted-foreground">
            {cloud ? <Cloud className="size-3 shrink-0" aria-hidden="true" /> : <Laptop className="size-3 shrink-0" aria-hidden="true" />}
            <span className="truncate">{t(cloud ? 'jamPlace.runsInCloud' : 'jamPlace.runsOnComputer', { agent: agentName })}</span>
          </span>
        </span>
      </div>
      {sealedFrom !== undefined ? (
        <p className="px-1 text-muted-foreground" data-owner-agent-sealed="">
          {sealedFrom && <span className="font-medium text-foreground">{t('jamFork.forkedFrom', { owner: sealedFrom })}. </span>}{t('jamFork.sealed')}
        </p>
      ) : !asking ? (
        <ul className="flex flex-col border-t pt-1">
          {!cloud && onConnect && (
            <li><button type="button" className={actionRow} onClick={onConnect} data-owner-agent-connect="">
              <Plug className="text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{t('jamConnect.connectAgent')}</span><ChevronRight className="text-muted-foreground/60" />
            </button></li>
          )}
          {(cloud || place.available) && (
            <li><button type="button" className={actionRow} onClick={() => { setAsking(true); setError(null); }} data-owner-agent-move={to}>
              {cloud ? <Laptop className="text-muted-foreground" /> : <Cloud className="text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate">{t(cloud ? 'jamPlace.moveToComputer' : 'jamPlace.moveToCloud')}</span><ChevronRight className="text-muted-foreground/60" />
            </button></li>
          )}
          {canEditKnowledge && (
            <li><button type="button" className={actionRow} onClick={() => setKnowledgeOpen(true)} data-owner-agent-knowledge-open="">
              <BookOpen className="text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{t('jamKnowledge.open')}</span><ChevronRight className="text-muted-foreground/60" />
            </button></li>
          )}
        </ul>
      ) : (
        <div className="flex flex-col gap-1.5 rounded-lg bg-muted/40 px-2 py-1.5" role="alertdialog" aria-label={t(cloud ? 'jamPlace.moveToComputer' : 'jamPlace.moveToCloud')} data-owner-agent-confirm={to}>
          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
            {(cloud
              ? ['jamPlace.toComputer1', 'jamPlace.toComputer2', 'jamPlace.toComputer3'] as const
              : ['jamPlace.toCloud1', 'jamPlace.toCloud2', 'jamPlace.toCloud3'] as const
            ).map((key) => <li key={key}>{t(key, { agent: agentName })}</li>)}
            {!cloud && <li data-owner-agent-knowledge={place.hasKnowledge ? 'saved' : 'none'}>{t(place.hasKnowledge ? 'jamPlace.toCloudKnowledge' : 'jamPlace.toCloudNoKnowledge', { agent: agentName })}</li>}
            {handBack && <li data-owner-agent-no-gap="">{t('jamPlace.toComputerNoGap', { agent: agentName })}</li>}
          </ul>
          <div className="flex flex-wrap gap-1.5">
            {handBack ? (
              // Connecting first: the copy keeps answering until the agent on this computer takes over.
              <Button size="xs" disabled={busy} onClick={() => { setAsking(false); onConnect?.(); }} data-owner-agent-connect-first="">
                <Plug data-icon="inline-start" />{t('jamPlace.connectFirst')}
              </Button>
            ) : (
              <Button size="xs" disabled={busy} onClick={() => void move()} data-owner-agent-confirm-move="">
                {busy && <Spinner data-icon="inline-start" />}{t(cloud ? 'jamPlace.confirmToComputer' : 'jamPlace.confirmToCloud')}
              </Button>
            )}
            <Button size="xs" variant="outline" className="bg-background" disabled={busy} onClick={() => setAsking(false)}>{t('common.cancel')}</Button>
          </div>
          {handBack && (
            <Button variant="link" size="xs" className="h-auto self-start px-0 text-xs text-muted-foreground" disabled={busy} onClick={() => void move()} data-owner-agent-confirm-move="">
              {busy && <Spinner data-icon="inline-start" />}{t('jamPlace.switchNow')}
            </Button>
          )}
        </div>
      )}
      {error && <p role="alert" className="px-1 text-destructive" data-owner-agent-place-error="">{error}</p>}
      {canEditKnowledge && sealedFrom === undefined && (
        <OwnerKnowledgeDialog open={knowledgeOpen} onOpenChange={setKnowledgeOpen} agentName={agentName}
          load={client.loadKnowledge!} save={client.saveKnowledge!} restore={client.restoreKnowledge}
          onSaved={(saved) => { setPlace((prev) => (prev ? { ...prev, hasKnowledge: !!saved.knowledge.trim() } : prev)); onMoved?.(); }} />
      )}
    </div>
  );
}
