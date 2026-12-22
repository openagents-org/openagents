'use client';
import { useEffect, useRef } from 'react';
import { useWorkspace } from '@/lib/workspace-context';
import { useLayout } from '@/components/layout/layout-context';
import { workspaceApi } from '@/lib/api';
import { ARTIFACT_OPEN_EVENT, artifactFromLink, currentArtifactOpenTaker, type ArtifactReference } from '@/lib/thread-artifacts';
import { LIVE_PREVIEW_TYPE } from '@/lib/live-previews';
import { WEB_PROJECT_TYPE } from '@/lib/web-projects';
import type { WorkspaceFile } from '@/lib/types';
import { hasUnsavedDraft } from '@/lib/unsaved-draft';

/** How recent an agent's preview must be to open by itself (clock skew, slow list refresh). */
const AUTO_OPEN_WINDOW_MS = 5 * 60 * 1000;
const PREVIEW_TYPES = [LIVE_PREVIEW_TYPE, WEB_PROJECT_TYPE];

/**
 * The preview an agent just shared in this thread, to open by itself: a live
 * preview or web project that wasn't in `seen`, posted by an agent within the
 * last few minutes. A live preview wins over a web project posted with it.
 */
export function freshAgentPreview(files: WorkspaceFile[], sessionId: string, seen: Set<string>, now = Date.now()): WorkspaceFile | null {
  const fresh = files.filter(f => f.channelName === sessionId && PREVIEW_TYPES.includes(f.contentType) && !seen.has(f.id)
    && f.uploadedBy?.startsWith('openagents:') && !!f.createdAt && now - Date.parse(f.createdAt) < AUTO_OPEN_WINDOW_MS);
  fresh.sort((a, b) => Number(b.contentType === LIVE_PREVIEW_TYPE) - Number(a.contentType === LIVE_PREVIEW_TYPE)
    || Date.parse(b.createdAt!) - Date.parse(a.createdAt!));
  return fresh[0] ?? null;
}

/** Personal choices win; the owner's pin is only the first-visit default for documents. */
export function useThreadArtifactPreview() {
  const { workspace, currentSessionId, currentUser, loading, files, browserTabs } = useWorkspace();
  const { viewMode, openArtifact, hasSavedThreadView, applyThreadArtifactDefault } = useLayout();
  const manual = useRef(0);
  useEffect(() => {
    if (loading || viewMode !== 'threads') return;
    let active = true;
    const revision = ++manual.current;
    if (hasSavedThreadView) return;
    if (currentSessionId && !currentSessionId.startsWith('dm:')) {
      void workspaceApi.getThreadArtifact(currentSessionId).then(setting => {
        if (!active || manual.current !== revision) return;
        // A pinned browser is ignored here: it never opens the overlay on arrival.
        if (setting.artifact) applyThreadArtifactDefault(setting.artifact);
        else if (setting.unavailable) applyThreadArtifactDefault(null, true);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [loading, workspace?.workspaceId, currentSessionId, currentUser.id, viewMode]); // setters are stable; manual selection must not reload defaults

  // When an agent shares a live preview or web project in the open thread,
  // show it straight away rather than waiting for a click on its card. Only
  // previews that appear while the thread is open count: what was already
  // there on arrival keeps the thread's saved or pinned choice.
  const seenPreviews = useRef<{ session: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (loading || viewMode !== 'threads' || !currentSessionId) return;
    const here = files.filter(f => f.channelName === currentSessionId && PREVIEW_TYPES.includes(f.contentType));
    if (seenPreviews.current?.session !== currentSessionId) {
      seenPreviews.current = { session: currentSessionId, ids: new Set(here.map(f => f.id)) };
      return;
    }
    const pick = freshAgentPreview(here, currentSessionId, seenPreviews.current.ids);
    here.forEach(f => seenPreviews.current!.ids.add(f.id));
    // Not over unsaved edits: nobody asked for this one, and its card is still a click away.
    if (pick && !hasUnsavedDraft()) { ++manual.current; openArtifact({ kind: 'file', id: pick.id }); }
  }, [files, currentSessionId, loading, viewMode, openArtifact]);

  // Agent browser activity is shown by the thread's compact live preview.
  // The large artifact panel opens only for pinned or explicitly selected items.
  useEffect(() => {
    const show = (event: Event) => {
      const artifact = (event as CustomEvent<ArtifactReference>).detail;
      if (!artifact || !['file','knowledge','browser'].includes(artifact.kind) || !artifact.id) return;
      // A thread open over this view (monitor) shows the artifact itself.
      const taker = currentArtifactOpenTaker();
      if (taker) { taker(artifact); return; }
      ++manual.current; openArtifact(artifact);
    };
    const click = (event: MouseEvent) => {
      if (viewMode !== 'threads' || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element).closest?.('a[href]');
      if (!(anchor instanceof HTMLAnchorElement) || !anchor.closest('[data-thread-conversation], [data-artifact-preview]')) return;
      const artifact = artifactFromLink(anchor.getAttribute('href') || '', files, browserTabs, workspace?.slug || workspace?.workspaceId || '');
      if (!artifact) return;
      event.preventDefault(); event.stopPropagation();
      const taker = currentArtifactOpenTaker();
      if (taker) { taker(artifact); return; }
      ++manual.current; openArtifact(artifact);
    };
    window.addEventListener(ARTIFACT_OPEN_EVENT, show);
    document.addEventListener('click', click, true);
    return () => { window.removeEventListener(ARTIFACT_OPEN_EVENT, show); document.removeEventListener('click', click, true); };
  }, [viewMode, files, browserTabs, workspace?.slug, workspace?.workspaceId, openArtifact]);
}
