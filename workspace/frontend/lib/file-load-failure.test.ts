import { describe, expect, it } from 'vitest';
import { classifyFileLoadFailure, FileDecodeError, FileFetchError, retryableFileLoad } from './file-load-failure';

describe('classifyFileLoadFailure', () => {
  it('reads the HTTP status when the server answered', () => {
    expect(classifyFileLoadFailure(new FileFetchError(403))).toBe('denied');
    expect(classifyFileLoadFailure(new FileFetchError(401))).toBe('denied');
    expect(classifyFileLoadFailure(new FileFetchError(404))).toBe('missing');
    expect(classifyFileLoadFailure(new FileFetchError(503))).toBe('server');
    expect(classifyFileLoadFailure(new FileFetchError(413))).toBe('rejected');
  });
  it('tells an offline browser and a timeout apart from an unknown failure', () => {
    expect(classifyFileLoadFailure(new TypeError('Failed to fetch'), false)).toBe('offline');
    expect(classifyFileLoadFailure(new DOMException('aborted', 'AbortError'), true)).toBe('timeout');
    expect(classifyFileLoadFailure(new TypeError('Failed to fetch'), true)).toBe('unknown');
  });
  it('offers retry only for failures that can pass on their own', () => {
    expect(retryableFileLoad('offline')).toBe(true);
    expect(retryableFileLoad('server')).toBe(true);
    expect(retryableFileLoad('denied')).toBe(false);
    expect(retryableFileLoad('missing')).toBe(false);
    expect(retryableFileLoad('rejected')).toBe(false);
    expect(retryableFileLoad('decode')).toBe(false);
    expect(classifyFileLoadFailure(new FileDecodeError(new Error('bad image')))).toBe('decode');
  });
});
