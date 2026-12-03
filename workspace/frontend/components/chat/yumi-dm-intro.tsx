'use client';

import { MessageSquare } from 'lucide-react';
import { YumiAgentLocation } from './yumi-agent-location';
import { useT } from '@/lib/i18n';
import { Button } from '@/components/ui/button';

/** First-contact DM welcome shares the same location choices as the seeded thread. */
export function YumiDmIntro({ agentLabel, showSetup, onQuick }: {
  agentLabel: string;
  showSetup: boolean;
  onQuick: (text: string, metadata?: Record<string, unknown>) => void;
}) {
  const t = useT();
  return (
    <div className="flex-1 overflow-y-auto px-4 py-6 lg:px-8">
      <div className="mx-auto w-full max-w-3xl xl:max-w-4xl 2xl:max-w-6xl">
        <div className="flex items-start gap-3">
          <img src="/yumi-avatar.png" alt="" className="size-8 shrink-0 rounded-full object-cover mt-0.5" draggable={false} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold leading-tight">{agentLabel}</div>
            <p className="mt-1.5 text-sm leading-relaxed">{t(showSetup ? 'yumiOnboarding.greeting' : 'yumiDmIntro.greeting')}</p>
            {showSetup && <YumiAgentLocation onChoose={(method, label) => onQuick(label, { yumi_setup: method })} />}
            <div className="mt-3 flex flex-wrap gap-1.5">
              <Button
                variant="outline"
                size="sm"
                onClick={() => onQuick(t(showSetup ? 'yumiOnboarding.tourPrompt' : 'yumiDmIntro.quickWhat'))}
                className="rounded-full text-muted-foreground"
              >
                <MessageSquare data-icon="inline-start" />{t(showSetup ? 'yumiOnboarding.tourAction' : 'yumiDmIntro.quickWhat')}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
