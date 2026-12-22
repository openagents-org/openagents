/**
 * Why a workspace file could not be fetched, as far as the browser can tell.
 * Offline, timeout, server errors and unexplained network failures (a VPN or
 * proxy dropping the request) can pass; a refusal, a missing file, a request
 * the server rejected or bytes that are not an image stay that way.
 */
export type FileLoadFailure = 'offline' | 'timeout' | 'denied' | 'missing' | 'rejected' | 'server' | 'decode' | 'unknown';

/** The bytes arrived but could not be turned into a picture. */
export class FileDecodeError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'FileDecodeError';
  }
}

/** An HTTP failure from `workspaceApi.fetchFile`, with the status kept. */
export class FileFetchError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`File download failed (${status})`);
    this.name = 'FileFetchError';
    this.status = status;
  }
}

export function classifyFileLoadFailure(error: unknown, online = typeof navigator === 'undefined' || navigator.onLine): FileLoadFailure {
  if (error instanceof FileFetchError) {
    if (error.status === 401 || error.status === 403) return 'denied';
    if (error.status === 404 || error.status === 410) return 'missing';
    if (error.status >= 500 || error.status === 429 || error.status === 408) return 'server';
    return 'rejected';
  }
  if (error instanceof FileDecodeError) return 'decode';
  if (!online) return 'offline';
  if (error instanceof DOMException && error.name === 'AbortError') return 'timeout';
  return 'unknown';
}

export const retryableFileLoad = (reason: FileLoadFailure | undefined) =>
  reason === 'offline' || reason === 'timeout' || reason === 'server' || reason === 'unknown';
