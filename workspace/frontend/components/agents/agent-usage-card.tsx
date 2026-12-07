'use client';
/**
 * The agent profile's usage: what this workspace recorded of the agent's work
 * (replies and threads over 7 and 30 days, with when it was counted), and its
 * provider quota — which no agent reports to the workspace, so it reads "Not
 * provided", with a link to the provider's own usage page where one is known.
 * Zero is a count; "not provided" is unknown. They never share a look.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useAgentHealth, type AgentHealth } from '@/lib/agent-health-store';
import { workspaceApi, type AgentUsage } from '@/lib/api';
import { useFormatters, useT } from '@/lib/i18n';
import type { WorkspaceAgent } from '@/lib/types';

/**
 * The provider's page for the account an agent runs on, when that is certain:
 * a known type on its CLI's default endpoint. A relay or a custom endpoint
 * bills elsewhere, so no link is better than the wrong one.
 */
export function providerUsageLink(device: Pick<AgentHealth, 'type' | 'authMode' | 'baseUrlHost'> | undefined): { url: string; provider: string } | null {
  if (!device || device.baseUrlHost) return null;
  const login = device.authMode === 'cli_login';
  switch (device.type) {
    case 'claude': return login
      ? { url: 'https://claude.ai/settings/usage', provider: 'Claude' }
      : { url: 'https://console.anthropic.com/settings/usage', provider: 'Anthropic Console' };
    case 'codex': return login
      ? { url: 'https://chatgpt.com/codex/settings/usage', provider: 'ChatGPT' }
      : { url: 'https://platform.openai.com/usage', provider: 'OpenAI Platform' };
    case 'deepseek': return { url: 'https://platform.deepseek.com/usage', provider: 'DeepSeek' };
    default: return null;
  }
}

export function AgentUsageCard({ agent }: { agent: WorkspaceAgent }) {
  const t = useT();
  const { timeAgo } = useFormatters();
  const device = useAgentHealth().get(agent.agentName);
  const [usage, setUsage] = useState<AgentUsage | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);

  // Only the newest request may answer: switching profiles fast, an older
  // agent's late reply would otherwise land on the newer agent's card.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    setLoading(true); setFailed(false);
    try {
      const data = await workspaceApi.getAgentUsage(agent.agentName);
      if (request === latest.current) setUsage(data);
    } catch { if (request === latest.current) setFailed(true); }
    finally { if (request === latest.current) setLoading(false); }
  }, [agent.agentName]);
  useEffect(() => { setUsage(null); void load(); }, [load]);

  const link = providerUsageLink(device);

  return (
    <section className="space-y-2 py-4" aria-label={t('agentUsage.section')}>
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 flex-1 text-sm font-medium">{t('agentUsage.section')}</h4>
        <Button variant="ghost" size="icon-xs" aria-label={t('agentUsage.refresh')} disabled={loading} onClick={() => void load()}>
          {loading ? <Spinner /> : <RefreshCw />}
        </Button>
      </div>

      <div className="space-y-1">
        <p className="text-xs font-medium text-foreground/80">{t('agentUsage.recorded')}</p>
        {failed ? (
          <p role="alert" className="text-xs text-destructive">{t('agentUsage.loadFailed')}</p>
        ) : !usage ? (
          <p className="text-xs text-muted-foreground">{t('common.loading')}</p>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-2">
              {usage.windows.map((w) => (
                <div key={w.days} className="rounded-md border px-2.5 py-1.5">
                  <dt className="text-xs text-muted-foreground">{t('agentUsage.window', { days: w.days })}</dt>
                  <dd className="text-sm font-medium tabular-nums">{t('agentUsage.replies', { count: w.replies })}</dd>
                  <dd className="text-xs text-muted-foreground tabular-nums">{t('agentUsage.threads', { count: w.threads })}</dd>
                </div>
              ))}
            </dl>
            <p className="text-xs text-muted-foreground">{t('agentUsage.countedAt', { time: timeAgo(usage.generated_at) })}</p>
          </>
        )}
      </div>

      <div className="space-y-1">
        <p className="text-xs font-medium text-foreground/80">{t('agentUsage.quota')}</p>
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground/70">{t('agentUsage.notProvided')}</span>
          {' · '}{t('agentUsage.quotaHint')}
        </p>
        {link && (
          <Button variant="link" size="xs" className="h-auto px-0" asChild>
            <a href={link.url} target="_blank" rel="noreferrer">
              {t('agentUsage.openProvider', { provider: link.provider })}<ArrowUpRight data-icon="inline-end" />
            </a>
          </Button>
        )}
      </div>
    </section>
  );
}
