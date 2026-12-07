'use client';

import type { ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n';

/** Where an agent in a jam runs, as the person looking at it should understand it. */
export type AgentPlaceKind =
  | 'copy'            // the owner's agent as a cloud copy
  | 'cloud'           // an always-on cloud agent someone added
  | 'yours'           // the viewer's own agent, on their computer
  | 'owner_computer'  // the owner's agent, seen by a guest
  | 'guest_computer'; // an agent another guest brought

const ROWS = ['goes', 'can', 'cost', 'when'] as const;

/**
 * "Where this agent runs": the three things people worry about before they ask (where the
 * request goes, what the agent can touch, who pays) and when it answers, in plain words.
 * Opens from the place line under the agent's name.
 */
export function AgentPlacePopover({ kind, name, agent, children }: { kind: AgentPlaceKind; name: string; agent: string; children: ReactNode }) {
  const t = useT();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="flex min-w-0 items-center gap-1 rounded-sm text-left text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
          aria-label={t('jamWhere.title')} data-agent-place-open={kind}>
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent side="right" align="start" className="w-80 gap-2" data-agent-place-popover={kind}>
        <p className="text-sm font-medium">{t('jamWhere.title')}</p>
        <p className="text-xs text-muted-foreground">{t(`jamWhere.${kind}.lead` as MessageKey, { name, agent })}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
          {ROWS.map((row) => (
            <div key={row} className="contents">
              <dt className="text-muted-foreground">{t(`jamWhere.${row}` as MessageKey)}</dt>
              <dd>{t(`jamWhere.${kind}.${row}` as MessageKey, { name, agent })}</dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}
