'use client';

import { ArrowRight, Bot, Cloud, Laptop, Server } from 'lucide-react';
import { useLayout } from '@/components/layout/layout-context';
import { useT } from '@/lib/i18n';
import { Item } from '@/components/ui/item';

export type YumiSetupChoice = 'desktop' | 'terminal' | 'agent' | 'cloud';

/**
 * The four ways to connect a first agent. With `onChoose` the pick is sent to
 * Yumi (as the choice's label, tagged `yumi_setup`), which answers with the
 * matching setup card in the conversation; without it the pick opens Connect Agent.
 */
export function YumiAgentLocation({ onChoose }: { onChoose?: (method: YumiSetupChoice, label: string) => void }) {
  const t = useT();
  const { openConnectSetup } = useLayout();
  return (
    <div className="@container mt-3">
      <h3 className="text-sm font-medium">{t('yumiOnboarding.question')}</h3>
      <div role="group" aria-label={t('yumiOnboarding.question')} className="mt-2 grid gap-2 @min-[24rem]:grid-cols-2">
        {([
          { method: 'desktop', icon: Laptop, title: 'yumiOnboarding.computer', hint: 'yumiOnboarding.computerHint' },
          { method: 'terminal', icon: Server, title: 'yumiOnboarding.remote', hint: 'yumiOnboarding.remoteHint' },
          { method: 'agent', icon: Bot, title: 'yumiOnboarding.existingAgent', hint: 'yumiOnboarding.existingAgentHint' },
          { method: 'cloud', icon: Cloud, title: 'yumiOnboarding.cloud', hint: 'yumiOnboarding.cloudHint' },
        ] as const).map(({ method, icon: Icon, title, hint }) => (
          <Item key={method} asChild variant="outline" className="items-start gap-2 p-3 text-left hover:border-foreground/20 hover:bg-muted/50">
            <button type="button" onClick={() => onChoose ? onChoose(method, t(title)) : openConnectSetup(method)}>
              {/* Item parts render block elements; spans keep the button's content valid. */}
              <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-sm font-medium">{t(title)}</span>
                <span className="text-xs leading-5 text-muted-foreground">{t(hint)}</span>
              </span>
              <ArrowRight aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground group-hover/item:text-foreground" />
            </button>
          </Item>
        ))}
      </div>
    </div>
  );
}
