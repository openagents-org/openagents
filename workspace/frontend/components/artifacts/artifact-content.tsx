'use client';
import { useEffect, useState } from 'react';
import { WEB_PROJECT_TYPE, projectDisplayName } from '@/lib/web-projects';
import { ProjectPreview } from './project-preview';
import { LivePreview } from './live-preview';
import { LIVE_PREVIEW_TYPE } from '@/lib/live-previews';
import { Spinner } from '@/components/ui/spinner';
import { workspaceApi } from '@/lib/api';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { useWorkspace } from '@/lib/workspace-context';
import { BrowserArtifactPreview } from './browser-artifact-preview';
import { ArtifactBody, readArtifactResponse, type LoadedArtifact } from './artifact-body';
import type { ArtifactReference } from '@/lib/thread-artifacts';
import { getFileKind } from '@/components/files/file-types';
import { MAX_TEXT_BYTES } from '@/components/files/preview-load';
import { ArtifactMarkdown } from './artifact-markdown';

/** From this size a download shows its progress beside the spinner. */
const PROGRESS_FROM_BYTES = 2 * 1024 * 1024;

export function ArtifactContent({ artifact, revision }: { artifact: ArtifactReference; revision: number }) {
  const { files, currentSessionId } = useWorkspace();
  const { idToken } = useOpenAgentsAuth();
  const file = artifact.kind === 'file' ? files.find(f => f.id === artifact.id) : null;
  const [loaded, setLoaded] = useState<(LoadedArtifact & { key: string }) | null>(null);
  // Share of a large file downloaded so far, in percent; null until the size is known.
  const [progress, setProgress] = useState<number | null>(null);
  const key = `${artifact.kind}:${artifact.id}:${revision}:${idToken}`;
  // A listed markdown file opens in the editor-capable view, which loads it itself.
  // Past the editor's size limit it keeps the plain rendered view.
  const markdown = !!file && getFileKind(file.contentType, file.filename) === 'markdown' && file.size <= MAX_TEXT_BYTES;
  useEffect(() => {
    if (markdown || artifact.kind === 'browser' || file?.contentType === WEB_PROJECT_TYPE || file?.contentType === LIVE_PREVIEW_TYPE) return;
    const abort = new AbortController(); let objectUrl: string | undefined;
    setLoaded(null);
    setProgress(null);
    const load = async () => {
      if (artifact.kind === 'knowledge') {
        const entry = await workspaceApi.getKnowledgeEntry(artifact.id);
        if (!abort.signal.aborted) setLoaded({ key, text: entry.content, type: 'markdown' });
        return;
      }
      const response = await workspaceApi.fetchFile(artifact.id, abort.signal);
      const result = await readArtifactResponse(response, { contentType: file?.contentType, filename: file?.filename, size: file?.size }, abort.signal, (received, total) => {
        // Small files finish before a number would be readable.
        if (!abort.signal.aborted && total >= PROGRESS_FROM_BYTES) setProgress(Math.min(99, Math.floor((received / total) * 100)));
      });
      if (!result) return;
      objectUrl = result.url;
      if (abort.signal.aborted) { if (objectUrl) URL.revokeObjectURL(objectUrl); return; }
      setLoaded({ key, ...result });
    };
    void load().catch(() => { if (!abort.signal.aborted) setLoaded({key,failed:true}); });
    return () => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [key, file?.contentType, file?.filename, markdown]);
  if (file && markdown) return <ArtifactMarkdown key={file.id} file={file} revision={revision} />;
  if (artifact.kind === 'browser') return <BrowserArtifactPreview tabId={artifact.id} revision={revision} />;
  if (file?.contentType === LIVE_PREVIEW_TYPE || (loaded?.key === key && loaded.type === 'live')) return <LivePreview id={artifact.id} revision={revision} annotate sessionId={currentSessionId} agent={[file?.owner, file?.uploadedBy].find(who => who?.startsWith('openagents:'))?.slice('openagents:'.length) ?? null} />;
  if (file?.contentType === WEB_PROJECT_TYPE || (loaded?.key === key && loaded.type === 'project')) return <ProjectPreview id={artifact.id} revision={revision} showDetails={false} annotateAs={projectDisplayName(file?.filename.split('/').at(-1) || 'Web project', file?.contentType)} />;
  if (!loaded || loaded.key !== key) return <div className="flex h-full flex-col items-center justify-center gap-2" role="status"><Spinner className="size-5 text-muted-foreground" />{progress !== null && <span className="text-xs tabular-nums text-muted-foreground">{progress}%</span>}</div>;
  return <ArtifactBody key={loaded.key} loaded={loaded} filename={file?.filename || ''} />;
}
