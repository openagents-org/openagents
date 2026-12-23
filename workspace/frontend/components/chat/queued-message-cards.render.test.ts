/**
 * Server-renders the queue cards shared by the thread's Queue tab and the
 * monitor overlay. No DOM here, so this proves they render, resolve their
 * i18n keys and show the right words per state, not how they look.
 */
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { messages as en } from '@/lib/i18n/messages/en-US';
import { translate } from '@/lib/i18n/translate';

vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string, params?: Record<string, string | number>) => translate(en, en, 'en-US', key, params),
}));

import { QueuedMessageCards } from './queued-message-cards';

describe('QueuedMessageCards', () => {
  it('numbers queued messages and lets each be cancelled', () => {
    const html = renderToString(createElement('ul', null, createElement(QueuedMessageCards, {
      queued: [{ queueId: 'a', content: 'first follow-up' }, { queueId: 'b', content: 'second follow-up' }],
      onCancel: () => {},
    })));
    expect(html).toContain('Queued #1');
    expect(html).toContain('Queued #2');
    expect(html).toContain('first follow-up');
    expect(html).toContain('second follow-up');
    expect(html.match(/Cancel queued message/g)?.length).toBe(2);
  });

  it('shows a message the agent has not confirmed yet as queuing, without a cancel button', () => {
    const html = renderToString(createElement('ul', null, createElement(QueuedMessageCards, {
      queued: [{ queueId: 'pending-1', content: 'just sent', pending: true }],
      onCancel: () => {},
    })));
    expect(html).toContain('Queuing…');
    expect(html).not.toContain('Cancel queued message');
  });

  it('renders nothing for an empty queue', () => {
    expect(renderToString(createElement('ul', null, createElement(QueuedMessageCards, { queued: [], onCancel: () => {} })))).toBe('<ul></ul>');
  });
});
