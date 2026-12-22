'use client';
import { useState, type FormEvent } from 'react';
import { Globe } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { typedPageUrl } from '@/lib/live-previews';
import { openArtifactPreview } from '@/lib/thread-artifacts';
import { useWorkspace } from '@/lib/workspace-context';

/**
 * Show any web page in the panel. It becomes a live preview in this thread,
 * so it gets the same frame, status check, annotations and access rules as one
 * an agent shares, and the agents in the thread can see what you are looking at.
 */
export function OpenWebPage() {
  const t = useT();
  const { currentSessionId, refreshFiles } = useWorkspace();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const open = async (event: FormEvent) => {
    event.preventDefault();
    const url = typedPageUrl(text);
    if (!url) { toast.error(t('openWebPage.invalid')); return; }
    setBusy(true);
    try {
      const channel = currentSessionId || undefined;
      const preview = await workspaceApi.createLivePreview({ url, channel_name: channel, visibility: channel ? 'inherit' : 'private' });
      await refreshFiles();
      setText('');
      openArtifactPreview({ kind: 'file', id: preview.id });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('artifactPanel.failed'));
    } finally { setBusy(false); }
  };
  return <form onSubmit={event => void open(event)} className="flex items-center gap-2">
    <InputGroup className="flex-1">
      <InputGroupAddon><Globe /></InputGroupAddon>
      <InputGroupInput value={text} onChange={event => setText(event.target.value)} placeholder={t('openWebPage.placeholder')} aria-label={t('openWebPage.label')} spellCheck={false} inputMode="url" disabled={busy} />
    </InputGroup>
    <Button type="submit" size="sm" variant="outline" disabled={busy || !text.trim()}>{busy && <Spinner />}{t('openWebPage.open')}</Button>
  </form>;
}
