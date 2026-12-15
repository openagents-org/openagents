import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, FetchFailedError, workspaceApi } from './api';
import { checkServiceConnection, workspaceLoadFailureReason } from './workspace-load-failure';

afterEach(() => vi.unstubAllGlobals());

describe('workspaceLoadFailureReason', () => {
  it.each([
    ['an HTTP answer', new ApiError(503, '{}'), 'http'],
    ['no response at all', new FetchFailedError(new TypeError('Failed to fetch')), 'network'],
    ['a request timeout', new DOMException('signal timed out', 'TimeoutError'), 'timeout'],
    ['an abort from an older engine', new DOMException('aborted', 'AbortError'), 'timeout'],
    ['a bug while reading the roster', new TypeError("Cannot read properties of undefined (reading 'map')"), 'unexpected'],
    ['a body that is not JSON', new SyntaxError('Unexpected token <'), 'unexpected'],
  ])('reads %s', (_, error, reason) => {
    expect(workspaceLoadFailureReason(error)).toBe(reason);
  });
});

describe('WorkspaceApi request failures', () => {
  it('marks a fetch that got no response, keeping the TypeError and its message', async () => {
    workspaceApi.configure('ws-1', 'ws-token');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const error = await workspaceApi.getWorkspace().catch((e) => e);
    expect(error).toBeInstanceOf(FetchFailedError);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('Failed to fetch');
  });

  it('passes a timeout through unchanged', async () => {
    workspaceApi.configure('ws-1', 'ws-token');
    const timeout = new DOMException('signal timed out', 'TimeoutError');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));
    await expect(workspaceApi.getWorkspace()).rejects.toBe(timeout);
  });
});

describe('checkServiceConnection', () => {
  const base = 'https://api.example.test';
  const stubFetch = (...results: Array<Response | Error>) => {
    const fetchMock = vi.fn();
    for (const result of results) {
      if (result instanceof Error) fetchMock.mockRejectedValueOnce(result);
      else fetchMock.mockResolvedValueOnce(result);
    }
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('does not look when the browser knows it is offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const fetchMock = stubFetch();
    await expect(checkServiceConnection(base)).resolves.toEqual({ kind: 'offline' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a service that answers normally now', async () => {
    const fetchMock = stubFetch(new Response('{"status":"ok"}', { status: 200 }));
    await expect(checkServiceConnection(base)).resolves.toEqual({ kind: 'reachable' });
    expect(fetchMock.mock.calls[0][0]).toBe(`${base}/health`);
  });

  it('reports an error status it can read', async () => {
    stubFetch(new Response('', { status: 502 }));
    await expect(checkServiceConnection(base)).resolves.toEqual({ kind: 'unavailable', status: 502 });
  });

  it('reports an answer the page may not read as blocked', async () => {
    const fetchMock = stubFetch(new TypeError('Failed to fetch'), new Response(null, { status: 200 }));
    await expect(checkServiceConnection(base)).resolves.toEqual({ kind: 'blocked' });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ mode: 'no-cors' });
  });

  it('reports no answer at all as unreachable', async () => {
    stubFetch(new TypeError('Failed to fetch'), new TypeError('Failed to fetch'));
    await expect(checkServiceConnection(base)).resolves.toEqual({ kind: 'unreachable' });
  });

  it('does not wait a second time on a health check that hung', async () => {
    const fetchMock = stubFetch(new DOMException('signal timed out', 'TimeoutError'));
    await expect(checkServiceConnection(base)).resolves.toEqual({ kind: 'unreachable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
