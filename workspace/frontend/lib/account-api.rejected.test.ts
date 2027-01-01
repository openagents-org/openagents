import { afterEach, expect, it, vi } from 'vitest';
import { listAccountWorkspaces, SignInRejectedError } from './account-api';

afterEach(() => vi.unstubAllGlobals());

it('reports a refused sign-in as its own error, keeping the server message', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 401, message: 'Invalid identity token' }), { status: 401 })));
  const error = await listAccountWorkspaces('dead-session').catch((e) => e);
  expect(error).toBeInstanceOf(SignInRejectedError);
  expect(error.message).toBe('Invalid identity token');
});

it('keeps other failures as ordinary errors', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: 'Down for a moment' }), { status: 503 })));
  const error = await listAccountWorkspaces('a-session').catch((e) => e);
  expect(error).not.toBeInstanceOf(SignInRejectedError);
  expect(error.message).toBe('Down for a moment');
});
