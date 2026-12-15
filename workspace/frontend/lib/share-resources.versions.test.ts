import { expect, it } from 'vitest';

import { toShareResources } from './share-resources';

it('keeps a file’s version and last change when the backend sends them, and leaves them out when it doesn’t', () => {
  const { files } = toShareResources({
    files: [
      { id: 'a', name: 'report.html', path: '20261215_080000_report.html', contentType: 'text/html', size: 20, createdAt: '2026-12-15T08:00:00+00:00', updatedAt: '2026-12-15T09:30:00+00:00', version: 3, uploadedBy: 'openagents:coder' },
      { id: 'b', name: 'old.md', path: 'old.md', contentType: 'text/markdown', size: 5, createdAt: '2026-12-14T08:00:00+00:00', uploadedBy: 'human' },
    ],
  });
  expect(files[0]).toMatchObject({ version: 3, updatedAt: '2026-12-15T09:30:00+00:00' });
  expect('version' in files[1]).toBe(false);
  expect('updatedAt' in files[1]).toBe(false);
});
