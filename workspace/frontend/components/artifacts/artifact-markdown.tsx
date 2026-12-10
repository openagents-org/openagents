'use client';
/**
 * A markdown file opened in the thread's artifact panel, editable in place:
 * the same draft, save and conflict handling as the Files view, so a shared
 * document can be fixed beside the conversation without a download, an
 * outside editor and an upload.
 */
import { useEffect, useRef, useState } from 'react';
import { Lock, Pencil, Save } from 'lucide-react';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { MarkdownConflictAlert } from '@/components/files/markdown-conflict-alert';
import { MarkdownEditStage } from '@/components/files/preview-stages';
import { usePreviewContent } from '@/components/files/use-preview-content';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { holdUnsavedDraft } from '@/lib/unsaved-draft';
import type { WorkspaceFile } from '@/lib/types';

/** Whether the viewer may change the file's content — `act` on the file,
 *  the right the save route checks. Null until the server has answered. */
function useCanEditFile(fileId: string): boolean | null {
  const [state, setState] = useState<{ id: string; allowed: boolean } | null>(null);
  useEffect(() => {
    let current = true;
    workspaceApi.explainAccess('file', fileId, 'act')
      .then(result => { if (current) setState({ id: fileId, allowed: !!result?.allowed }); })
      // Unknown is not a refusal: offer the edit, the save reports a 403 itself.
      .catch(() => { if (current) setState({ id: fileId, allowed: true }); });
    return () => { current = false; };
  }, [fileId]);
  return state?.id === fileId ? state.allowed : null;
}

export function ArtifactMarkdown({ file, revision }: { file: WorkspaceFile; revision: number }) {
  const t = useT();
  const preview = usePreviewContent(file, 'markdown', 'text');
  const { content, loading, error, draft, setDraft, saving, dirty, handleSave, cancelEdit, conflict, forbidden } = preview;
  const canEdit = useCanEditFile(file.id);
  const readOnly = canEdit === false || forbidden;

  // Opening another artifact or closing the panel would drop unsaved edits
  // without a word; the panel's state asks first (see use-thread-view-state).
  useEffect(() => {
    if (!dirty) return;
    return holdUnsavedDraft(() => window.confirm(t('files.discardEdits')));
  }, [dirty, t]);

  // The panel's refresh reads the file again, but never over an open draft:
  // it waits, and runs once the draft is saved or cancelled.
  const lastRevision = useRef(revision);
  const { fetchLatest } = preview;
  useEffect(() => {
    if (lastRevision.current === revision || draft !== null) return;
    lastRevision.current = revision;
    void fetchLatest().catch(() => {});
  }, [revision, draft, fetchLatest]);

  if (error) return <p role="alert" className="p-6 text-sm text-muted-foreground">{error}</p>;
  if (loading || content === null) return <div className="flex h-full items-center justify-center"><Spinner className="size-5 text-muted-foreground" /></div>;

  const readOnlyBadge = (
    <WithTooltip label={t('files.readOnlyHint')}>
      <Badge variant="secondary"><Lock data-icon="inline-start" />{t('files.readOnly')}</Badge>
    </WithTooltip>
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-artifact-markdown="">
      <div className="flex shrink-0 items-center justify-end gap-1.5 border-b px-3 py-1.5">
        {draft !== null ? (
          <>
            <Button variant="ghost" size="xs" disabled={saving} onClick={cancelEdit}>{t('common.cancel')}</Button>
            {forbidden ? readOnlyBadge : (
              <Button size="xs" disabled={saving || !dirty} onClick={() => void handleSave()}>
                {saving ? <Spinner data-icon="inline-start" /> : <Save data-icon="inline-start" />}{t('common.save')}
              </Button>
            )}
          </>
        ) : readOnly ? readOnlyBadge : (
          <Button variant="outline" size="xs" disabled={canEdit === null} onClick={() => setDraft(content)}>
            <Pencil data-icon="inline-start" />{t('files.editMarkdown')}
          </Button>
        )}
      </div>
      {conflict && draft !== null && (
        <MarkdownConflictAlert saving={saving} onOverwrite={() => void preview.overwriteLatest()} onDiscard={() => void preview.discardForLatest()} />
      )}
      <div className="min-h-0 flex-1">
        {/* A refused save keeps the editor up, so what was typed can still be copied. */}
        {draft !== null
          ? <MarkdownEditStage draft={draft} onChange={setDraft} onSave={() => void handleSave()} split={false} />
          : <article className="h-full overflow-auto p-6"><MarkdownContent content={content} agentNames={[]} /></article>}
      </div>
    </div>
  );
}
