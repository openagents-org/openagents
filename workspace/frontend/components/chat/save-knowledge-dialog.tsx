'use client';

import { useState } from 'react';
import { BookmarkPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/responsive-dialog';
import { agentLabel } from '@/lib/helpers';
import { useT } from '@/lib/i18n';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
import { normalizeAgentAddress } from './chat-message-cache';

const EXCERPT_CHARS = 160;

/** The request "Save as knowledge" posts in the thread, and to whom. */
export function saveKnowledgeRequest(message: WorkspaceMessage, t: ReturnType<typeof useT>) {
  const agentName = normalizeAgentAddress(message.senderAddress || message.senderName);
  const flat = message.content.replace(/\s+/g, ' ').trim();
  const excerpt = flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS)}…` : flat;
  const text = agentName ? t('reactions.saveKnowledgePrompt', { agent: agentName, id: message.messageId, excerpt }) : '';
  return { agentName, excerpt, text };
}

/**
 * "Save as knowledge" is a chat message sent under your name, asking the
 * agent to write the entry. Sent on one click, it showed up as a message with
 * your avatar that you did not remember writing; this says what will be sent,
 * and to whom, before anything is.
 */
export function SaveKnowledgeDialog({ message, agents, onClose, onSend }: {
  message: WorkspaceMessage | null;
  agents: WorkspaceAgent[];
  onClose: () => void;
  onSend: (text: string, agentName: string, message: WorkspaceMessage) => Promise<void> | void;
}) {
  const t = useT();
  const [sending, setSending] = useState(false);
  const request = message ? saveKnowledgeRequest(message, t) : null;
  const agent = request?.agentName ? agents.find((a) => a.agentName === request.agentName) : undefined;

  const confirm = async () => {
    if (!message || !request?.agentName || sending) return;
    setSending(true);
    try {
      await onSend(request.text, request.agentName, message);
      onClose();
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={!!message} onOpenChange={(open) => { if (!open && !sending) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('reactions.saveKnowledge')}</DialogTitle>
          <DialogDescription>
            {t('reactions.saveKnowledgeExplain', { agent: agent ? agentLabel(agent) : request?.agentName ?? '' })}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 text-sm">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reactions.saveKnowledgeSource')}</span>
            <blockquote className="border-l-2 border-border pl-3 text-muted-foreground">{request?.excerpt}</blockquote>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reactions.saveKnowledgeRequest')}</span>
            <p className="rounded-md bg-muted px-3 py-2 text-xs whitespace-pre-wrap">{request?.text}</p>
          </div>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={sending}>{t('common.cancel')}</Button>
          </DialogClose>
          <Button onClick={() => void confirm()} disabled={sending || !request?.agentName}>
            <BookmarkPlus data-icon="inline-start" />
            {t('reactions.saveKnowledgeConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
