import { describe, expect, it } from 'vitest';
import { getPendingFiles, pendingFilesKey, updatePendingFiles, type PendingFile } from './use-composer-files';

const pending = (name: string): PendingFile => ({ file: new File(['x'], name, { type: 'image/png' }) });

describe('pending composer files', () => {
  it('keeps each conversation\'s queued files to itself', () => {
    updatePendingFiles('thread-a', (files) => [...files, pending('shot.png')]);

    expect(getPendingFiles('thread-a').map((f) => f.file.name)).toEqual(['shot.png']);
    expect(getPendingFiles('thread-b')).toEqual([]);
  });

  it('clearing one conversation leaves the others queued', () => {
    updatePendingFiles('thread-c', () => [pending('c.png')]);
    updatePendingFiles('thread-d', () => [pending('d.png')]);
    updatePendingFiles('thread-c', () => []);

    expect(getPendingFiles('thread-c')).toEqual([]);
    expect(getPendingFiles('thread-d').map((f) => f.file.name)).toEqual(['d.png']);
  });

  it('does not carry a DM\'s files into the same DM in another workspace', () => {
    updatePendingFiles(pendingFilesKey('ws-1', 'me', 'dm:a,b'), () => [pending('ws1.png')]);

    expect(getPendingFiles(pendingFilesKey('ws-2', 'me', 'dm:a,b'))).toEqual([]);
    expect(getPendingFiles(pendingFilesKey('ws-1', 'someone-else', 'dm:a,b'))).toEqual([]);
  });
});
