'use client';

import { useLayoutEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import type { WorkspaceMessage } from '@/lib/types';
import { normalizeAgentAddress } from './chat-message-cache';
import type { ReplyTargets, useChatSend } from './use-chat-send';

interface MessageListActionsInput {
  currentSessionId: string | null;
  currentDraft: string;
  handleDraftChange: (draft: string) => void;
  setReplyTargets: Dispatch<SetStateAction<ReplyTargets>>;
  focusComposer: () => void;
  handleSend: ReturnType<typeof useChatSend>;
}

/**
 * The message list's reply / mention / suggestion actions, with identities that
 * never change. They read the draft, which changes on every keystroke; built
 * inline, they were new functions on every keystroke, so every visible message
 * row re-rendered while the person typed, and a thread holding long messages
 * made typing lag.
 */
export function useMessageListActions(input: MessageListActionsInput) {
  const latest = useRef(input);
  useLayoutEffect(() => { latest.current = input; });

  return useMemo(() => {
    const appendMention = (email: string) => {
      const { currentDraft, handleDraftChange } = latest.current;
      const separator = currentDraft && !/\s$/.test(currentDraft) ? ' ' : '';
      handleDraftChange(`${currentDraft}${separator}@${email} `);
    };
    return {
      onReply: (message: WorkspaceMessage) => {
        const { currentSessionId, currentDraft, setReplyTargets, focusComposer } = latest.current;
        if (!currentSessionId) return;
        setReplyTargets((previous) => ({ ...previous, [currentSessionId]: message }));
        const email = message.senderType === 'agent'
          ? normalizeAgentAddress(message.senderAddress || message.senderName)
          : (message.senderAddress || '').replace(/^human:/, '');
        if (email && (message.senderType === 'agent' || email.includes('@')) && !currentDraft.includes(`@${email}`)) appendMention(email);
        focusComposer();
      },
      onMentionPerson: (email: string) => {
        appendMention(email);
        latest.current.focusComposer();
      },
      onSuggestion: (text: string, metadata?: Record<string, unknown>) => {
        void latest.current.handleSend(text, [], [], [], metadata ? { metadata } : {});
      },
    };
  }, []);
}
