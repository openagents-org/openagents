// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RejectedTokenWatcher } from './rejected-token-watcher';

const state = vi.hoisted(() => ({ workspaceLoadError: null as { message: string; status: number | null } | null }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => state }));

let root: Root;
const onRejected = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  onRejected.mockReset();
  state.workspaceLoadError = null;
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
async function render(status: number | null | undefined) {
  state.workspaceLoadError = status === undefined ? null : { message: 'failed', status };
  await act(async () => root.render(React.createElement(RejectedTokenWatcher, { onRejected })));
}

it.each([401, 403])('reports a token the workspace rejects with %s', async (status) => {
  await render(undefined);
  expect(onRejected).not.toHaveBeenCalled();
  await render(status);
  expect(onRejected).toHaveBeenCalledOnce();
});

it.each([null, 404, 503])('leaves other load failures (%s) to the error screen', async (status) => {
  await render(status);
  expect(onRejected).not.toHaveBeenCalled();
});
