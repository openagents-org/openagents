import { ApiError, FetchFailedError } from './api';
import { getApiBaseUrl } from './api-base';

/**
 * Why opening a workspace failed, as far as the page can tell.
 * - http: the service answered with an error status.
 * - timeout: it did not answer in time.
 * - network: no response reached the page (see FetchFailedError).
 * - unexpected: the requests worked but the page failed on what came back.
 */
export type WorkspaceLoadFailureReason = 'http' | 'timeout' | 'network' | 'unexpected';

export function workspaceLoadFailureReason(error: unknown): WorkspaceLoadFailureReason {
  if (error instanceof ApiError) return 'http';
  if (error instanceof FetchFailedError) return 'network';
  // AbortSignal.timeout() rejects with a TimeoutError; older engines say AbortError.
  // Nothing else aborts these requests.
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return 'unexpected';
}

/**
 * What a second look at the service shows after a request failed without a response.
 * - offline: the browser knows it has no network.
 * - reachable: the health check answers normally now.
 * - unavailable: it answers with an error status the page can read.
 * - blocked: something answers, but without the CORS headers the page needs to read
 *   it: a gateway's error or challenge page, or a backend that does not allow this origin.
 * - unreachable: nothing answers at all.
 */
export type ServiceConnectionCheck =
  | { kind: 'offline' }
  | { kind: 'reachable' }
  | { kind: 'unavailable'; status: number }
  | { kind: 'blocked' }
  | { kind: 'unreachable' };

const CHECK_TIMEOUT_MS = 8_000;

export async function checkServiceConnection(apiBase = getApiBaseUrl()): Promise<ServiceConnectionCheck> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { kind: 'offline' };
  const url = `${apiBase}/health`;
  try {
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    return res.ok ? { kind: 'reachable' } : { kind: 'unavailable', status: res.status };
  } catch (error) {
    // A connection that hangs is not worth a second wait.
    if (!(error instanceof TypeError)) return { kind: 'unreachable' };
  }
  try {
    // An opaque no-cors response proves an answer came back that the page may not read.
    await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    return { kind: 'blocked' };
  } catch {
    return { kind: 'unreachable' };
  }
}
