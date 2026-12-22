'use client';

import { useCallback, useEffect, useState } from 'react';
import { Plus, Settings2, Trash2, Unplug } from 'lucide-react';
import { toast } from 'sonner';
import { workspaceApi } from '@/lib/api';
import { useFormatters, useT } from '@/lib/i18n';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { useConfirm } from '@/components/ui/dialogs-provider';
import { AgentIcon } from '@/components/icons/agent-icons';
import { destructiveIconClass } from '@/lib/destructive-icon';
import { cn } from '@/lib/utils';
import { externalAgentStatus, externalAppIcon, externalAppLabel } from '@/lib/external-agents';
import type { ExternalAgent } from '@/lib/types';
import { ExternalAgentDialog } from './external-agent-dialog';

/**
 * Agents that live in another app: the assistant someone already uses in
 * ChatGPT, Grok, Claude or Meta AI joins this workspace over MCP, under its
 * own name. It runs in that app, so each row says when it will answer.
 */
export function ExternalAgentsSection({ onChanged }: { onChanged: () => void }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const confirm = useConfirm();
  const [agents, setAgents] = useState<ExternalAgent[]>([]);
  const [dialog, setDialog] = useState<{ agent: ExternalAgent | null } | null>(null);

  const load = useCallback(() => {
    workspaceApi.listExternalAgents().then(setAgents).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const changed = useCallback(() => { load(); onChanged(); }, [load, onChanged]);

  const remove = async (agent: ExternalAgent) => {
    const ok = await confirm({
      title: t('connect.remove'),
      description: t('connect.externalRemoveConfirm', { name: agent.displayName }),
      confirmText: t('connect.remove'),
      destructive: true,
    });
    if (!ok) return;
    try {
      await workspaceApi.removeMember(agent.agentName);
      toast.success(t('connect.externalRemoved', { name: agent.displayName }));
      changed();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t('connect.cloudAgentRemoveFailed'));
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader className="flex items-start gap-4">
          <span className="flex size-12 shrink-0 items-center justify-center rounded-xl border bg-muted/50"><Unplug className="size-5" /></span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <CardTitle className="flex flex-wrap items-center gap-2.5 text-lg">
              {t('connect.externalTitle')}
              <Badge variant="outline">MCP</Badge>
            </CardTitle>
            <CardDescription className="leading-relaxed">{t('connect.externalDescription')}</CardDescription>
          </div>
        </CardHeader>
        <CardFooter>
          <Button variant="outline" className="w-full" onClick={() => setDialog({ agent: null })}>
            <Plus data-icon="inline-start" />{t('connect.externalConnect')}
          </Button>
        </CardFooter>
      </Card>

      {agents.length > 0 && (
        <ItemGroup className="gap-2">
          {agents.map((agent) => {
            const status = externalAgentStatus(agent);
            const app = externalAppLabel(agent.app) ?? t('connect.externalOtherApp');
            return (
              <Item key={agent.agentName} variant="outline" size="sm" role="listitem">
                <ItemMedia><AgentIcon name={externalAppIcon(agent.app)} size={28} /></ItemMedia>
                <ItemContent className="min-w-0">
                  <ItemTitle className="w-full truncate">{agent.displayName}</ItemTitle>
                  <ItemDescription className="truncate text-xs">
                    <span className="font-mono">@{agent.agentName}</span>{' · '}{app}{' · '}
                    <span className={cn(status.tone === 'success' && 'text-success')}>
                      {t(status.key, status.lastSeenAt ? { ago: timeAgo(status.lastSeenAt) } : undefined)}
                    </span>
                    {!!agent.pending && <>{' · '}{t('connect.externalPending', { count: agent.pending })}</>}
                  </ItemDescription>
                  {agent.mine && agent.lastDeliveryError && (
                    <p className="truncate text-xs text-destructive">{t('connect.externalWakeFailed', { error: agent.lastDeliveryError })}</p>
                  )}
                </ItemContent>
                {agent.mine && (
                  <ItemActions>
                    {agent.linked ? (
                      <WithTooltip label={t('connect.externalManage')}>
                        <Button variant="ghost" size="icon-xs" aria-label={t('connect.externalManage')} onClick={() => setDialog({ agent })}><Settings2 /></Button>
                      </WithTooltip>
                    ) : (
                      <Button variant="outline" size="sm" onClick={() => setDialog({ agent })}>{t('connect.externalFinishSetup')}</Button>
                    )}
                    <WithTooltip label={t('connect.remove')}>
                      <Button variant="ghost" size="icon-xs" className={destructiveIconClass} aria-label={t('connect.remove')} onClick={() => remove(agent)}><Trash2 /></Button>
                    </WithTooltip>
                  </ItemActions>
                )}
              </Item>
            );
          })}
        </ItemGroup>
      )}

      {dialog !== null && (
        <ExternalAgentDialog
          open
          agent={dialog.agent}
          onOpenChange={(open) => { if (!open) { setDialog(null); load(); } }}
          onChanged={changed}
        />
      )}
    </div>
  );
}
