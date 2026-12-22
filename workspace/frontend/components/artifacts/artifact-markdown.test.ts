// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ preview: { content: '# Plan', draft: null as string | null, dirty: false } }));
vi.mock('@/components/files/use-preview-content', () => ({ usePreviewContent: () => ({
  ...mocks.preview, loading: false, error: null, saving: false, conflict: false, forbidden: false,
  setDraft: vi.fn(), handleSave: vi.fn(), cancelEdit: vi.fn(), fetchLatest: vi.fn(async () => null),
}) }));
vi.mock('@/components/files/preview-stages', () => ({ MarkdownEditStage: () => React.createElement('textarea') }));
vi.mock('@/components/chat/markdown-content', () => ({ MarkdownContent: () => React.createElement('div') }));
vi.mock('@/lib/api', () => ({ workspaceApi: { explainAccess: vi.fn(async () => ({ allowed: true })) } }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));

import { hasUnsavedDraft, mayDiscardDraft } from '@/lib/unsaved-draft';
import type { WorkspaceFile } from '@/lib/types';
import { ArtifactMarkdown } from './artifact-markdown';

let host: HTMLDivElement, root: Root;
const file = { id: 'doc', filename: 'plan.md', contentType: 'text/markdown' } as WorkspaceFile;
const render = async () => { await act(async () => root.render(React.createElement(ArtifactMarkdown, { file, revision: 0 }))); };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.preview = { content: '# Plan', draft: null, dirty: false };
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('holds its unsaved edits against being closed, and asks in the words Cancel uses', async () => {
  await render();
  expect(hasUnsavedDraft()).toBe(false);
  // Editing without a change is nothing to lose.
  mocks.preview = { content: '# Plan', draft: '# Plan', dirty: false };
  await render();
  expect(hasUnsavedDraft()).toBe(false);

  mocks.preview = { content: '# Plan', draft: '# Plan, revised', dirty: true };
  await render();
  expect(hasUnsavedDraft()).toBe(true);
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  expect(mayDiscardDraft()).toBe(false);
  expect(confirm).toHaveBeenCalledWith('files.discardEdits');

  // Saved (or cancelled, or unmounted): nothing left to guard.
  mocks.preview = { content: '# Plan, revised', draft: null, dirty: false };
  await render();
  expect(hasUnsavedDraft()).toBe(false);
  mocks.preview = { content: '# Plan', draft: 'x', dirty: true };
  await render();
  await act(async () => root.unmount());
  expect(hasUnsavedDraft()).toBe(false);
  root = createRoot(host);
});
