'use client';

import { toast } from 'sonner';

import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@/components/ui/dialog';
import { ChatMessages } from '@/components/chat/chat-messages';
import { ChatInput, type PendingFile } from '@/components/chat/chat-input';
import { RoutineDialog } from '@/components/routines/routine-dialog';
import { useWorkspace } from '@/lib/workspace-context';
import { useT } from '@/lib/i18n';
import { useMessagePolling } from '@/hooks/use-polling';
import { workspaceApi } from '@/lib/api';
import { ListOrdered, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import type { WorkspaceMessage, WorkspaceSession } from '@/lib/types';
import { pendingResponderName, expectsAgentResponse } from '@/lib/pending-responder';
import { normalizeAgentAddress } from '@/components/chat/chat-message-cache';
import { ThreadRowMenu } from '@/components/threads/thread-row-menu';
import { usePendingQueue } from '@/components/chat/use-pending-queue';
import { agentBusyInThread, arrangeQueuedMessages, queueHolder, useQueuedMessages } from '@/components/chat/use-queued-messages';
import { QueuedMessageCards } from '@/components/chat/queued-message-cards';
import { ArtifactContent } from '@/components/artifacts/artifact-content';
import { ArtifactFileActions } from '@/components/artifacts/artifact-file-actions';
import { ArtifactShareButton, type ShareableArtifact } from '@/components/artifacts/artifact-share-button';
import { takeArtifactOpens, type ArtifactReference } from '@/lib/thread-artifacts';
import { projectDisplayName } from '@/lib/web-projects';
import { basename } from '@/components/files/file-utils';

interface MonitorOverlayProps {
  sessionId: string;
  session: WorkspaceSession;
  /** Pre-loaded messages for instant display (from grid cache). */
  initialMessages?: WorkspaceMessage[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The composer's text, kept by the grid so voice dictation can add to it. */
  draft?: string;
  onDraftChange?: (draft: string) => void;
  /** Set to this thread's send while it is open, so a spoken "send" goes the same way as the Send button. */
  sendRef?: MutableRefObject<((text: string) => void) | null>;
  /** The hold-to-talk microphone, shown beside Send: the wall's own Voice button is behind this view. */
  talkButton?: ReactNode;
}

export function MonitorOverlay({ sessionId, session, initialMessages, open, onOpenChange, draft, onDraftChange, sendRef, talkButton }: MonitorOverlayProps) {
  const { agents, files, knowledge, browserTabs, currentUser, activeSessionIds, stoppingSessionIds, stopAllAgents, renameSession, createRoutine, markSessionUnarchived } = useWorkspace();
  const t = useT();
  const [showCreateRoutine, setShowCreateRoutine] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);
  const { messages, loading, forceRefresh, generation, loadOlder, hasOlder, loadingOlder } = useMessagePolling({
    sessionId: open ? sessionId : null,
    initialMessages,
  });

  const [optimisticMessages, setOptimisticMessages] = useState<WorkspaceMessage[]>([]);

  // A file, web project, document or browser opened from this thread shows
  // beside the conversation, here. The threads view's preview panel is
  // behind this full-screen thread, so opening one there showed nothing.
  const [artifact, setArtifact] = useState<ArtifactReference | null>(null);
  useEffect(() => {
    if (!open) return;
    return takeArtifactOpens(setArtifact);
  }, [open]);
  useEffect(() => { setArtifact(null); }, [sessionId]);
  const artifactTitle = useMemo(() => {
    if (!artifact) return '';
    if (artifact.kind === 'file') {
      const file = files.find((f) => f.id === artifact.id);
      return file ? projectDisplayName(basename(file.filename), file.contentType) : '';
    }
    if (artifact.kind === 'knowledge') return knowledge.find((k) => k.id === artifact.id)?.title || '';
    const tab = browserTabs.find((b) => b.id === artifact.id);
    return tab?.title || tab?.url || '';
  }, [artifact, files, knowledge, browserTabs]);
  const [scrollKey, setScrollKey] = useState(0);
  const [focusKey, setFocusKey] = useState(0);

  // Scroll to bottom when backfill replaces messages
  useEffect(() => {
    if (generation > 0) setScrollKey((k) => k + 1);
  }, [generation]);
  const displayMessages = useMemo(() => [...messages, ...optimisticMessages], [messages, optimisticMessages]);

  // The thread opens on what its tile had: the last 50 events, steps
  // included, which is often a single reply. Fetch one page of earlier
  // messages straight away so there is a conversation to scroll through;
  // scrolling up (or "Load older messages") fetches the rest.
  const backfilledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) { backfilledRef.current = null; return; }
    if (!hasOlder || loadingOlder || backfilledRef.current === sessionId) return;
    backfilledRef.current = sessionId;
    void loadOlder().then(() => setScrollKey((k) => k + 1));
  }, [open, sessionId, hasOlder, loadingOlder, loadOlder]);

  // The message queue, exactly as the chat window keeps it: a message sent
  // while an agent here is busy waits in the queue row above the composer
  // (where it can be cancelled) instead of sitting in the log as if it had
  // been read, and returns to the log where the agent starts on it.
  const { sessionPendingQueue, setPendingQueue } = usePendingQueue(sessionId);
  const chatLogMessages = useMemo(
    () => arrangeQueuedMessages(displayMessages, sessionPendingQueue, queueHolder(agents, sessionId, displayMessages)),
    [displayMessages, sessionPendingQueue, agents, sessionId],
  );
  const { queued, cancel: cancelQueued } = useQueuedMessages(sessionId, displayMessages, sessionPendingQueue, agents);

  // Clear optimistic messages progressively:
  // 1. Remove optimistic user msg once the real user message arrives from the server
  // 2. Remove optimistic loading indicator once any real agent message arrives after the user msg
  useEffect(() => {
    if (optimisticMessages.length === 0) return;
    let updated = [...optimisticMessages];

    // Check if the real user message has arrived
    const optimisticUser = updated.find((m) => m.messageId.startsWith('optimistic-user-'));
    if (optimisticUser) {
      const realUserFound = messages.some(
        (m) => m.senderType !== 'agent' && m.content === optimisticUser.content
      );
      if (realUserFound) {
        updated = updated.filter((m) => !m.messageId.startsWith('optimistic-user-'));
      }
    }

    // Check if a real agent message has arrived AFTER the user message — clear loading indicator
    const optimisticLoading = updated.find((m) => m.messageId.startsWith('optimistic-loading-'));
    if (optimisticLoading) {
      const userMsgIdx = messages.findIndex(
        (m) => m.senderType !== 'agent' && m.content === optimisticLoading.metadata?._userContent
      );
      const hasAgentAfterUser = userMsgIdx >= 0 && messages.slice(userMsgIdx + 1).some(
        (m) => m.senderType === 'agent'
      );
      if (hasAgentAfterUser) {
        updated = updated.filter((m) => !m.messageId.startsWith('optimistic-loading-'));
      }
    }

    if (updated.length !== optimisticMessages.length) {
      setOptimisticMessages(updated);
    }
  }, [messages, optimisticMessages]);

  // Reset state when overlay opens/closes
  const prevOpenRef = useRef(open);
  useEffect(() => {
    if (open !== prevOpenRef.current) {
      setOptimisticMessages([]);
      setEditingTitle(false);
      if (open) setFocusKey((k) => k + 1);
      prevOpenRef.current = open;
    }
  }, [open]);

  const startEditingTitle = () => {
    setTitleDraft(session.title || '');
    setEditingTitle(true);
    setTimeout(() => titleInputRef.current?.select(), 0);
  };

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== session.title) {
      renameSession(sessionId, trimmed);
    }
  };

  const handleSend = useCallback(
    async (content: string, mentions: string[] = [], files: PendingFile[] = [], mentionedHumans: string[] = []) => {
      if (!currentUser.id || !currentUser.name.trim()) return;

      // Optimistic messages
      const timestamp = Date.now();
      const userContent = content || (files.length > 0 ? files.map((f) => f.file.name).join(', ') : '');
      const userOptimisticMsg: WorkspaceMessage = {
        messageId: `optimistic-user-${timestamp}`,
        sessionId,
        senderId: currentUser.id,
        senderName: currentUser.name,
        senderType: 'human',
        content: userContent,
        messageType: 'chat',
        mentions: [],
        targetAgents: null,
        createdAt: new Date().toISOString(),
        metadata: {},
      };

      const loadingOptimisticMsg: WorkspaceMessage = {
        messageId: `optimistic-loading-${timestamp}`,
        sessionId,
        senderName: pendingResponderName({
          agents,
          participants: session.participants || [],
          master: session.master,
          mentions,
        }),
        senderType: 'agent',
        content: '',
        messageType: 'loading',
        mentions: [],
        targetAgents: null,
        createdAt: new Date().toISOString(),
        metadata: { _userContent: userContent },
      };

      // An agent here that is mid-task will queue anything routed to it; the
      // routing result below confirms or clears this guess (as in useChatSend).
      const busyHere = new Set(agents
        .filter((a) => (session.participants || []).includes(a.agentName) && agentBusyInThread(a, sessionId, displayMessages))
        .map((a) => a.agentName));
      const mentionedAgents = mentions.map((m) => normalizeAgentAddress(m) || m);
      const maybeQueued = busyHere.size > 0 && !!userContent.trim()
        && (mentionedAgents.length ? mentionedAgents.some((name) => busyHere.has(name)) : mentionedHumans.length === 0);
      const pendingId = `pending-${timestamp}`;
      if (maybeQueued) {
        setPendingQueue((prev) => [...prev, { id: pendingId, sessionId, content: userContent, sentAt: timestamp }]);
      }

      setOptimisticMessages([
        userOptimisticMsg,
        ...(!maybeQueued && expectsAgentResponse({ content, mentions, mentionedHumans, responseMode: /^(?:dm|routines?|task):/.test(sessionId) ? undefined : session.responseMode || 'proactive' }) ? [loadingOptimisticMsg] : []),
      ]);
      setScrollKey((k) => k + 1);

      try {
        let attachments: { fileId: string; filename: string; contentType: string; url: string }[] | undefined;
        if (files.length > 0) {
          const uploaded = await Promise.all(
            files.map((pf) => workspaceApi.uploadFile(pf.file, sessionId))
          );
          attachments = uploaded.map((f) => ({
            fileId: f.id,
            filename: f.filename,
            contentType: f.contentType,
            url: workspaceApi.getFileUrl(f.id),
          }));
        }

        const sent = await workspaceApi.sendMessage(
          sessionId,
          content || (attachments ? attachments.map((a) => a.filename).join(', ') : ''),
          currentUser.name,
          mentions.length > 0 ? mentions : undefined,
          attachments,
          currentUser.id,
          mentionedHumans.length > 0 ? mentionedHumans : undefined,
        );
        if (sent.metadata?.thread_unarchived) markSessionUnarchived(sessionId);
        if (sent.metadata?.router_unavailable) toast.warning(t('responseMode.routerUnavailable'));
        // Still queued only if routing picked a busy agent; otherwise show it now.
        const routedTo: string[] = Array.isArray(sent.metadata?.target_agents) ? sent.metadata.target_agents : [];
        if (maybeQueued && !routedTo.some((name) => busyHere.has(name))) {
          setPendingQueue((prev) => prev.filter((p) => p.id !== pendingId));
        }
        if (Array.isArray(sent.metadata?.target_agents) && sent.metadata.target_agents.includes('__no_response__')) {
          setOptimisticMessages((prev) => prev.filter((m) => m.messageId !== loadingOptimisticMsg.messageId));
        }
        forceRefresh();
      } catch {
        setPendingQueue((prev) => prev.filter((p) => p.id !== pendingId));
        setOptimisticMessages([]);
      }
    },
    [sessionId, currentUser.id, currentUser.name, forceRefresh, agents, session.participants, session.master, session.responseMode, displayMessages, setPendingQueue]
  );

  useEffect(() => {
    if (!sendRef) return;
    sendRef.current = (text) => { void handleSend(text); };
    return () => { sendRef.current = null; };
  }, [sendRef, handleSend]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent variant="fullscreen" className="flex flex-col p-0 gap-0" showCloseButton>
        <DialogTitle className="sr-only">{session.title || t('monitor.threadFallback')}</DialogTitle>

        {/* Header — pr-12 leaves room for the absolute-positioned close button */}
        <div className="flex shrink-0 items-center gap-3 border-b py-3 pr-12 pl-5">
          {editingTitle ? (
            <Input
              ref={titleInputRef}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitTitle();
                if (e.key === 'Escape') setEditingTitle(false);
              }}
              aria-label={t('header.clickToRename')}
              className="h-8 max-w-75 min-w-0 flex-1 text-sm font-semibold"
              autoFocus
            />
          ) : (
            <h2 className="flex min-w-0 flex-1">
              <WithTooltip label={t('header.clickToRename')}>
                <Button variant="ghost" size="sm" onClick={startEditingTitle} className="-mx-1 min-w-0 shrink px-1 text-sm font-semibold">
                  <span className="truncate">{session.title || t('monitor.threadFallback')}</span>
                </Button>
              </WithTooltip>
            </h2>
          )}
          {/* Stop button — visible when a Claude agent is working */}
          {(() => {
            const masterName = session.master;
            const masterAgent = masterName ? agents.find((a) => a.agentName === masterName) : null;
            const isClaude = masterAgent?.agentType === 'claude';
            const isWorking = activeSessionIds.has(sessionId);
            const isStopping = stoppingSessionIds.has(sessionId);
            if (!isClaude || (!isWorking && !isStopping)) return null;
            return (
              <Button variant="destructive" size="sm" onClick={() => stopAllAgents(sessionId)} disabled={isStopping} className="shrink-0">
                <Square data-icon="inline-start" className="fill-current" />
                {isStopping ? t('chat.stopping') : t('chat.stop')}
              </Button>
            );
          })()}
          {/* The thread's own menu, as on its row in the thread list: rename,
              fork, pin, star, archive, delete. A fork opens here in place of
              this thread; deleting closes the overlay. */}
          <ThreadRowMenu session={session} />
        </div>

        <div className="flex min-h-0 flex-1">
        {/* Messages — marked as a thread conversation so links to files and
            documents in it open as artifacts, as they do in the chat window. */}
        <div data-thread-conversation className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${artifact ? 'hidden md:flex' : 'flex'}`}>
          {loading && messages.length === 0 ? (
            <div className="flex items-center justify-center flex-1">
              <Spinner className="size-6 text-muted-foreground" />
            </div>
          ) : (
            <ChatMessages
              messages={chatLogMessages}
              agents={agents}
              scrollKey={scrollKey}
              loadOlder={loadOlder}
              hasOlder={hasOlder}
              loadingOlder={loadingOlder}
              className="flex-1 overflow-y-auto px-5 py-3"
            />
          )}

          {/* Input */}
          <div className="px-4 py-3 border-t">
            <div className="max-w-3xl mx-auto w-full">
              {queued.length > 0 && (
                <section aria-label={t('threadResources.queue')} className="mb-2">
                  <h3 className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <ListOrdered className="size-3.5" />
                    {t('threadResources.queue')}
                    <span className="tabular-nums">{queued.length}</span>
                  </h3>
                  <ul className="flex snap-x gap-2 overflow-x-auto pb-1">
                    <QueuedMessageCards queued={queued} onCancel={(queueId) => void cancelQueued(queueId)} />
                  </ul>
                </section>
              )}
              <ChatInput conversationId={sessionId} onSend={handleSend} agents={agents} draft={draft} onDraftChange={onDraftChange} disabled={!currentUser.name.trim()} focusKey={focusKey} onCreateRoutine={() => setShowCreateRoutine(true)} trailing={talkButton} />
            </div>
          </div>
        </div>
        {artifact && (
          <aside data-artifact-preview aria-label={t('artifactPanel.title')} className="flex min-h-0 min-w-0 flex-1 flex-col border-l bg-background">
            <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
              <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={artifactTitle}>{artifactTitle || t('artifactPanel.title')}</span>
              {/* Download and Share, as the thread's own artifact panel offers:
                  a file an agent produced can leave the conversation from here. */}
              <ArtifactFileActions artifact={artifact} />
              {artifact.kind !== 'browser' && (
                <ArtifactShareButton choices={[{ ref: artifact as ShareableArtifact['ref'], title: artifactTitle || t('artifactPanel.title') }]} selected={artifact} />
              )}
              <WithTooltip label={t('artifactPanel.close')}>
                <Button variant="ghost" size="icon-sm" aria-label={t('artifactPanel.close')} onClick={() => setArtifact(null)}>
                  <X />
                </Button>
              </WithTooltip>
            </header>
            <div className="min-h-0 flex-1">
              <ArtifactContent key={`${artifact.kind}:${artifact.id}`} artifact={artifact} revision={0} />
            </div>
          </aside>
        )}
        </div>
      </DialogContent>

      <RoutineDialog
        open={showCreateRoutine}
        onOpenChange={setShowCreateRoutine}
        agents={agents}
        conversationHistory={(() => {
          if (!messages.length) return undefined;
          const recent = messages.filter((m) => m.messageType === 'chat').slice(-20);
          if (!recent.length) return undefined;
          return recent.map((m) => `${m.senderName}: ${m.content}`).join('\n');
        })()}
        onCreateRoutine={createRoutine}
      />
    </Dialog>
  );
}
