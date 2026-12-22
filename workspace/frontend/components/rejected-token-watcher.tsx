'use client';

import { useEffect } from 'react';
import { useWorkspace } from '@/lib/workspace-context';

/** Report when the workspace load rejects the token it was opened with. */
export function RejectedTokenWatcher({ onRejected }: { onRejected: () => void }) {
  const { workspaceLoadError } = useWorkspace();
  const status = workspaceLoadError?.status;
  useEffect(() => {
    if (status === 401 || status === 403) onRejected();
  }, [status, onRejected]);
  return null;
}
