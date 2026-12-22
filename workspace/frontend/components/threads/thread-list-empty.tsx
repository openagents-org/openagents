'use client';

import { MessageSquare, MessageSquarePlus, Plus, Search } from 'lucide-react';
import { useFormatters, useT } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import type { FilterTab } from './thread-list-utils';
import type { ThreadSearchError } from './use-thread-list-input';

/** Where the server-side message search stands (see useThreadSearch). */
export interface ThreadSearchState {
  searching: boolean;
  error: ThreadSearchError | null;
  hasMore: boolean;
  scannedUntil: number | null;
  onMore: () => void;
}

interface ThreadListEmptyProps {
  tab: FilterTab;
  isSearching: boolean;
  search?: ThreadSearchState;
  onClearSearch: () => void;
  onNewThread: () => void;
  onNewChannel: () => void;
}

function useSearchCopy(search: ThreadSearchState | undefined) {
  const t = useT();
  const { formatDate } = useFormatters();
  return {
    status: search?.searching ? t('threads.searchingMessages')
      : search?.error === 'timeout' ? t('threads.searchTimeout')
      : search?.error ? t('threads.searchFailed') : null,
    scanned: search?.hasMore && search.scannedUntil
      ? t('threads.searchedBackTo', { date: formatDate(search.scannedUntil, { year: 'numeric', month: 'short', day: 'numeric' }) })
      : null,
    action: !search || search.searching ? null
      : search.error ? t('threads.searchRetry')
      : search.hasMore ? t('threads.searchOlder') : null,
  };
}

export function ThreadListEmpty({ tab, isSearching, search, onClearSearch, onNewThread, onNewChannel }: ThreadListEmptyProps) {
  const t = useT();
  const searchCopy = useSearchCopy(isSearching ? search : undefined);
  const copy: Record<FilterTab, string> = {
    all: t('threads.emptyAll'),
    channels: t('threads.emptyChannels'),
    starred: t('threads.emptyStarred'),
    archived: t('threads.emptyArchived'),
    dms: t('threads.emptyDms'),
    hidden: t('threads.emptyHidden'),
  };
  const action = isSearching ? (
    <div className="flex flex-wrap justify-center gap-2">
      {searchCopy.action && search && <Button variant="outline" size="sm" onClick={search.onMore}>{searchCopy.action}</Button>}
      <Button variant="outline" size="sm" onClick={onClearSearch}>{t('threads.clearSearch')}</Button>
    </div>
  ) : tab === 'all' ? (
    <Button variant="outline" size="sm" onClick={onNewThread}>
      <MessageSquarePlus data-icon="inline-start" />
      {t('threads.newThread')}
    </Button>
  ) : tab === 'channels' ? (
    <Button size="sm" onClick={onNewChannel}>
      <Plus data-icon="inline-start" />
      {t('threads.newChannel')}
    </Button>
  ) : null;

  return (
    <Empty className="flex-1 px-4 py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          {isSearching ? (search?.searching ? <Spinner /> : <Search />) : <MessageSquare />}
        </EmptyMedia>
        <EmptyDescription className="text-xs">
          {isSearching ? (searchCopy.status ?? t('threads.emptySearch')) : copy[tab]}
          {isSearching && !searchCopy.status && searchCopy.scanned && <><br />{searchCopy.scanned}</>}
        </EmptyDescription>
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

/** Below a non-empty result list: progress, or how far back the search went. */
export function ThreadSearchFooter({ search }: { search: ThreadSearchState }) {
  const { status, scanned, action } = useSearchCopy(search);
  if (!status && !scanned && !action) return null;
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 px-2 py-3 text-xs text-muted-foreground">
      {search.searching && <Spinner className="size-3" />}
      <span>{status ?? scanned}</span>
      {action && <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={search.onMore}>{action}</Button>}
    </div>
  );
}
