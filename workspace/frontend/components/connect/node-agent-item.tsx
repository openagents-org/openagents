'use client';
import { History, Pencil, RotateCcw, Trash2, X } from 'lucide-react';
import { AgentIcon } from '@/components/icons/agent-icons';
import { AgentSharingButton } from '@/components/sharing/agent-sharing-button';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Item, ItemActions, ItemContent, ItemDescription, ItemFooter, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { useT } from '@/lib/i18n';
import type { NodeAgent } from '@/lib/types';
import { cn } from '@/lib/utils';
import { destructiveIconClass } from '@/lib/destructive-icon';
import { ExpandableError } from './expandable-error';
import type { AgentToggle } from './use-agent-toggles';
import { useAgentHealth } from '@/lib/agent-health-store';
import { probeFailed } from '@/lib/collab';

/**
 * One agent on a device: who it is and its state, the model it runs, a failing
 * check if it has one, then Start/Stop (or Restart), Edit, Share and Remove.
 */
export function NodeAgentItem({
  agent: a,
  online,
  busy,
  toggling,
  statusLabel,
  onToggle,
  onEdit,
  onRemove,
  onImport,
}: {
  agent: NodeAgent;
  online: boolean;
  busy: boolean;
  /** The Start/Stop/Restart in flight for this agent, if any. */
  toggling?: AgentToggle;
  statusLabel: string;
  onToggle: (action: AgentToggle['action']) => void;
  onEdit: () => void;
  onRemove: () => void;
  /** Its tool keeps local sessions and the device is yours: bring them in. */
  onImport?: () => void;
}) {
  const t = useT();
  const running = a.status === 'running';
  const checking = !!useAgentHealth().get(a.name)?.checking;
  // Running is not yet usable: the step after "starting" is the health check,
  // so a running agent reads checking, available, needs attention or (no check
  // has passed yet) not verified.
  const health = online && running
    ? checking ? 'checking' : probeFailed(a.probe) ? 'failed' : a.probe?.ok === true ? 'passed' : 'unverified'
    : null;
  const tone = health === 'passed' ? 'success'
    : health === 'failed' || (online && a.status === 'error') ? 'destructive'
    : health === 'checking' ? 'info' : 'secondary';
  const label = health === 'checking' ? t('collab.checking')
    : health === 'failed' ? t('connect.nodeAgentNeedsAttention')
    : health === 'passed' ? t('collab.online')
    : health === 'unverified' ? t('collab.unverified') : statusLabel;

  return (
    <Item variant="outline" size="sm" role="listitem" className="bg-background">
      <ItemMedia>
        <AgentIcon name={a.type} size={32} />
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0.5">
        <ItemTitle className="max-w-full">
          <Button variant="link" disabled={busy} onClick={onEdit} className="h-auto max-w-full justify-start p-0 text-foreground">
            <span className="truncate">{a.displayName || `@${a.name}`}</span>
          </Button>
        </ItemTitle>
        <ItemDescription className="truncate text-xs">
          {a.displayName ? `@${a.name} · ${a.type}` : a.type}
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <Badge variant={tone} title={health ? statusLabel : undefined}>
          {health === 'checking' ? <Spinner data-icon="inline-start" /> : (
            <span className={cn('size-1.5 rounded-full', tone === 'success' ? 'bg-success' : tone === 'destructive' ? 'bg-destructive' : 'bg-muted-foreground/60')} />
          )}
          {label}
        </Badge>
      </ItemActions>

      <ItemFooter className="flex-col items-stretch gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground/70">{t('connect.nodeModelDefault')}:</span>
          <span className="truncate font-mono">{a.model || t('connect.nodeModelAutoShort')}</span>
          {/* Sign-in or key: two agents of one type on one device can run on
              either, and nothing else here says which. */}
          {a.authMode && (
            <Badge variant="secondary" data-testid="node-agent-auth" className="font-normal">
              {t(a.authMode === 'api_key' ? 'connect.agentAuthApiKey' : 'connect.agentAuthCliLogin')}
            </Badge>
          )}
        </div>

        {/* A failing smoke test — the agent will likely not answer. */}
        {a.probe && a.probe.ok === false && a.probe.code !== 'static_only' && (
          <div className="flex items-start gap-1.5 text-xs text-destructive">
            <X className="mt-px size-3 shrink-0" />
            <ExpandableError message={a.probe.message || t('connect.smokeTestFailed')} />
          </div>
        )}

        <div className="flex items-center gap-1 border-t pt-2">
          {toggling ? (
            <Button size="sm" variant="ghost" disabled>
              <Spinner data-icon="inline-start" />
              {t(toggling.action === 'restart' ? 'connect.nodeRestarting'
                : toggling.action === 'stop_agent' ? 'connect.nodeStopping' : 'connect.nodeStarting')}
            </Button>
          ) : a.status === 'error' ? (
            <Button size="sm" variant="ghost" disabled={busy || !online} onClick={() => onToggle('restart')}>
              <RotateCcw data-icon="inline-start" />{t('connect.nodeRestart')}
            </Button>
          ) : running ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onToggle('stop_agent')}>
              {t('connect.nodeStop')}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onToggle('start_agent')}>
              {t('connect.nodeStart')}
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={busy} onClick={onEdit}>
            <Pencil data-icon="inline-start" />{t('connect.nodeEdit')}
          </Button>
          {onImport && (
            <WithTooltip label={t('importSessions.action')}><Button size="icon-sm" variant="ghost" disabled={busy || !online} onClick={onImport}
              aria-label={t('importSessions.action')} data-testid="node-agent-import">
              <History />
            </Button></WithTooltip>
          )}
          <AgentSharingButton agentName={a.name} />
          <WithTooltip label={t('connect.remove')}><Button
                size="icon-sm"
                variant="ghost"
                onClick={onRemove}
                disabled={busy}
                className={cn('ms-auto', destructiveIconClass)}
                aria-label={t('connect.remove')}
              >
                <Trash2 />
              </Button></WithTooltip>
        </div>
      </ItemFooter>
    </Item>
  );
}
