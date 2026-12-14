'use client';

import { useMemo } from 'react';
import { ArrowLeft, Eye } from 'lucide-react';
import { GuestThreadView } from '@/components/guest-thread/guest-thread-view';
import { Button } from '@/components/ui/button';
import { useJamFileReader } from './jam-file-preview';
import type { Draft, JamSelection } from './jam-setup';
import type { GuestThreadInfo } from '@/lib/guest-thread-api';
import { EMPTY_RESOURCES, type ShareFile, type ShareResourceSource } from '@/lib/share-resources';
import type { WorkspaceMessage } from '@/lib/types';
import { useT } from '@/lib/i18n';

const TYPES: Record<string, string> = {
  html: 'text/html', htm: 'text/html', md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
};
const typeOf = (file: string) => TYPES[file.split('.').pop()?.toLowerCase() || ''] || 'application/octet-stream';

/** The jam as the server will make it from this selection: what `describe` answers for a guest. */
export function previewInfo(draft: Draft, selection: JamSelection): GuestThreadInfo {
  const owner = (selection.owner_name || '').trim();
  const cloud = selection.hosting === 'cloud';
  return {
    thread: { name: 'preview', title: selection.title || null, responseMode: 'proactive' },
    workspace: { name: '' },
    owner: { name: owner || 'Owner', named: !!owner },
    agents: [{ name: selection.agent_name || draft.agent_name, displayName: null, type: draft.agent_type, online: true,
      ...(cloud ? { cloud: true, copyStatus: 'ready' as const } : {}) }],
    expiresAt: null,
    canPost: selection.guests_can_post,
    approvalMode: selection.guest_agent_access === 'approval' ? 'owner' : selection.guest_agent_access === 'off' ? 'off' : 'none',
    access: selection.access,
    allowGuestAgents: selection.guests_can_bring_agents,
    guest: null,
  };
}

/** The messages the jam starts with: the kept topics (or, in an older draft, excerpts), then the opening line. */
export function previewMessages(draft: Draft, selection: JamSelection, at: string): WorkspaceMessage[] {
  const agent = selection.agent_name || draft.agent_name;
  const owner = (selection.owner_name || '').trim() || 'Owner';
  const message = (id: string, byAgent: boolean, content: string, kind: string): WorkspaceMessage => ({
    messageId: `preview-${id}`, sessionId: 'preview', senderType: byAgent ? 'agent' : 'human', senderName: byAgent ? agent : owner,
    senderAddress: byAgent ? `openagents:${agent}` : 'human:owner', content, mentions: [], targetAgents: null, messageType: 'chat',
    metadata: { share_seed: true, share_seed_kind: kind, ...(byAgent ? {} : { share_owner: true }) }, createdAt: at,
  });
  const out = selection.excerpts.map((i) => {
    const item = draft.excerpts[i];
    return message(String(i), item.author === 'agent', item.text, /^##\s/.test(item.text.trim()) ? 'topic' : 'excerpt');
  });
  if ((selection.intro || '').trim()) out.push(message('intro', true, selection.intro!.trim(), 'intro'));
  return out;
}

/**
 * "Preview as guest" on the setup page: the real guest page, read-only, fed from the draft
 * (nothing exists on the server yet). `draft.excerpts` holds the topics as they are now edited.
 */
export function JamGuestReview({ draft, selection, back }: { draft: Draft; selection: JamSelection; back: () => void }) {
  const t = useT();
  const read = useJamFileReader();
  const at = useMemo(() => new Date().toISOString(), []);
  const info = useMemo(() => previewInfo(draft, selection), [draft, selection]);
  const messages = useMemo(() => previewMessages(draft, selection, at), [draft, selection, at]);
  const names = selection.files.map((i) => draft.files[i]);
  const filesKey = names.join('\n');
  const source = useMemo<ShareResourceSource>(() => {
    const files: ShareFile[] = names.map((name) => ({ id: name, name, path: name, contentType: typeOf(name), size: 0, createdAt: at,
      uploadedBy: `openagents:${selection.agent_name || draft.agent_name}` }));
    const bytes = async (id: string) => {
      const blob = await read(id);
      return new Response(blob, { headers: { 'Content-Type': blob.type || typeOf(id) } });
    };
    return {
      key: `preview:${filesKey}`,
      fetchResources: async () => ({ ...EMPTY_RESOURCES, files }),
      fetchFile: bytes,
      fetchScreenshot: async () => { throw new Error('no screenshot'); },
    };
  }, [filesKey, read, at]); // eslint-disable-line react-hooks/exhaustive-deps
  return <section className="flex h-full min-h-0 flex-col" data-jam-guest-review="">
    <div className="flex shrink-0 items-center justify-between border-b bg-muted/40 px-3 py-2 sm:px-4">
      <Button type="button" variant="outline" size="sm" onClick={back} autoFocus><ArrowLeft />{t('jamSetup.backToSelection')}</Button>
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><Eye size={14} /> {t('jamSetup.guestPreview')}</span>
    </div>
    <div className="min-h-0 flex-1">
      <GuestThreadView preview info={info} messages={messages} hasOlder={false} sendTick={0}
        send={() => 'sent'} retry={() => {}} resourceSource={source} frameClassName="h-full" />
    </div>
  </section>;
}
