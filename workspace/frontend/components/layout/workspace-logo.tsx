'use client';

import { useState } from 'react';
import Image from 'next/image';
import { workspaceLogoUrl } from '@/lib/workspace-logo';
import type { Workspace } from '@/lib/types';
import { cn } from '@/lib/utils';

/**
 * The workspace's mark: its own logo when an admin set one, else the
 * OpenAgents mark (black on light, white on dark). Fills its parent, which
 * gives the size. A logo that fails to load falls back to the default mark.
 */
export function WorkspaceLogo({ workspace, size = 20, className }: {
  workspace: Pick<Workspace, 'workspaceId' | 'settings'> | null | undefined;
  /** Pixel size the default mark is requested at. */
  size?: number;
  className?: string;
}) {
  const url = workspaceLogoUrl(workspace);
  const [failed, setFailed] = useState<string | null>(null);
  if (url && failed !== url) {
    return (
      // A plain img: the picture is already small and comes from the API, not from this site.
      // eslint-disable-next-line @next/next/no-img-element
      <img src={url} alt="" data-workspace-logo="custom" onError={() => setFailed(url)} className={cn('size-full rounded-[22%] object-contain', className)} />
    );
  }
  return (
    <>
      <Image src="/logo-black.png" alt="" width={size} height={size} data-workspace-logo="default" className={cn('size-full object-contain dark:hidden', className)} />
      <Image src="/logo-white.png" alt="" width={size} height={size} className={cn('hidden size-full object-contain dark:block', className)} />
    </>
  );
}
