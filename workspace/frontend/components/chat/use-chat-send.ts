'use client';

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { ApiError, workspaceApi } from '@/lib/api';
import { capture } from '@/lib/analytics';
import { useT } from '@/lib/i18n';
import { dmSessionId } from '@/lib/dm';
import { toast } from 'sonner';
import { acknowledgeMessage } from '@/lib/optimistic-messages';
import { forgetFailedSend, newIdempotencyKey, registerFailedSend } from '@/lib/send-retry';
import { pendingResponderName, expectsAgentResponse, needsProactiveRouting } from '@/lib/pending-responder';
import type { WorkspaceAgent, WorkspaceMessage, WorkspaceSession } from '@/lib/types';
import type { PendingFile } from './chat-input';
import { citationFor } from './reply-citation';
import { threadPrivacyApplies } from './thread-privacy-control';
import { agentBusyInThread } from './use-queued-messages';
import { draftStore, normalizeAgentAddress } from './chat-message-cache';
import type { SetOptimisticMessages } from './use-thread-optimistic';
import type { SessionPendingEntry } from './use-pending-queue';

export type ReplyTargets = Record<string, WorkspaceMessage | undefined>;

/** Sends from the composer: optimistic echo, upload, routing and failure recovery. */
/** A file in the message could not be uploaded; the message itself was never sent. */
class UploadStageError extends Error {
  constructor(readonly filename: string, readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'UploadStageError';
  }
}

