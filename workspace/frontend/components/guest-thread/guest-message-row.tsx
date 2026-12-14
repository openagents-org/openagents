'use client';

import { JamTag } from '@/components/jam/jam-work';
import { createContext, memo, useContext, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { CopyMessageButton } from '@/components/chat/copy-message-button';
import { HumanAvatarFace } from '@/components/chat/human-avatar-face';
import { humanColor } from '@/lib/human-color';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { MessageAttachments, attachmentsFromMetadata, type AttachmentSource } from '@/components/chat/message-attachments';
import { ConversationBadge, RoutedAgentBadge } from '@/components/chat/routing-badge';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button } from '@/components/ui/button';
import { Message, MessageContent, MessageHeader } from '@/components/ui/message';
import { useFormatters, useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { formatMicros, isOptimistic, jamRunOf, mentionsAgent, senderIdentity, type ThreadViewer } from '@/lib/guest-thread';
import { shareRequestOf, type ShareRequestStatus } from '@/lib/share-requests';
import { ShareRequestStatusView, type DecideRequest } from './share-request-status';

/** The workspace's person avatar (same seed → same colour), without the team
 * roster lookup a guest can't make. */
/** Up to two letters for a person without a picture: first and last name, or the start of a single name. */
export function initialsOf(name: string | null | undefined): string {
  const words = (name || '').replace(/\(.*?\)/g, ' ').split(/[\s._@-]+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (!words.length) return '';
  const first = [...words[0]][0] ?? '';
  const last = words.length > 1 ? [...words[words.length - 1]][0] ?? '' : '';
  return (first + last).toUpperCase();
}

/** A person in a jam: their picture, or their initials on a colour that stays theirs. */
export function PersonAvatar({ seed, name, className }: { seed: string; name?: string | null; className?: string }) {
  const url = useContext(JamAvatarsContext).get(seed);
  const [failed, setFailed] = useState<string | null>(null);
  const shown = url && failed !== url ? url : null;
  const initials = shown ? '' : initialsOf(name);
  if (!initials) return <HumanAvatarFace seed={seed} url={shown} onError={() => setFailed(url ?? null)} className={className} />;
  return (
    <span className={cn('flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full text-[0.68rem] font-semibold leading-none text-neutral-900 select-none', className)}
      style={{ backgroundColor: humanColor(seed) }} aria-hidden="true" data-person-initials={initials}>
      {initials}
    </span>
  );
}

/** Profile pictures by avatar seed (the owner's, each guest's), for every PersonAvatar under it. */
export const JamAvatarsContext = createContext<ReadonlyMap<string, string>>(new Map());

interface GuestMessageRowProps {
  message: WorkspaceMessage;
  agents: WorkspaceAgent[];
  agentNames: string[];
  agentLabels: Record<string, string>;
  currentGuestId: string | null;
  /** Who is looking; overrides `currentGuestId` (the owner page passes this). */
  viewer?: ThreadViewer;
  showTime?: boolean;
  /** Show who a person's message went to ("→ Claude Code" / "→ Conversation"). */
  showAudience?: boolean;
  onRetry?: (localId: string) => void;
  /** A held request's status as decided so far (overrides the message's own snapshot). */
  requestStatus?: ShareRequestStatus;
  /** Owner page: approve or decline a held request. */
  onDecide?: DecideRequest;
  /** Who approves requests ("Waiting for Raphael's approval"). */
  ownerName?: string;
  /** Where each agent runs now, by name ("On Alex’s computer", "Cloud copy"), shown on its replies. */
  agentPlaces?: Record<string, string>;
  /** Link-scoped bytes for the message's attachments; without it attachments aren't shown. */
  attachmentSource?: AttachmentSource;
  /** File name → open it: inline code naming a jam file becomes a link to it. */
  fileRefs?: Record<string, () => void>;
  /** People in the jam (name → name): "@Maya" renders as a mention; `selfName` stronger. */
  humanNames?: Record<string, string>;
  selfName?: string;
}

/**
 * One message, rendered with the same building blocks and classes as the
 * workspace's HumanMessageRow / AgentMessageRow (which need the workspace
 * context, reactions and roster a guest doesn't have).
 */
export const GuestMessageRow = memo(function GuestMessageRow({ message, agents, agentNames, agentLabels, currentGuestId, viewer, showTime = true, showAudience = false, onRetry, requestStatus, onDecide, ownerName = '', agentPlaces, attachmentSource, fileRefs, humanNames, selfName }: GuestMessageRowProps) {
  const t = useT();
  const { formatTime, formatNumber } = useFormatters();
  const who = senderIdentity(message, agents, viewer ?? currentGuestId);
  const isAgent = who.kind === 'agent';
  const timestamp = showTime && message.createdAt ? formatTime(message.createdAt) : null;
  const sendStatus = message.metadata?.send_status as 'sending' | 'failed' | undefined;
  const sendError = message.metadata?.send_error as string | undefined;
  const pending = isOptimistic(message);
  const attachments = attachmentsFromMetadata(message.metadata);
  const askedAgent = !isAgent ? agents.find((a) => mentionsAgent(message.content, a.agentName)) : undefined;
  const held = !isAgent ? shareRequestOf(message) : null;
  const heldAgent = held ? (askedAgent ?? agents[0]) : undefined;
  // A cloud copy's reply: what the request cost and whose credits paid (nothing when it was free).
  const run = isAgent ? jamRunOf(message) : null;
  const paid = run && run.costMicros > 0 ? run : null;
  // What was shared from the owner's session wasn't produced in the jam: it carries no place.
  const seeded = !!(message.metadata as Record<string, unknown> | undefined)?.share_seed;
  const place = isAgent && !seeded ? (run ? t(run.live ? 'jamFork.livePost' : 'jamCopy.label') : agentPlaces?.[message.senderName] ?? null) : null;

  return (
    <Message className={cn('py-[9px]', sendStatus === 'sending' && 'opacity-70')} data-guest-message={message.messageId}>
      {/* The name line carries the small avatar; the text runs the full width under it. */}
      <MessageContent className="gap-0.5">
        <MessageHeader className="flex-wrap items-center gap-x-2 gap-y-1">
          {isAgent
            ? <AgentAvatar name={message.senderName} size={24} className="shrink-0 [&_svg]:size-full!" />
            : <PersonAvatar seed={who.avatarSeed} name={who.name} className="size-6 text-[10.5px]" />}
          <span className="truncate text-sm font-semibold text-foreground">{who.isSelf ? t('guestThread.you') : isAgent && who.name === message.senderName ? `@${who.name}` : who.name}</span>
          {/* How this answer was produced: a cloud copy's run says so itself; otherwise where the agent runs now. */}
          {isAgent && (place
            ? <JamTag data-reply-place={run ? 'cloud' : 'agent'}>{place}</JamTag>
            : <JamTag>{viewer?.isOwner ? t('messageAgentAccess.yours') : t('guestThread.agentBadge')}</JamTag>)}
          {who.kind === 'guest' && <JamTag data-guest-badge="">{t('guestThread.guestBadge')}</JamTag>}
          {timestamp && <span className="text-xs font-normal text-muted-foreground">{timestamp}</span>}
        </MessageHeader>
        <Bubble variant="ghost" className="w-full">
          <BubbleContent className="w-full overflow-visible [&_.markdown-content>*:last-child]:mb-0">
            {/* textOnlyImages: inline workspace-file images would need the
                owner's workspace credentials; a guest gets the alt text. */}
            <MarkdownContent content={message.content} agentNames={agentNames} agentLabels={agentLabels} textOnlyImages fileRefs={fileRefs} humanNames={humanNames} selfMention={selfName} />
            {attachmentSource && attachments.length > 0 && <MessageAttachments items={attachments} senderAgentName={isAgent ? message.senderName : null} source={attachmentSource} />}
            {/* Action bar — revealed on hover, as on the workspace's agent turns. */}
            {isAgent && !pending && message.content.trim() && (
              <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                <CopyMessageButton text={message.content} />
              </div>
            )}
          </BubbleContent>
        </Bubble>
        {paid && (
          <p className="text-xs text-muted-foreground tabular-nums" data-run-cost={paid.id}>
            {t('jamCopy.runCost', { amount: formatMicros(paid.costMicros, formatNumber) })}
            {paid.paidBy && <>{' · '}{selfName && paid.paidBy === selfName ? t('jamCopy.runPaidByYou') : t('jamCopy.runPaidBy', { name: paid.paidBy })}</>}
          </p>
        )}
        {held && (
          <ShareRequestStatusView
            requestId={held.id}
            status={requestStatus ?? held.status}
            guestName={who.name}
            agentName={heldAgent ? (heldAgent.displayName?.trim() || heldAgent.agentName) : ''}
            ownerName={ownerName}
            onDecide={onDecide}
          />
        )}
        {showAudience && !isAgent && !pending && !held && (
          <div className="mt-2" data-message-audience={askedAgent ? 'agent' : 'human'}>
            {askedAgent ? <RoutedAgentBadge names={[askedAgent.agentName]} agents={agents} /> : <ConversationBadge />}
          </div>
        )}
        {sendStatus === 'sending' && <span className="text-xs text-muted-foreground" role="status">{t('guestThread.sending')}</span>}
        {sendStatus === 'failed' && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive" role="alert">
            <AlertCircle className="size-3.5" />
            <span>
              {sendError === 'removed' ? t('guestThread.removedNotice')
                : sendError === 'rate_limited' ? t('guestThread.rateLimited')
                : sendError === 'session' ? t('guestThread.sessionExpired')
                : sendError === 'forbidden' ? t('guestThread.forbidden')
                : t('guestThread.sendFailed')}
            </span>
            {onRetry && sendError !== 'removed' && (
              <Button variant="link" size="xs" className="h-auto p-0 text-xs" onClick={() => onRetry(message.messageId)}>
                {t('guestThread.retry')}
              </Button>
            )}
          </div>
        )}
      </MessageContent>
    </Message>
  );
});
