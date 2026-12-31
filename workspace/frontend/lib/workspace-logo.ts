/**
 * A workspace's own logo, shown in place of the OpenAgents mark.
 *
 * The server keeps the picture and hands clients its version
 * (`workspace.settings.logo`); the picture is at /logo/<version>. A new upload
 * gets a new version, so the address never shows a stale picture.
 */
import { getApiBaseUrl } from '@/lib/api-base';
import type { Workspace } from '@/lib/types';

/** Longest side sent to the server. The logo is drawn at 20 to 64 px; this covers sharp screens. */
export const LOGO_MAX_SIDE = 256;
/** Largest file a person may pick. It is shrunk before sending, so this only stops absurd originals. */
export const LOGO_MAX_PICK_BYTES = 10 * 1024 * 1024;
export const LOGO_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';

export function workspaceLogoUrl(workspace: Pick<Workspace, 'workspaceId' | 'settings'> | null | undefined): string | null {
  const version = workspace?.settings?.logo;
  if (!workspace?.workspaceId || typeof version !== 'string' || !/^[0-9a-f]{16,64}$/.test(version)) return null;
  return `${getApiBaseUrl()}/v1/workspaces/${encodeURIComponent(workspace.workspaceId)}/logo/${version}`;
}

/** The size a picture is drawn at so its longest side is at most `max`. Never enlarges. */
export function fitWithin(width: number, height: number, max = LOGO_MAX_SIDE): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 };
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export class LogoError extends Error {
  constructor(public reason: 'type' | 'size' | 'unreadable') { super(reason); }
}

/**
 * Shrinks a picked picture to at most 256 px on its longest side, keeping its
 * shape and any transparency, and returns it as base64 PNG for the server.
 */
export async function shrinkLogo(file: File): Promise<string> {
  if (!LOGO_ACCEPT.split(',').includes(file.type)) throw new LogoError('type');
  if (file.size > LOGO_MAX_PICK_BYTES) throw new LogoError('size');
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new LogoError('unreadable'); }
  try {
    const size = fitWithin(bitmap.width, bitmap.height);
    if (!size.width) throw new LogoError('unreadable');
    const canvas = document.createElement('canvas');
    canvas.width = size.width; canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) throw new LogoError('unreadable');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    const dataUrl = canvas.toDataURL('image/png');
    const comma = dataUrl.indexOf(',');
    if (!dataUrl.startsWith('data:image/png;base64,') || comma < 0) throw new LogoError('unreadable');
    return dataUrl.slice(comma + 1);
  } finally {
    bitmap.close();
  }
}
