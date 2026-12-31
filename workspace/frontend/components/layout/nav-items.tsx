'use client';

import {
  BookOpen, Bot, CalendarClock, CircleDot, FileText, Globe, Inbox, LayoutGrid, MessageSquare, Sparkles, Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { useWorkspace } from '@/lib/workspace-context';
import { latestUnreadIssueId, unreadIssueCounts } from '@/lib/signals';
import { useT, type MessageKey } from '@/lib/i18n';
import { useLayout, type ViewMode } from './layout-context';

/** The workspace's views, in the order every menu lists them. */
const NAV_VIEWS: { mode: ViewMode; labelKey: MessageKey; icon: LucideIcon }[] = [
  { mode: 'threads', labelKey: 'views.threads', icon: MessageSquare },
  { mode: 'issues', labelKey: 'views.issues', icon: CircleDot },
  { mode: 'files', labelKey: 'views.files', icon: FileText },
  { mode: 'browser', labelKey: 'views.browser', icon: Globe },
  { mode: 'routines', labelKey: 'views.routines', icon: CalendarClock },
  { mode: 'knowledge', labelKey: 'views.knowledge', icon: BookOpen },
  { mode: 'apps', labelKey: 'views.apps', icon: LayoutGrid },
  { mode: 'inbox', labelKey: 'views.inbox', icon: Inbox },
  { mode: 'skills', labelKey: 'views.skills', icon: Sparkles },
  { mode: 'workflows', labelKey: 'views.workflows', icon: Waypoints },
  // v1.1 M2: team specialists directory
  { mode: 'agents', labelKey: 'collab.viewAgents', icon: Bot },
];

export interface NavItem {
  mode: ViewMode;
  label: string;
  icon: React.ReactNode;
  /** Unread items waiting in the view, drawn as a red badge. */
  count?: number;
}

/** The views this workspace shows, with their unread counts: for the rail, the mobile drawer and the search menu. */
export function useNavItems(): { items: NavItem[]; openLatestUnreadIssue: () => void } {
  const t = useT();
  const { openView, setPendingIssueId } = useLayout();
  const { workspace, unreadThreadsTotal, unreadNotificationCount, unreadSignals } = useWorkspace();
  const counts: Partial<Record<ViewMode, number>> = {
    threads: unreadThreadsTotal,
    issues: Object.values(unreadIssueCounts(unreadSignals)).reduce((sum, n) => sum + n, 0),
    inbox: unreadNotificationCount,
  };
  return {
    items: NAV_VIEWS
      .filter(({ mode }) => mode !== 'agents' || workspace?.settings?.services_enabled === true)
      .map(({ mode, labelKey, icon: Icon }) => ({ mode, label: t(labelKey), icon: <Icon />, count: counts[mode] })),
    // The issues badge opens the newest unread issue; the row itself still opens the list.
    openLatestUnreadIssue: () => {
      const issueId = latestUnreadIssueId(unreadSignals);
      openView('issues');
      if (issueId) setPendingIssueId(issueId);
    },
  };
}
