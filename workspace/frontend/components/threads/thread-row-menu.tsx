'use client';

import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { Archive, ArchiveRestore, Bell, BellOff, Eye, EyeOff, GitFork, Hash, MessageSquare, MoreVertical, Pencil, Pin, PinOff, Star, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { useWorkspace } from '@/lib/workspace-context';
import { ApiError } from '@/lib/api';
import { useHiddenThreads } from '@/lib/hidden-threads';
import { useMutedThreads } from '@/lib/muted-threads';
import type { WorkspaceSession } from '@/lib/types';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useConfirm, usePrompt, usePromptWithChoice } from '@/components/ui/dialogs-provider';
import { FORK_HISTORY_ALL, forkHistoryOptions, readForkHistoryChoice, saveForkHistoryChoice } from './fork-history';

/** The ⋮ menu on a thread row: rename, fork, channel/pin/mute/star/archive, hide here, delete. */
export function ThreadRowMenu({ session, projectActions }: { session: WorkspaceSession; projectActions?: ReactNode }) {
  const { workspace, currentUser, currentSessionId, setCurrentSessionId, updateSession, renameSession, forkSession } = useWorkspace();
  const { hidden, setHidden } = useHiddenThreads(workspace?.workspaceId || '', currentUser.id);
  const isHidden = hidden.has(session.sessionId);
  const { muted, setMuted } = useMutedThreads(workspace?.workspaceId || '', currentUser.id);
  const isMuted = muted.has(session.sessionId);
  const prompt = usePrompt();
  const promptWithChoice = usePromptWithChoice();
  const confirm = useConfirm();
  const t = useT();

  // Say why the server refused, so a thread that stays put isn't a mystery.
  const reportFailure = (key: 'threads.archiveFailed' | 'threads.deleteFailed' | 'threads.starFailed') => (error: unknown) => {
    const reason = error instanceof ApiError && error.status === 403 ? t('threads.ownerOnly')
      : error instanceof ApiError && error.serverMessage ? error.serverMessage
      : error instanceof Error ? error.message : String(error);
    toast.error(t(key, { reason }));
  };

  // Only this device's list changes; nothing is sent to the server.
  const toggleHidden = () => {
    setHidden(session.sessionId, !isHidden);
    if (isHidden) return;
    if (currentSessionId === session.sessionId) setCurrentSessionId(null);
    toast.success(t('threads.hiddenLocally'));
  };

  const rename = async () => {
    const next = await prompt({
      title: t('threads.renameTitle'),
      placeholder: t('threads.renamePlaceholder'),
      defaultValue: session.title || '',
      confirmText: t('common.rename'),
    });
    const trimmed = next?.trim();
    if (trimmed && trimmed !== session.title) renameSession(session.sessionId, trimmed);
  };

  const fork = async () => {
    const answer = await promptWithChoice({
      title: t('threads.forkTitle'),
      description: t('threads.forkDescription'),
      placeholder: t('threads.renamePlaceholder'),
      defaultValue: `${session.title || t('threads.untitled')} (fork)`,
      confirmText: t('threads.fork'),
      choice: {
        label: t('threads.forkHistory'),
        options: forkHistoryOptions(t),
        defaultValue: readForkHistoryChoice(),
      },
    });
    const title = answer?.value.trim();
    if (!answer || !title) return;
    saveForkHistoryChoice(answer.choice);
    const maxMessages = answer.choice === FORK_HISTORY_ALL ? undefined : Number(answer.choice);
    // The dialog is already closed and copying a long history takes seconds:
    // without this the click looks like it did nothing.
    const progress = toast.loading(t('threads.forking', { title }));
    try {
      await forkSession(session.sessionId, title, maxMessages);
      toast.success(t('threads.forked', { title }), { id: progress });
    } catch {
      toast.error(t('chat.forkThreadFailed'), { id: progress });
    }
  };

  // Deleted threads are filtered out of the list with no way back, so confirm first.
  const remove = async () => {
    const ok = await confirm({
      title: t('threads.deleteTitle'),
      description: t('threads.deleteDescription', { title: session.title || t('threads.untitled') }),
      confirmText: t('common.delete'),
      destructive: true,
    });
    if (ok) await updateSession(session.sessionId, { status: 'deleted' }).catch(reportFailure('threads.deleteFailed'));
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost" size="icon-sm"
          aria-label={t('threads.threadActions')}
          className="text-muted-foreground"
          onClick={(e) => e.stopPropagation()}
        >
          <MoreVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuGroup>
          {projectActions}
          <DropdownMenuItem onClick={(e) => { e.stopPropagation(); void rename(); }}>
            <Pencil />
            <span>{t('common.rename')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={(e) => { e.stopPropagation(); void fork(); }}>
            <GitFork />
            <span>{t('threads.forkMenu')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={(e) => {
            e.stopPropagation();
            void updateSession(session.sessionId, { isChannel: !session.isChannel })
              .catch(() => toast.error(t('threads.channelLabelFailed')));
          }}>
            {session.isChannel ? <MessageSquare /> : <Hash />}
            <span>{t(session.isChannel ? 'threads.convertToThread' : 'threads.markAsChannel')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={(e) => {
            e.stopPropagation();
            void updateSession(session.sessionId, { pinned: !session.pinned }).catch(() => toast.error(t('threads.pinFailed')));
          }}>
            {session.pinned ? <PinOff /> : <Pin />}
            <span>{t(session.pinned ? 'threads.unpin' : 'threads.pin')}</span>
          </DropdownMenuItem>
          {/* For this person only: the thread stops asking for attention; a mention of them still shows. */}
          <DropdownMenuItem data-thread-mute onClick={(e) => {
            e.stopPropagation();
            setMuted(session.sessionId, !isMuted)
              .then(() => { if (!isMuted) toast.success(t('threads.mutedNow')); })
              .catch(() => toast.error(t('threads.muteFailed')));
          }}>
            {isMuted ? <Bell /> : <BellOff />}
            <span>{t(isMuted ? 'threads.unmute' : 'threads.mute')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={(e) => {
            e.stopPropagation();
            void updateSession(session.sessionId, { starred: !session.starred }).catch(reportFailure('threads.starFailed'));
          }}>
            <Star className={cn(session.starred && 'fill-warning text-warning')} />
            <span>{session.starred ? t('threads.unstar') : t('threads.star')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={(e) => {
            e.stopPropagation();
            void updateSession(session.sessionId, { status: session.status === 'archived' ? 'active' : 'archived' })
              .catch(reportFailure('threads.archiveFailed'));
          }}>
            {session.status === 'archived'
              ? <><ArchiveRestore /><span>{t('threads.unarchive')}</span></>
              : <><Archive /><span>{t('threads.archive')}</span></>}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={(e) => { e.stopPropagation(); toggleHidden(); }}>
            {isHidden ? <Eye /> : <EyeOff />}
            <span>{t(isHidden ? 'threads.unhideLocally' : 'threads.hideLocally')}</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem variant="destructive" onClick={(e) => { e.stopPropagation(); void remove(); }}>
            <Trash2 />
            <span>{t('common.delete')}</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
