// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TodoItem } from '@/lib/types';

const state = vi.hoisted(() => ({ todos: [] as unknown[] }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({ todos: state.todos, refreshTodos: vi.fn(), currentUser: { id: 'me@example.com' } }) }));
vi.mock('@/lib/api', () => ({ workspaceApi: { listTimers: vi.fn(async () => ({ timers: [] })), cancelChannelTodos: vi.fn() } }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string, params?: Record<string, string>) => params ? `${key}:${Object.values(params).join(',')}` : key }));
import { ThreadStatusBar } from './thread-status-bar';

const todo = (over: Partial<TodoItem>): TodoItem => ({ id: Math.random().toString(), content: 'Task', status: 'pending', assignee: '', createdBy: 'openagents:coder',
  channelName: 'ch', threadId: null, position: 0, createdAt: null, updatedAt: null, ...over });

let host: HTMLDivElement, root: Root;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('says pending items are waiting once nothing is in progress, and lists them', async () => {
  state.todos = [todo({ content: 'Claim your handle', assignee: 'me@example.com' }), todo({ content: 'Review copy' })];
  await act(async () => root.render(React.createElement(ThreadStatusBar, { channelName: 'ch' })));
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="thread-todos-trigger"]')!;
  expect(trigger.textContent).toContain('threadStatus.waiting:2');
  await act(async () => trigger.click());
  const list = document.querySelector('[data-testid="thread-todos-list"]')!;
  expect(list.textContent).toContain('Claim your handle');
  expect(list.textContent).toContain('threadStatus.waitingOnYou');
  expect(list.textContent).toContain('threadStatus.byAgent:coder');
  expect(document.body.textContent).toContain('threadStatus.waitingHint');
});

it('keeps "pending" beside work still in progress', async () => {
  state.todos = [todo({ status: 'in_progress', content: 'Deploy' }), todo({ content: 'Verify' })];
  await act(async () => root.render(React.createElement(ThreadStatusBar, { channelName: 'ch' })));
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="thread-todos-trigger"]')!;
  expect(trigger.textContent).toContain('threadStatus.inProgress:1');
  expect(trigger.textContent).toContain('threadStatus.pending:1');
});
