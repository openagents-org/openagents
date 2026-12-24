// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { messages as en } from '@/lib/i18n/messages/en-US';
import { translate } from '@/lib/i18n/translate';
import { resetProbeBannerStoreForTests } from '@/lib/probe-banner-store';

vi.mock('@/lib/i18n', () => ({
  useT: () => (key: string, params?: Record<string, string | number>) => translate(en, en, 'en-US', key, params),
}));
vi.mock('@/components/ui/with-tooltip', () => ({ WithTooltip: ({ children }: { children: unknown }) => children }));

import { ProbeFailureBanner, type FailingProbe } from './probe-failure-banner';

const failure = (name: string, code: string, message: string, guidance: string[] = []): FailingProbe => ({
  name, label: name, dismissKey: `key-${name}`,
  entry: { nodeId: 'node-1', probe: { ok: false, at: '2026-12-22T08:00:00Z', code, message, guidance } },
});
const claude = failure('claude', 'timeout', 'Timed out after 120s', ['Run the CLI once in a terminal.']);
const workbuddy = failure('workbuddy', 'network',
  'TLS failed (proxy: HTTP_PROXY=http://127.0.0.1:7897 -> https://www.codebuddy.ai)', ['Check the proxy.']);

let root: Root;
let container: HTMLDivElement;
const onRetest = vi.fn();
const onDismiss = vi.fn();
const writeText = vi.fn(async () => {});
const show = (failing: FailingProbe[], retesting: string[] = []) => act(async () =>
  root.render(createElement(ProbeFailureBanner, { failing, retesting: new Set(retesting), onRetest, onDismiss })));
const button = (label: string, within: ParentNode = container) => {
  const found = [...within.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === label);
  if (!found) throw new Error(`no button "${label}" in ${container.textContent}`);
  return found;
};
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const row = (name: string) => container.querySelector(`[data-probe-failure="${name}"]`)!;
const SUMMARY = '2 agents failed their last health check and may not reply';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  localStorage.clear();
  resetProbeBannerStoreForTests();
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it('shows nothing when no agent fails', async () => {
  await show([]);
  expect(container.innerHTML).toBe('');
});

it('folds several failures into one line until it is opened', async () => {
  await show([claude, workbuddy]);
  expect(container.querySelectorAll('[data-probe-banner]')).toHaveLength(1);
  expect(container.textContent).toBe(SUMMARY);

  await click(button(SUMMARY));
  expect(row('claude').textContent).toContain('claude · Check timed out');
  expect(row('workbuddy').textContent).toContain('workbuddy · Network connection failed');
  expect(container.textContent).not.toContain('Timed out after 120s');
});

it('keeps the list open or folded across a reload', async () => {
  await show([claude, workbuddy]);
  await click(button(SUMMARY));
  act(() => root.unmount());
  resetProbeBannerStoreForTests();
  root = createRoot(container);
  await show([claude, workbuddy]);
  expect(row('claude')).not.toBeNull();
  await click(button(SUMMARY));
  expect(localStorage.length).toBe(0);
});

it('says a single failure on the line itself, with the error text under Details', async () => {
  await show([workbuddy]);
  expect(container.textContent).toContain('workbuddy failed its last health check and may not reply · Network connection failed');
  expect(container.textContent).not.toContain('TLS failed');
  await click(button('Details'));
  expect(container.textContent).toContain('TLS failed (via proxy -> https://www.codebuddy.ai)');
  expect(container.textContent).toContain('→ Check the proxy.');
  expect(container.textContent).not.toContain('7897');
});

it('copies the details without the proxy settings', async () => {
  await show([workbuddy]);
  await click(button('Details'));
  await click(button('Copy error details'));
  expect(writeText).toHaveBeenCalledWith('workbuddy · Network connection failed\nTLS failed (via proxy -> https://www.codebuddy.ai)\n→ Check the proxy.');
});

it('keeps details open when the other failure goes away', async () => {
  await show([claude, workbuddy]);
  await click(button(SUMMARY));
  await click(button('Details', row('claude')));
  await show([claude]);
  expect(container.textContent).toContain('Timed out after 120s');
});

it('re-tests and closes one agent, or closes them all', async () => {
  await show([claude, workbuddy], ['workbuddy']);
  await click(button(SUMMARY));
  await click(button('Retest', row('claude')));
  expect(onRetest).toHaveBeenCalledWith('claude', 'node-1', '2026-12-22T08:00:00Z');
  expect(button('Retesting…', row('workbuddy')).disabled).toBe(true);
  await click(button('Close', row('claude')));
  expect(onDismiss).toHaveBeenLastCalledWith(['key-claude']);
  await click(button('Close all'));
  expect(onDismiss).toHaveBeenLastCalledWith(['key-claude', 'key-workbuddy']);
});
