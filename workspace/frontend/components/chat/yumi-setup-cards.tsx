'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, ExternalLink } from 'lucide-react';
import type { DeviceSetupMethod } from '@/components/layout/layout-context';
import { useLayout } from '@/components/layout/layout-context';
import { OnboardingPairingPanel } from '@/components/connect/onboarding-pairing-panel';
import { HostedAgentsSection } from '@/components/connect/hosted-agents-section';
import { WorkspaceAgentSetup } from '@/components/connect/workspace-agent-setup';
import { MarketLogo } from '@/components/agents/agent-setup';
import { agentDisplayName } from '@/components/agents/agent-display-name';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useRetryingLoad } from '@/hooks/use-retrying-load';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { AgentCatalogEntry, CloudAgentProvider, PairingCode, WorkspaceNode } from '@/lib/types';
import { useWorkspace } from '@/lib/workspace-context';

/**
 * Setup steps Yumi attaches to a reply (`metadata.yumi_cards`, see the
 * backend's yumi.SETUP_CARDS), so a new user can finish onboarding without
 * leaving the conversation: pair a device, add an agent on it (the form's
 * sign-in step included), sign an existing agent in, or add a hosted agent.
 */
export type YumiSetupCard =
  | { type: 'pair_device'; method: DeviceSetupMethod; code: string; expires_at: string }
  | { type: 'add_agent'; node_id: string; node_name?: string | null }
  | { type: 'agent_sign_in'; agent_name: string }
  | { type: 'cloud_agent' };

const METHODS: DeviceSetupMethod[] = ['desktop', 'terminal', 'agent'];
const EMPTY_CATALOG: AgentCatalogEntry[] = [];
const EMPTY_PROVIDERS: CloudAgentProvider[] = [];
const NODE_POLL_MS = 4000;
const PAIRING_POLL_MS = 3000;

/** The well-formed cards in a message's metadata; anything else is ignored. */
export function yumiSetupCards(metadata: Record<string, unknown> | undefined): YumiSetupCard[] {
  const raw = metadata?.yumi_cards;
  if (!Array.isArray(raw)) return [];
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : null;
  return raw.flatMap((card): YumiSetupCard[] => {
    if (!card || typeof card !== 'object') return [];
    const c = card as Record<string, unknown>;
    if (c.type === 'pair_device' && text(c.code) && text(c.expires_at)) {
      const method = METHODS.includes(c.method as DeviceSetupMethod) ? c.method as DeviceSetupMethod : 'desktop';
      return [{ type: 'pair_device', method, code: c.code as string, expires_at: c.expires_at as string }];
    }
    if (c.type === 'add_agent' && text(c.node_id)) return [{ type: 'add_agent', node_id: c.node_id as string, node_name: text(c.node_name) }];
    if (c.type === 'agent_sign_in' && text(c.agent_name)) return [{ type: 'agent_sign_in', agent_name: c.agent_name as string }];
    if (c.type === 'cloud_agent') return [{ type: 'cloud_agent' }];
    return [];
  });
}

export function YumiSetupCards({ cards }: { cards: YumiSetupCard[] }) {
  if (!cards.length) return null;
  return (
    <div className="mt-3 flex flex-col gap-3">
      {cards.map((card, index) => (
        <div key={`${card.type}-${index}`}>
          {card.type === 'pair_device' && <PairDeviceCard card={card} />}
          {card.type === 'add_agent' && <AddAgentCard nodeId={card.node_id} />}
          {card.type === 'agent_sign_in' && <AgentSignInCard agentName={card.agent_name} />}
          {card.type === 'cloud_agent' && <CloudAgentCard />}
        </div>
      ))}
    </div>
  );
}

/** The workspace's devices, refreshed while a card is waiting on them. */
function useNodes(poll: boolean) {
  const [nodes, setNodes] = useState<WorkspaceNode[] | null>(null);
  const refresh = useCallback(() => {
    workspaceApi.listNodes().then(setNodes).catch(() => {});
  }, []);
  useEffect(() => {
    refresh();
    if (!poll) return;
    const id = setInterval(refresh, NODE_POLL_MS);
    return () => clearInterval(id);
  }, [poll, refresh]);
  return { nodes, refresh };
}

