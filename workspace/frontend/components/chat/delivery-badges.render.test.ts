/**
 * Server-renders the delivery badges. No DOM here, so this checks which
 * words reach the screen per state, not how the badge looks.
 */
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { messages as en } from '@/lib/i18n/messages/en-US';
import { translate } from '@/lib/i18n/translate';
import type { WorkspaceAgent } from '@/lib/types';

vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string, params?: Record<string, string | number>) => translate(en, en, 'en-US', key, params),
}));
vi.mock('@/hooks/use-agent-availability', () => ({ useAgentAvailability: () => () => 'online' }));
vi.mock('@/components/agents/agent-avatar', () => ({ AgentAvatar: () => null }));
vi.mock('@/components/ui/with-tooltip', () => ({ WithTooltip: ({ children }: { children: unknown }) => children }));

import { DeliveryBadges } from './delivery-badges';

const agents = [{ agentName: 'coder', displayName: 'coder', status: 'online' }] as unknown as WorkspaceAgent[];
const render = (state: 'working' | 'queued' | 'done' | 'waiting') =>
  renderToString(createElement(DeliveryBadges, { names: ['coder'], states: { coder: state }, agents }));

describe('DeliveryBadges', () => {
  it('shows working as three dots, with the word kept for screen readers only', () => {
    const html = render('working');
    expect(html.match(/step-dot/g)?.length).toBe(3);
    expect(html).toContain('<span class="sr-only">Working</span>');
    expect(html.replace('<span class="sr-only">Working</span>', '')).not.toContain('Working');
    expect(html).not.toContain('animate-spin');
  });

  it('shows waiting as a small ring, with the word kept for screen readers only', () => {
    const html = render('waiting');
    expect(html).toContain('animate-pulse');
    expect(html).toContain('<span class="sr-only">Waiting</span>');
    expect(html.replace('<span class="sr-only">Waiting</span>', '')).not.toContain('Waiting');
    expect(html).not.toContain('<svg class="lucide lucide-clock');
  });

  it('still spells out states that need the word', () => {
    expect(render('queued')).toContain('Queued');
    expect(render('queued')).not.toContain('sr-only');
  });
});