export function useChatSend({ currentSessionId, currentSession, currentUser, agents, displayMessages, dm, replyTarget, setReplyTargets, setOptimisticMessages, setPendingQueue, setScrollKey, setCurrentSessionId, markSessionUnarchived, forceRefresh, prevSessionIdRef, setCurrentDraft }: {
  currentSessionId: string | null;
  currentSession: WorkspaceSession | undefined;
  currentUser: { id: string; name: string };
  agents: WorkspaceAgent[];
  displayMessages: WorkspaceMessage[];
  dm: { isDM: boolean; counterpart: string | null; myAddr: string };
  replyTarget: WorkspaceMessage | undefined;
  setReplyTargets: Dispatch<SetStateAction<ReplyTargets>>;
  setOptimisticMessages: SetOptimisticMessages;
  setPendingQueue: Dispatch<SetStateAction<SessionPendingEntry[]>>;
  setScrollKey: Dispatch<SetStateAction<number>>;
  setCurrentSessionId: (sessionId: string) => void;
  markSessionUnarchived: (sessionId: string) => void;
  forceRefresh: () => void;
  prevSessionIdRef: MutableRefObject<string | null>;
  setCurrentDraft: (draft: string) => void;
}) {
  const t = useT();
  const { isDM, counterpart: dmCounterpart, myAddr } = dm;
  return useCallback(
    async (content: string, mentions: string[] = [], files: PendingFile[] = [], mentionedHumans: string[] = [],
      options: { replyTo?: WorkspaceMessage; metadata?: Record<string, unknown> } = {}) => {
      if (!currentSessionId) return;
      if (!currentUser.id || !currentUser.name.trim()) return;

      // A message sent from a button (not the composer) carries its own quote
      // and leaves the composer's reply and draft alone.
      const fromComposer = !options.replyTo;
      const replyingTo = options.replyTo ?? replyTarget;
      if (replyingTo?.senderType === 'agent') {
        const recipient = normalizeAgentAddress(replyingTo.senderAddress || replyingTo.senderName);
        if (recipient) mentions = [...new Set([...mentions, recipient])];
      }
      if (fromComposer) setReplyTargets(previous => ({ ...previous, [currentSessionId]: undefined }));
      // Create optimistic messages for instant feedback
      const timestamp = Date.now();
      const userContent = content || (files.length > 0 ? files.map((f) => f.file.name).join(', ') : '');
      const routingPending = needsProactiveRouting({
        content, mentions, mentionedHumans,
        participants: currentSession?.participants || [], humanCount: currentSession?.humanCount,
        responseMode: currentSession?.responseMode || 'proactive',
        direct: !threadPrivacyApplies(currentSessionId) || currentSessionId.startsWith('routines:') || currentSessionId.startsWith('task:'),
      });
      const userOptimisticMsg: WorkspaceMessage = {
        messageId: `optimistic-user-${timestamp}`,
        sessionId: currentSessionId,
        senderId: currentUser.id,
        senderName: currentUser.name,
        senderType: 'human',
        content: userContent,
        messageType: 'chat',
        mentions: [],
        targetAgents: null,
        createdAt: new Date().toISOString(),
        metadata: { ...(replyingTo ? { reply_to: citationFor(replyingTo) } : {}),
          ...(routingPending && !files.length ? { _routingPending: true } : {}) },
      };
      const loadingOptimisticMsg: WorkspaceMessage = {
        messageId: `optimistic-loading-${timestamp}`,
        sessionId: currentSessionId,
        // The waiting bubble is attributed to whoever will answer — always
        // someone in this thread, never the workspace-wide master.
        senderName: pendingResponderName({
          agents,
          participants: currentSession?.participants || [],
          master: currentSession?.master,
          mentions,
          dmCounterpart: isDM && dmCounterpart ? normalizeAgentAddress(dmCounterpart) : null,
        }),
        senderType: 'agent',
        content: '',
        messageType: 'loading',
        mentions: [],
        targetAgents: null,
        createdAt: new Date().toISOString(),
        metadata: {},
      };

      // Add optimistic messages immediately and scroll to bottom
      // People-only mentions and human DMs do not request an agent response.
      const expectResponse = expectsAgentResponse({
        content, mentions, mentionedHumans, dmCounterpart: isDM ? dmCounterpart : null,
        responseMode: threadPrivacyApplies(currentSessionId) && !currentSessionId.startsWith('routines:') ? currentSession?.responseMode || 'proactive' : undefined,
      });
      // An agent here that is mid-task will queue anything routed to it. The
      // routing result (below) confirms or clears this guess.
      const busyHere = new Set(isDM ? [] : agents
        .filter((a) => (currentSession?.participants || []).includes(a.agentName) && agentBusyInThread(a, currentSessionId, displayMessages))
        .map((a) => a.agentName));
      const mentionedAgents = mentions.map((m) => normalizeAgentAddress(m) || m);
      const maybeQueued = busyHere.size > 0 && !!userContent.trim()
        && (mentionedAgents.length ? mentionedAgents.some((name) => busyHere.has(name)) : mentionedHumans.length === 0);
      const pendingId = `pending-${timestamp}`;
      if (maybeQueued) {
        setPendingQueue((prev) => [...prev, { id: pendingId, sessionId: currentSessionId, content: userContent, sentAt: timestamp }]);
      }
      setOptimisticMessages((prev) => [
        // A send that failed stays, with its Retry and Edit, until the user acts on it.
        ...prev.filter((m) => m.sessionId !== currentSessionId || !!m.metadata?.send_status),
        userOptimisticMsg,
        ...(expectResponse && !maybeQueued ? [loadingOptimisticMsg] : []),
      ]);
      setScrollKey((k) => k + 1);

      // One key for every attempt at this message: a retry after a reply
      // that was lost (not a send that failed) stores it once.
      const idempotencyKey = newIdempotencyKey();
      // Each file is uploaded once across attempts: a retry after one upload of
      // several failed uploads only the ones still missing.
      type Attachment = { fileId: string; filename: string; contentType: string; url: string };
      const uploads: (Attachment | undefined)[] = files.map(() => undefined);
      let attachments: Attachment[] | undefined;
      const sessionId = currentSessionId;

      const deliver = async () => {
        // Upload files first, then send message with attachment metadata. A
        // DM's files are filed under its canonical `dm:<a>,<b>` name (a legacy
        // `human:user` session would name the wrong person), which keeps them
        // visible to the two parties only.
        if (files.length > 0 && !attachments) {
          const uploadChannel = isDM && dmCounterpart ? dmSessionId(myAddr, dmCounterpart) : sessionId;
          await Promise.all(files.map(async (pf, i) => {
            if (uploads[i]) return;
            try {
              const f = await workspaceApi.uploadFile(pf.file, uploadChannel);
              uploads[i] = { fileId: f.id, filename: f.filename, contentType: f.contentType, url: workspaceApi.getFileUrl(f.id) };
            } catch (cause) {
              throw new UploadStageError(pf.file.name, cause);
            }
          }));
          attachments = uploads.filter((a): a is Attachment => !!a);
        }
        const body = content || (attachments ? attachments.map((a) => a.filename).join(', ') : '');

        if (isDM && dmCounterpart) {
          // Direct message — targeted at the counterpart address, not a
          // channel. Mentions aren't supported in DMs.
          const sent = await workspaceApi.sendDirectMessage(dmCounterpart, body, currentUser.name, currentUser.id, myAddr, replyingTo?.messageId, options.metadata, attachments, idempotencyKey);
          setOptimisticMessages(prev => acknowledgeMessage(prev, userOptimisticMsg.messageId, loadingOptimisticMsg.messageId, sent, loadingOptimisticMsg));
          capture('message_sent', { dm: true });
          // A legacy `human:user` conversation: the new message is stored under
          // the viewer's own address, so follow it to the canonical session.
          const canonical = dmSessionId(myAddr, dmCounterpart);
          if (canonical !== sessionId) {
            // Other failed sends here move along with it rather than vanish with their Retry.
            setOptimisticMessages((prev) => prev.flatMap((m) => m.sessionId !== sessionId ? [m]
              : m.metadata?.send_status && m.messageId !== userOptimisticMsg.messageId ? [{ ...m, sessionId: canonical }] : []));
            setCurrentSessionId(canonical);
            return;
          }
          forceRefresh();
          return;
        }

        // Uploading is separate from classification. Start routing feedback
        // only when the message is ready to reach the router.
        if (routingPending && files.length) setOptimisticMessages(previous => previous.map(message =>
          message.messageId === userOptimisticMsg.messageId
            ? { ...message, metadata: { ...message.metadata, _routingPending: true } } : message));
        const sent = await workspaceApi.sendMessage(
          sessionId,
          body,
          currentUser.name,
          mentions.length > 0 ? mentions : undefined,
          attachments,
          currentUser.id,
          mentionedHumans.length > 0 ? mentionedHumans : undefined,
          replyingTo?.messageId,
          options.metadata,
          idempotencyKey,
        );
        if (sent.metadata?.thread_unarchived) markSessionUnarchived(sessionId);
        // Still queued only if routing picked a busy agent; otherwise show it now.
        const routedTo: string[] = Array.isArray(sent.metadata?.target_agents) ? sent.metadata.target_agents : [];
        const queuedNow = maybeQueued && routedTo.some((name) => busyHere.has(name));
        if (maybeQueued && !queuedNow) setPendingQueue((prev) => prev.filter((p) => p.id !== pendingId));
        // The server can also suppress replies (for example, the director rule).
        setOptimisticMessages(prev => acknowledgeMessage(prev, userOptimisticMsg.messageId, loadingOptimisticMsg.messageId, sent, queuedNow ? undefined : loadingOptimisticMsg));
        capture('message_sent', {
          has_attachments: (attachments?.length ?? 0) > 0,
          has_mentions: mentions.length > 0,
          attachment_count: attachments?.length ?? 0,
        });
        forceRefresh();
      };

      const markFailed = (failure: unknown) => {
        setPendingQueue((prev) => prev.filter((p) => p.id !== pendingId));
        // The message stays where it was, marked as not sent, with Retry on it:
        // dropping it made a failed send look like one that went through and
        // then vanished. Only the "…" waiting bubble goes.
        const err = failure instanceof UploadStageError ? failure.cause : failure;
        const reason = err instanceof ApiError && err.status === 401
          // Already retried with a refreshed sign-in (see WorkspaceApi.request):
          // this account may not post here, or its sign-in can't be renewed.
          ? t('chat.sendForbidden')
          : err instanceof ApiError && err.serverMessage ? err.serverMessage
          : err instanceof Error && err.message ? err.message : '';
        // Which step failed, and what Retry will do about it.
        const why = reason || t('delivery.noReason');
        const detail = failure instanceof UploadStageError ? t('delivery.uploadStageFailed', { name: failure.filename, reason: why })
          // No answer at all: the message may have been stored. Retry reuses
          // the same idempotency key, so it is never stored twice.
          : !(err instanceof ApiError) ? t('delivery.sendUncertain', { reason: why })
          : files.length > 0 ? t('delivery.submitStageFailed', { reason: why })
          : reason;
        setOptimisticMessages((prev) => prev.flatMap((m) => {
          if (m.messageId === loadingOptimisticMsg.messageId) return [];
          if (m.messageId !== userOptimisticMsg.messageId) return [m];
          return [{ ...m, metadata: { ...m.metadata, _routingPending: undefined, send_status: 'failed', ...(detail ? { send_error: detail } : {}) } }];
        }));
        // In view, the row says it; sent from a thread the user has since left, nothing else would.
        if (prevSessionIdRef.current !== sessionId) toast.error(t('delivery.sendFailedElsewhere'));
        registerFailedSend(userOptimisticMsg.messageId, {
          retry: async () => {
            // Back to how the first attempt looked: routing feedback, and the queue entry for a busy agent.
            setOptimisticMessages((prev) => prev.map((m) => m.messageId === userOptimisticMsg.messageId
              ? { ...m, metadata: { ...m.metadata, send_status: 'sending', send_error: undefined,
                ...(routingPending && !files.length ? { _routingPending: true } : {}) } } : m));
            if (maybeQueued) setPendingQueue((prev) => prev.some((p) => p.id === pendingId) ? prev
              : [...prev, { id: pendingId, sessionId, content: userContent, sentAt: Date.now() }]);
            await attempt();
          },
          edit: () => {
            forgetFailedSend(userOptimisticMsg.messageId);
            setOptimisticMessages((prev) => prev.filter((m) => m.messageId !== userOptimisticMsg.messageId));
            if (replyingTo && fromComposer) setReplyTargets(previous => ({ ...previous, [sessionId]: previous[sessionId] || replyingTo }));
            // Back into this thread's composer, unless a new draft is already there.
            if (content && !draftStore[sessionId]) {
              draftStore[sessionId] = content;
              if (prevSessionIdRef.current === sessionId) setCurrentDraft(content);
            }
          },
        });
      };

      const attempt = async () => {
        try {
          await deliver();
          forgetFailedSend(userOptimisticMsg.messageId);
        } catch (err) {
          markFailed(err);
        }
      };

      await attempt();
    },
    [replyTarget, currentSessionId, currentUser.id, currentUser.name, forceRefresh, agents, displayMessages, isDM, dmCounterpart, myAddr, setCurrentSessionId, currentSession?.participants, currentSession?.master, currentSession?.responseMode, currentSession?.humanCount] // eslint-disable-line react-hooks/exhaustive-deps
  );
}
