// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LayoutProvider, useLayout } from '@/components/layout/layout-context';
import { I18nProvider } from '@/lib/i18n';
import { YumiAgentLocation } from './yumi-agent-location';

vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({ workspace: { workspaceId: 'test' }, currentUser: { id: 'viewer' }, currentSessionId: null }) }));
vi.stubGlobal('React', React);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

it('opens the matching setup directly and emits a fresh request for repeated choices', async () => {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const requests: unknown[] = [];
  function State() {
    const { viewMode, connectSetupRequest } = useLayout();
    React.useEffect(() => { if (connectSetupRequest) requests.push(connectSetupRequest); }, [connectSetupRequest]);
    return React.createElement('output', null, `${viewMode}:${connectSetupRequest?.method || ''}`);
  }
  const choose = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))!;
  try {
    await act(async () => root.render(React.createElement(I18nProvider, { initialLocale: 'en-US', hasStoredLocale: true,
      children: React.createElement(LayoutProvider, { children: React.createElement(React.Fragment, null, React.createElement(YumiAgentLocation), React.createElement(State)) }) })));
    expect(host.textContent).toContain('How would you like to connect an agent?');
    await act(async () => choose('On my computer').click());
    expect(host.querySelector('output')?.textContent).toBe('connect:desktop');
    await act(async () => choose('On my computer').click());
    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toBe(requests[1]);
    await act(async () => choose('On a remote machine').click());
    expect(host.querySelector('output')?.textContent).toBe('connect:terminal');
    await act(async () => choose('From an agent I’m already using').click());
    expect(host.querySelector('output')?.textContent).toBe('connect:agent');
    await act(async () => choose('Use a cloud agent').click());
    expect(host.querySelector('output')?.textContent).toBe('connect:cloud');
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it('sends the choice to Yumi instead of leaving the conversation when it can', async () => {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const chosen: [string, string][] = [];
  function State() {
    const { viewMode } = useLayout();
    return React.createElement('output', null, viewMode);
  }
  const choose = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))!;
  try {
    await act(async () => root.render(React.createElement(I18nProvider, { initialLocale: 'en-US', hasStoredLocale: true,
      children: React.createElement(LayoutProvider, { children: React.createElement(React.Fragment, null,
        React.createElement(YumiAgentLocation, { onChoose: (method, label) => chosen.push([method, label]) }), React.createElement(State)) }) })));
    const before = host.querySelector('output')?.textContent;
    await act(async () => choose('On my computer').click());
    await act(async () => choose('Use a cloud agent').click());
    expect(chosen).toEqual([['desktop', 'On my computer'], ['cloud', 'Use a cloud agent']]);
    expect(host.querySelector('output')?.textContent).toBe(before);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
