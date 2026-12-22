// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));
const seal = vi.hoisted(() => vi.fn(async (_api: unknown, _node: string, _action: string, args: Record<string, unknown>) => {
  const { apiKey: _key, ...rest } = args;
  return { ...rest, encryptedCredentials: { sealed: true } };
}));
vi.mock('./encrypt-agent-credentials', () => ({ encryptAgentCredentials: seal }));
import { EndpointModelPicker, listTypedEndpointModels } from './endpoint-model-picker';

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); seal.mockClear(); });

function deviceApi(result: { status: string; result: { ok: boolean; message?: string; data?: unknown } }) {
  return {
    getAgentCatalogDetail: vi.fn(), listModelAccess: vi.fn(), probeModelAccess: vi.fn(),
    enqueueNodeCommand: vi.fn(async () => ({ commandId: 'c1' })),
    listNodeCommands: vi.fn(async () => [{ commandId: 'c1', ...result }]),
  };
}

it('asks the device with the key sealed, never in the clear', async () => {
  const api = deviceApi({ status: 'done', result: { ok: true, data: { models: [{ id: 'qwen-max' }] } } });
  const listing = listTypedEndpointModels(api as never, 'n1', { type: 'codex', baseUrl: 'https://relay/v1', apiKey: 'sk-1' }, 'failed');
  await vi.advanceTimersByTimeAsync(1600);
  expect(await listing).toEqual([{ id: 'qwen-max' }]);
  expect(seal).toHaveBeenCalledWith(api, 'n1', 'list_models', { type: 'codex', baseUrl: 'https://relay/v1', apiKey: 'sk-1' }, 'failed');
  const sent = api.enqueueNodeCommand.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
  expect(sent[1]).toBe('list_models');
  expect(JSON.stringify(sent[2])).not.toContain('sk-1');
});

it('passes on the device error', async () => {
  const api = deviceApi({ status: 'error', result: { ok: false, message: 'HTTP 401: invalid token' } });
  const listing = listTypedEndpointModels(api as never, 'n1', { type: 'codex', baseUrl: 'https://relay/v1', apiKey: 'sk-1' }, 'failed');
  const caught = listing.catch((e: Error) => e.message);
  await vi.advanceTimersByTimeAsync(1600);
  expect(await caught).toBe('HTTP 401: invalid token');
});

it('needs the endpoint and key before fetching, then offers the listed models', async () => {
  const api = deviceApi({ status: 'done', result: { ok: true, data: { models: [{ id: 'qwen-max' }, { id: 'deepseek-chat' }] } } });
  const render = (baseUrl: string, apiKey: string) => root.render(React.createElement(EndpointModelPicker, {
    api: api as never, nodeId: 'n1', type: 'codex', baseUrl, apiKey, value: '', onChange: vi.fn(),
  }));
  await act(async () => render('', ''));
  const fetchButton = () => host.querySelector<HTMLButtonElement>('[data-testid="endpoint-models-fetch"]')!;
  expect(fetchButton().disabled).toBe(true);
  expect(host.textContent).toContain('agentSetup.endpointModelsNeedKey');
  await act(async () => render('https://relay/v1', 'sk-1'));
  expect(fetchButton().disabled).toBe(false);
  await act(async () => { fetchButton().click(); await vi.advanceTimersByTimeAsync(1600); });
  expect(host.querySelector('[data-testid="endpoint-model-select"]')).not.toBeNull();
});

it('tests a plain key against the default provider without an endpoint', async () => {
  const api = deviceApi({ status: 'done', result: { ok: true, data: { models: [{ id: 'claude-sonnet-5' }] } } });
  await act(async () => root.render(React.createElement(EndpointModelPicker, {
    api: api as never, nodeId: 'n1', type: 'claude', baseUrl: '', apiKey: 'sk-ant-1', requireBaseUrl: false, value: '', onChange: vi.fn(),
  })));
  const fetchButton = host.querySelector<HTMLButtonElement>('[data-testid="endpoint-models-fetch"]')!;
  expect(fetchButton.disabled).toBe(false);
  await act(async () => { fetchButton.click(); await vi.advanceTimersByTimeAsync(1600); });
  expect(seal.mock.calls[0][3]).toEqual({ type: 'claude', baseUrl: '', apiKey: 'sk-ant-1' });
  expect(host.textContent).toContain('agentSetup.endpointModelsOk');
});
