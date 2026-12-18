'use client';

import { Download } from 'lucide-react';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { SheetStage, delimiterFor } from '@/components/files/sheet-stage';
import { MAX_XLSX_BYTES, isXlsx, parseXlsx, type WorkbookSheet } from '@/components/files/xlsx';
import { WorkbookView } from '@/components/files/xlsx-stage';
import { AudioStage, VideoStage } from '@/components/files/media-stage';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';
import { WEB_PROJECT_TYPE } from '@/lib/web-projects';
import { LIVE_PREVIEW_TYPE } from '@/lib/live-previews';
import { dispositionFilename } from '@/lib/api';
import { extensionOf } from '@/components/files/file-types';

/** Players and viewers the browser has, by extension, for files stored without a real type. */
const PLAYABLE_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', pdf: 'application/pdf',
};

/**
 * The type to render a file as. Agents often store media as
 * application/octet-stream, which made an MP3 or a video a download link
 * instead of a player; the extension says what it is.
 */
export function renderableType(declared: string, filename: string): string {
  const generic = !declared || /^(application|binary)\/octet-stream/i.test(declared);
  return (generic && PLAYABLE_TYPES[extensionOf(filename)]) || declared;
}

/** A file's bytes, read into what the artifact viewer renders. */
export interface LoadedArtifact {
  text?: string;
  /** Blob URL for images, PDFs and anything only downloadable; the caller revokes it. */
  url?: string;
  type?: string;
  sheets?: WorkbookSheet[];
  /** Bytes behind `url`, for the media players' details. */
  size?: number;
  failed?: boolean;
}

/**
 * Read a file response the way the thread's artifact viewer shows it: HTML
 * and text as text, spreadsheets parsed, everything else into a blob URL.
 * Shared by the workspace panel and the shared-thread pages.
 */
export async function readArtifactResponse(
  response: Response,
  meta: { contentType?: string | null; filename?: string | null; size?: number | null },
  signal?: AbortSignal,
  /** Called as a blob's bytes arrive: (received, total). Only when the size is known. */
  onProgress?: (received: number, total: number) => void,
): Promise<LoadedArtifact | null> {
  // A file outside the viewer's own list comes with no name; the response has it.
  const filename = meta.filename || dispositionFilename(response.headers.get('content-disposition')) || '';
  const type = renderableType(meta.contentType || response.headers.get('content-type') || '', filename);
  if (type.includes(LIVE_PREVIEW_TYPE)) {
    await response.body?.cancel();
    return { type: 'live' };
  }
  if (type.includes(WEB_PROJECT_TYPE)) {
    await response.body?.cancel();
    return { type: 'project' };
  }
  if (/text\/html/.test(type) || /\.html?$/i.test(filename)) {
    const text = await response.text();
    return signal?.aborted ? null : { text, type: 'html' };
  }
  if (type.startsWith('text/') || /\.(mdx?|json|csv|tsv|txt|log|ya?ml|py|js|ts|tsx|jsx|sh)$/i.test(filename)) {
    const text = await response.text();
    return signal?.aborted ? null : { text, type: /markdown/.test(type) || /\.mdx?$/i.test(filename) ? 'markdown' : type || 'text' };
  }
  if (isXlsx(type, filename) && (meta.size ?? 0) <= MAX_XLSX_BYTES) {
    const bytes = await response.arrayBuffer();
    const sheets = await parseXlsx(bytes).catch(() => null);
    if (signal?.aborted) return null;
    return sheets ? { type: 'xlsx', sheets } : { url: URL.createObjectURL(new Blob([bytes], { type })), type };
  }
  const blob = await readBlob(response, type, onProgress);
  if (signal?.aborted) return null;
  return { url: URL.createObjectURL(blob), type: type || blob.type, size: blob.size };
}

/**
 * A response's bytes as a blob, reporting how much has arrived. A video is
 * tens of megabytes and the viewer waits for all of it; a bare spinner for
 * that long reads as a preview that hung.
 */
async function readBlob(response: Response, type: string, onProgress?: (received: number, total: number) => void): Promise<Blob> {
  const total = Number(response.headers.get('content-length'));
  const reader = onProgress && total > 0 ? response.body?.getReader() : undefined;
  if (!reader) return response.blob();
  const chunks: BlobPart[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress!(received, total);
  }
  return new Blob(chunks, { type: type || response.headers.get('content-type') || '' });
}

/**
 * The artifact viewer's body for loaded bytes. HTML always renders in a
 * sandboxed frame without same-origin rights.
 */
export function ArtifactBody({ loaded, filename, onDownload }: {
  loaded: LoadedArtifact;
  filename: string;
  /** Replaces the plain download link (e.g. the share pages' download button). */
  onDownload?: () => void;
}) {
  const t = useT();
  if (loaded.failed) return <p role="alert" className="p-6 text-sm text-muted-foreground">{t('artifactPanel.unavailable')}</p>;
  if (loaded.type === 'html') return <iframe title={filename || t('artifactPanel.html')} srcDoc={loaded.text} sandbox="allow-scripts" referrerPolicy="no-referrer" className="h-full w-full border-0 bg-white" data-artifact-html="" />;
  if (loaded.type === 'markdown') return <article className="h-full overflow-auto p-6"><MarkdownContent content={loaded.text || ''} agentNames={[]} /></article>;
  if (loaded.sheets) return <div className="h-full overflow-auto"><WorkbookView sheets={loaded.sheets} /></div>;
  const delimiter = loaded.text !== undefined ? delimiterFor(loaded.type || '', filename) : null;
  if (delimiter) return <div className="h-full overflow-auto"><SheetStage content={loaded.text || ''} delimiter={delimiter} /></div>;
  if (loaded.text !== undefined) return <pre className="h-full overflow-auto whitespace-pre-wrap break-words p-5 text-sm" data-artifact-text="">{loaded.text}</pre>;
  if (loaded.type?.startsWith('image/')) return <div className="flex h-full items-center justify-center overflow-auto p-4"><img src={loaded.url} alt={filename} className="max-h-full max-w-full object-contain" /></div>;
  // Keyed on the URL: the players hold state (playhead, volume) that belongs to one file.
  if (loaded.url && loaded.type?.startsWith('video/')) return <VideoStage key={loaded.url} src={loaded.url} filename={filename} contentType={loaded.type} size={loaded.size ?? 0} infoOpen={false} />;
  if (loaded.url && loaded.type?.startsWith('audio/')) return <AudioStage key={loaded.url} src={loaded.url} filename={filename} contentType={loaded.type} size={loaded.size ?? 0} infoOpen={false} />;
  if (loaded.type?.includes('pdf')) return <iframe src={loaded.url} title={filename || t('artifactPanel.document')} className="h-full w-full border-0" />;
  if (onDownload) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-artifact-download="">
        <p className="text-sm text-muted-foreground">{filename}</p>
        <Button variant="outline" onClick={onDownload}><Download data-icon="inline-start" />{t('artifactPanel.download')}</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2 p-6">
      <p className="text-sm text-muted-foreground">{t('artifactPanel.noPreview')}</p>
      <a className="text-sm text-primary underline" href={loaded.url} download={filename}>{t('artifactPanel.download')}</a>
    </div>
  );
}
