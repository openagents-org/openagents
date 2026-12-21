'use client';

import { BookmarkPlus, Reply } from 'lucide-react';
import type { ApprovalRequest, WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
import type { HandoffRecord } from '@/lib/handoff';
import { useT } from '@/lib/i18n';
import { AcentaStarterCards } from './acenta-starter-cards';
import { agentLabel } from '@/lib/helpers';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { MessageArtifacts } from '@/components/artifacts/message-artifacts';
import { Button } from '@/components/ui/button';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Message, MessageAvatar, MessageContent, MessageHeader } from '@/components/ui/message';
import { AgentOwnershipBadge, AgentSharingAction } from './agent-message-access';
import { ApprovalCard } from './approval-card';
import { CopyMessageButton } from './copy-message-button';
import { CopyMessageLink } from './copy-message-link';
import { HandoffCard } from './handoff-card';
import { LONG_AGENT_MESSAGE_CHARS, LongMessageContent } from './long-message-content';
import { MessageAttachments, type MessageAttachment } from './message-attachments';
import { CompletionAudience } from './message-audience';
import { ReplyCitation, type ReplyCitationData } from './reply-citation';
import { YumiAgentLocation } from './yumi-agent-location';
import { YumiSetupCards, yumiSetupCards } from './yumi-setup-cards';
import { messageModel } from './message-model';
import { ReplyUsage } from './reply-usage';

export interface AgentMessageRowProps {
  message: WorkspaceMessage;
  agents: WorkspaceAgent[];
  agent?: WorkspaceAgent;
  agentNames: string[];
  agentLabels: Record<string, string>;
  humanNames: Record<string, string>;
  selfMention?: string;
  timestamp: string | null;
  attachments: MessageAttachment[];
  approval: ApprovalRequest | null;
  handoff: HandoffRecord | null;
  displayContent: string;
  yumiWelcome: boolean;
  isLast: boolean;
  fallbackLabel?: string;
  onSuggestion?: (text: string, metadata?: Record<string, unknown>) => void;
  onReply?: (message: WorkspaceMessage) => void;
  /** Ask this agent to rewrite the message and save it to shared knowledge. */
  onSaveKnowledge?: (message: WorkspaceMessage) => void;
}