function Done({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm font-medium" role="status">
      <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

function Waiting({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm text-muted-foreground" role="status">
      <Spinner aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

function CardFrame({ children }: { children: React.ReactNode }) {
  return <section className="flex flex-col gap-3 rounded-2xl border border-border/80 bg-background p-4 shadow-sm">{children}</section>;
}

/** Opens a thread with the agent once it is online, the last onboarding step. */
function StartThreadButton({ agentName }: { agentName: string }) {
  const t = useT();
  const { requestFirstThread } = useWorkspace();
  const { openView, openMobileDetail } = useLayout();
  const [asked, setAsked] = useState(false);
  return (
    <Button size="sm" className="self-start" disabled={asked} onClick={() => {
      setAsked(true);
      requestFirstThread(agentName, () => { openView('threads'); openMobileDetail(); });
    }}>
      {t('yumiCards.startThread', { agent: agentName })}
    </Button>
  );
}

function PairDeviceCard({ card }: { card: Extract<YumiSetupCard, { type: 'pair_device' }> }) {
  const t = useT();
  const [pairing, setPairing] = useState<PairingCode>({ code: card.code, expiresAt: card.expires_at, expiresInSeconds: 0 });
  // unknown: not asked yet. mine: waiting for a device. gone: not this person's
  // code, or the status can't be read, so the card stops asking.
  const [status, setStatus] = useState<'unknown' | 'waiting' | 'redeemed' | 'gone'>('unknown');
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [redeemedAt, setRedeemedAt] = useState<string | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [now, setNow] = useState(Date.now);
  const expired = new Date(pairing.expiresAt).getTime() <= now;

  useEffect(() => {
    if (status === 'redeemed' || status === 'gone') return;
    let cancelled = false;
    const check = () => {
      setNow(Date.now());
      workspaceApi.getPairingCodeStatus(pairing.code).then((res) => {
        if (cancelled) return;
        if (res.redeemed) { setNodeId(res.nodeId); setRedeemedAt(res.redeemedAt ?? null); setStatus('redeemed'); return; }
        setStatus('waiting');
      }).catch(() => { if (!cancelled) setStatus('gone'); });
    };
    check();
    if (expired) return () => { cancelled = true; };
    const id = setInterval(check, PAIRING_POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [pairing.code, status, expired]);

  const regenerate = async () => {
    setRegenerating(true);
    try {
      const next = await workspaceApi.createPairingCode();
      setPairing(next);
      setNow(Date.now());
      setStatus('unknown');
    } catch {
      // The panel keeps offering a new code.
    } finally {
      setRegenerating(false);
    }
  };

  if (status === 'unknown') return null;
  if (status === 'gone') {
    return <p className="text-xs text-muted-foreground">{t('yumiCards.codeUnavailable')}</p>;
  }
  if (status === 'redeemed' && nodeId) {
    return card.method === 'agent' ? <AgentJoinProgress nodeId={nodeId} redeemedAt={redeemedAt} /> : <PairedDevice nodeId={nodeId} />;
  }
  // An expired code stays one line, so old cards don't crowd the conversation.
  if (expired) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>{t('yumiCards.codeExpired')}</span>
        <Button size="sm" variant="outline" onClick={() => void regenerate()} disabled={regenerating} aria-busy={regenerating}>
          {t('onboarding.newPairingCode')}
        </Button>
      </div>
    );
  }
  return (
    <OnboardingPairingPanel pairing={pairing} methodRequest={{ method: card.method }} stepLabel={t('yumiCards.pairStep')}
      onRegenerate={() => void regenerate()} regenerating={regenerating} />
  );
}

/** After pairing: the device is in, and adding its first agent follows right here. */
function PairedDevice({ nodeId }: { nodeId: string }) {
  const t = useT();
  const { nodes } = useNodes(false);
  const node = nodes?.find((n) => n.nodeId === nodeId);
  const [adding, setAdding] = useState<boolean | null>(null);
  // A device that already has agents (an old card, or a re-paired device) only
  // reports that it's connected; a fresh one goes straight to adding an agent.
  useEffect(() => {
    if (node && adding === null) setAdding(node.agents.length === 0);
  }, [node, adding]);
  if (!nodes) return null;
  return (
    <CardFrame>
      <Done>{t('yumiCards.deviceConnected', { device: node?.name || node?.hostname || t('yumiCards.yourDevice') })}</Done>
      {adding ? <AddAgentFlow nodeId={nodeId} /> : (
        <Button size="sm" variant="outline" className="self-start" onClick={() => setAdding(true)}>{t('yumiCards.addAgent')}</Button>
      )}
    </CardFrame>
  );
}

/**
 * "From your agent": the agent pairs its machine and joins by itself. The
 * device may already run other agents, so the one this join added is the one
 * that first joined the workspace after the code was redeemed (`joinedAt` is
 * set once, when an agent first joins, and a reconnect keeps it).
 */
function AgentJoinProgress({ nodeId, redeemedAt }: { nodeId: string; redeemedAt: string | null }) {
  const t = useT();
  const { agents } = useWorkspace();
  const [joined, setJoined] = useState<string | null>(null);
  const { nodes } = useNodes(!joined);
  const node = nodes?.find((n) => n.nodeId === nodeId);
  useEffect(() => {
    if (joined || !node) return;
    const since = redeemedAt ? Date.parse(redeemedAt) : NaN;
    const online = agents
      .filter((w) => w.status === 'online' && node.agents.some((a) => a.name === w.agentName))
      // A backend that doesn't say when the code was redeemed can't tell the
      // new agent apart; any online one on the device is the best guess.
      .filter((w) => Number.isNaN(since) || (w.joinedAt != null && Date.parse(w.joinedAt) >= since))
      .sort((a, b) => Date.parse(a.joinedAt ?? '') - Date.parse(b.joinedAt ?? ''))[0];
    if (online) setJoined(online.agentName);
  }, [node, agents, joined, redeemedAt]);
  return (
    <CardFrame>
      <Done>{t('yumiCards.deviceConnected', { device: node?.name || node?.hostname || t('yumiCards.yourDevice') })}</Done>
      {joined ? (
        <>
          <Done>{t('yumiCards.agentReady', { agent: joined })}</Done>
          <StartThreadButton agentName={joined} />
        </>
      ) : <Waiting>{t('yumiCards.agentJoining')}</Waiting>}
    </CardFrame>
  );
}

function AddAgentCard({ nodeId }: { nodeId: string }) {
  return <CardFrame><AddAgentFlow nodeId={nodeId} /></CardFrame>;
}

/**
 * Pick an agent type and add it on the device. The add form is the regular
 * one, so naming, the model and signing in (subscription, API key or later)
 * work as they do in Connect Agent.
 */
function AddAgentFlow({ nodeId }: { nodeId: string }) {
  const t = useT();
  const { agents } = useWorkspace();
  const catalogLoad = useRetryingLoad(() => workspaceApi.getAgentCatalog(), EMPTY_CATALOG);
  const { data: cloudProviders } = useRetryingLoad(() => workspaceApi.getCloudProviders(), EMPTY_PROVIDERS);
  const [step, setStep] = useState<{ kind: 'pick' } | { kind: 'form'; type?: string } | { kind: 'queued'; name: string }>({ kind: 'pick' });
  const { nodes, refresh } = useNodes(step.kind !== 'pick');
  const node = nodes?.find((n) => n.nodeId === nodeId);
  const featured = useMemo(() => catalogLoad.data
    .filter((entry) => entry.featured && !entry.builtin)
    .sort((a, b) => (a.order ?? 99) - (b.order ?? 99))
    .slice(0, 6), [catalogLoad.data]);

  if (!nodes) return <Waiting>{t('yumiCards.loading')}</Waiting>;
  if (!node) return <p className="text-sm text-muted-foreground">{t('yumiCards.deviceMissing')}</p>;

  if (step.kind === 'queued') {
    const ready = node.agents.find((a) => a.name === step.name)
      && agents.some((a) => a.agentName === step.name && a.status === 'online');
    return ready ? (
      <div className="flex flex-col gap-3">
        <Done>{t('yumiCards.agentReady', { agent: step.name })}</Done>
        <StartThreadButton agentName={step.name} />
      </div>
    ) : <Waiting>{t('yumiCards.agentInstalling', { agent: step.name, device: node.name })}</Waiting>;
  }

  if (step.kind === 'form') {
    return (
      <div className="max-h-[70dvh] overflow-y-auto rounded-xl border">
        <WorkspaceAgentSetup node={node} catalog={catalogLoad.data}
          catalogState={{ status: catalogLoad.status, retry: catalogLoad.retry }}
          cloudProviders={cloudProviders} initialType={step.type}
          onBack={() => setStep({ kind: 'pick' })} onChanged={refresh}
          onQueued={(agent) => setStep({ kind: 'queued', name: agent.name })} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{t('yumiCards.pickAgent', { device: node.name })}</h3>
      {catalogLoad.status === 'loading' && !featured.length ? <Waiting>{t('yumiCards.loading')}</Waiting> : (
        <div className="grid gap-2 sm:grid-cols-2">
          {featured.map((entry) => (
            <button key={entry.name} type="button" onClick={() => setStep({ kind: 'form', type: entry.name })}
              className="flex items-center gap-2 rounded-lg border px-3 py-2.5 text-left text-sm font-medium transition-colors hover:border-foreground/20 hover:bg-muted/50">
              <MarketLogo name={entry.name} size={18} className="shrink-0" />
              <span className="min-w-0 truncate">{agentDisplayName(entry)}</span>
            </button>
          ))}
        </div>
      )}
      <Button size="sm" variant="ghost" className="self-start text-muted-foreground" onClick={() => setStep({ kind: 'form' })}>
        {t('yumiCards.allAgentTypes')}
      </Button>
    </div>
  );
}

/** Sign an agent that is already on a device in to its provider. */
function AgentSignInCard({ agentName }: { agentName: string }) {
  const t = useT();
  const { nodes, refresh } = useNodes(false);
  const catalogLoad = useRetryingLoad(() => workspaceApi.getAgentCatalog(), EMPTY_CATALOG);
  const { data: cloudProviders } = useRetryingLoad(() => workspaceApi.getCloudProviders(), EMPTY_PROVIDERS);
  const [closed, setClosed] = useState(false);
  const node = nodes?.find((n) => n.agents.some((a) => a.name === agentName));
  const agent = node?.agents.find((a) => a.name === agentName);
  if (!nodes) return null;
  if (!node || !agent) return <p className="text-sm text-muted-foreground">{t('yumiCards.agentMissing', { agent: agentName })}</p>;
  if (closed) {
    return (
      <Button size="sm" variant="outline" onClick={() => setClosed(false)}>{t('yumiCards.signInAgain', { agent: agentName })}</Button>
    );
  }
  return (
    <div className="max-h-[70dvh] overflow-y-auto rounded-xl border">
      <WorkspaceAgentSetup key={agentName} node={node} catalog={catalogLoad.data}
        catalogState={{ status: catalogLoad.status, retry: catalogLoad.retry }}
        cloudProviders={cloudProviders} editAgent={agent}
        onBack={() => setClosed(true)} onChanged={refresh} />
    </div>
  );
}

/** Hosted agents need no device; a provider key setup stays in Connect Agent. */
function CloudAgentCard() {
  const t = useT();
  const { refreshWorkspace } = useWorkspace();
  const { openConnectSetup } = useLayout();
  return (
    <CardFrame>
      <HostedAgentsSection onChanged={() => void refreshWorkspace()} />
      <Button size="sm" variant="ghost" className="self-start text-muted-foreground" onClick={() => openConnectSetup('cloud')}>
        {t('yumiCards.ownApiKey')}
        <ExternalLink data-icon="inline-end" aria-hidden="true" />
      </Button>
    </CardFrame>
  );
}