// Full-bleed, no bubble — ChatGPT's assistant turn. The avatar and name stay:
// a thread can have several agents, so the author still has to be readable.
export function AgentMessageRow({ message, agents, agent, agentNames, agentLabels, humanNames, selfMention, timestamp, attachments, approval, handoff, displayContent, yumiWelcome, isLast, fallbackLabel, onSuggestion, onReply, onSaveKnowledge }: AgentMessageRowProps) {
  const t = useT();
  const review = message.metadata?.review_handoff as { reviewers?: string[]; blocked?: string[] } | undefined;
  const attachedIds = attachments.map(item => item.fileId);
  const acentaWelcome = message.metadata?.acenta_welcome === true && /^acenta-[a-f0-9]{8}$/i.test(message.senderName);
  const suggestions = (isLast || acentaWelcome) && !yumiWelcome && onSuggestion && Array.isArray(message.metadata?.suggestions)
    ? message.metadata.suggestions.filter((entry): entry is string => typeof entry === 'string').slice(0, 4) : [];
  const welcomeLabel = acentaWelcome && typeof message.metadata?.agent_display_name === 'string'
    ? message.metadata.agent_display_name : null;

  return (
    <Message className="gap-3 py-2">
      <MessageAvatar className="self-start">
        <AgentAvatar name={message.senderName} size={32} />
      </MessageAvatar>
      <MessageContent className="gap-0.5">
        <MessageHeader className="flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="truncate text-sm font-semibold text-foreground">
            {fallbackLabel || (agent?.displayName || agent?.builtin ? agentLabel(agent) : welcomeLabel || message.senderName)}
          </span>
          {agent && <AgentOwnershipBadge agent={agent} model={messageModel(message, agent)} />}
          {timestamp && <span className="font-normal">{timestamp}</span>}
          <ReplyUsage usage={message.metadata?.usage} />
        </MessageHeader>
        <Bubble variant="ghost" className="w-full">
          <BubbleContent className="w-full overflow-visible">
            {approval ? (
              <ApprovalCard approval={approval} />
            ) : handoff ? (
              <>
                <HandoffCard handoff={handoff} agents={agents} agentNames={agentNames} agentLabels={agentLabels} />
                <MessageAttachments items={attachments} senderAgentName={message.senderName} />
                <MessageArtifacts content={message.content} attachedIds={attachedIds} />
              </>
            ) : (
              <>
                <ReplyCitation citation={message.metadata.reply_to as ReplyCitationData | undefined} />
                <LongMessageContent messageId={message.messageId} threshold={LONG_AGENT_MESSAGE_CHARS} content={displayContent} agentNames={agentNames} agentLabels={agentLabels} humanNames={humanNames} selfMention={selfMention} />
                <MessageAttachments items={attachments} senderAgentName={message.senderName} />
                <MessageArtifacts content={message.content} attachedIds={attachedIds} />
                {/* Setup steps Yumi attached; only the built-in may draw them. */}
                {agent?.builtin && <YumiSetupCards cards={yumiSetupCards(message.metadata)} />}
              </>
            )}

            {!approval && <CompletionAudience message={message} agents={agents} />}

            {review && <div className="mt-2 text-xs text-muted-foreground" role="status">
              {Array.isArray(review.reviewers) && review.reviewers.length > 0 && <p>{t('reviewHandoff.sent', { agents: review.reviewers.map(name => agentLabels[name] || name).join(', ') })}</p>}
              {Array.isArray(review.blocked) && review.blocked.length > 0 && <p>{t('reviewHandoff.blocked', { agents: review.blocked.map(name => agentLabels[name] || name).join(', ') })}</p>}
            </div>}

            {/* Tap-to-ask chips (e.g. Yumi's seeded welcome), as shadcn AI
                Elements Suggestion: one row that scrolls sideways. Only on the
                trailing message: once the user replies, the moment is over. */}
            {isLast && yumiWelcome && (
              <>
                <YumiAgentLocation onChoose={onSuggestion ? (method, label) => onSuggestion(label, { yumi_setup: method }) : undefined} />
                {onSuggestion && (
                  <Button variant="outline" size="sm" className="mt-2" onClick={() => onSuggestion(t('yumiOnboarding.tourPrompt'))}>
                    {t('yumiOnboarding.tourAction')}
                  </Button>
                )}
              </>
            )}
            {suggestions.length > 0 && acentaWelcome && onSuggestion && (
              <AcentaStarterCards agentName={message.senderName} suggestions={suggestions} onSuggestion={onSuggestion} />
            )}
            {suggestions.length > 0 && !acentaWelcome && (
              <div className="mt-2.5 flex scroll-fade-x no-scrollbar gap-2 overflow-x-auto overscroll-x-contain">
                {suggestions.map((s) => (
                  <Button key={s} variant="outline" size="sm" className="shrink-0" onClick={() => onSuggestion?.(s)}>
                    {s}
                  </Button>
                ))}
              </div>
            )}

            {/* Action bar — revealed on hover, as in ChatGPT */}
            <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
              {onReply && !approval && !message.messageId.startsWith('optimistic-') && (
                <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => onReply(message)} aria-label={t('reactions.reply')}>
                  <Reply data-icon="inline-start" />{t('reactions.reply')}
                </Button>
              )}
              {onSaveKnowledge && !approval && !handoff && displayContent.trim() && !message.messageId.startsWith('optimistic-') && (
                <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => onSaveKnowledge(message)} aria-label={t('reactions.saveKnowledge')}>
                  <BookmarkPlus data-icon="inline-start" />{t('reactions.saveKnowledge')}
                </Button>
              )}
              <AgentSharingAction agentName={message.senderName} />
              <CopyMessageLink messageId={message.messageId} />
              <CopyMessageButton text={displayContent} />
            </div>
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}
