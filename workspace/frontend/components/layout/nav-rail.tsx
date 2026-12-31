'use client';
import { useOnboardingSurface, useDismissOnboarding, useWelcomeSurface, useWelcomeNavigation, useOpenConnect } from './onboarding-surface';
import { ConnectAgentButton } from './connect-agent-button';
import * as React from 'react';
import { WorkspaceLogo } from './workspace-logo';
import { Mail, Sparkles } from 'lucide-react';
import {
Sidebar,
SidebarContent,
SidebarFooter,
SidebarGroup,
SidebarGroupContent,
SidebarGroupLabel,
SidebarHeader,
SidebarMenu,
SidebarMenuButton,
SidebarMenuItem,
} from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { UnreadBadge } from '@/components/ui/unread-badge';
import { WithTooltip } from '@/components/ui/with-tooltip';
 // v1.1 M1
import { cn } from '@/lib/utils';
import { useWorkspace } from '@/lib/workspace-context';
import { useT } from '@/lib/i18n';
import { useLayout } from './layout-context';
import { useNavItems } from './nav-items';
import { DesktopNotificationPrompt } from '@/components/threads/desktop-notification-prompt';
import { SearchMenu } from './search-menu';
import { DesktopAppOffer } from './desktop-app-offer';
import { UserMenu } from './user-menu';
import { SidebarMembers } from './sidebar-members';
import { RailEdge } from './rail-edge';
import { RailAgents } from './rail-agents';
import { YumiVoiceAnchor, YumiVoiceButton } from '@/components/voice/yumi-voice';

/**
 * The icon rail: the app-shell-4 first inner sidebar. It always fills
 * `--sidebar-width-icon`, and that width follows the rail's own expanded state
 * — collapsed it is icon-only with forced tooltips, expanded it shows labels.
 */
export function NavRail() {
  const { viewMode, railViewMode, openView, isRailExpanded, setThreadFilter } = useLayout();
  const { workspace, agents, unreadNotificationCount } = useWorkspace();
  const t = useT();

  // Yumi (built-in) still appears in the roster, but does not satisfy the
  // "connect your first agent" call to action.
  const hasConnectedAgents = agents.some((a) => !a.builtin);

  const { items, openLatestUnreadIssue } = useNavItems();

  const onboarding = useOnboardingSurface();
  const welcome = useWelcomeSurface();
  const welcomeNavigation = useWelcomeNavigation();
  const openConnect = useOpenConnect();
  const dismissOnboarding = useDismissOnboarding();
  const isConnectActive = !welcome && (onboarding || viewMode === 'connect');
  const connectLabel = hasConnectedAgents ? t('nav.manageAgents') : t('nav.connectAgent');
  const workspaceLabel = workspace?.name || t('nav.workspaceFallback');

  const showLabels = isRailExpanded;
  // Expanded, Inbox is the envelope beside Manage Agents (shadcn dashboard-01's
  // Quick Create row); collapsed there is no room beside it, so it stays a
  // regular rail item.
  const navItems = showLabels ? items.filter((item) => item.mode !== 'inbox') : items;
  const inboxActive = !onboarding && railViewMode === 'inbox';

  return (
    /* No trailing border: the list and detail panes beside the rail form an
       inset card with its own edge (see Wrapper). The extra pixel of width is
       the gap that border used to fill, kept so the shell's width math holds. */
    <Sidebar
      collapsible="none"
      className={cn(
        'relative w-[calc(var(--sidebar-width-icon)+1px)]! shrink-0',
        'transition-[width] duration-200 ease-linear',
      )}
    >
      {/* Brand, sized as shadcn dashboard-01's: a 20px mark and the name in
          text-base. Expanding and collapsing is the trailing edge's job
          (RailEdge) and Cmd/Ctrl+B. */}
      <SidebarHeader className="px-1.5 pt-3 pb-0">
        <div
          className={cn(
            'flex h-8 items-center',
            showLabels ? 'w-full gap-2 p-1.5' : 'justify-center',
          )}
        >
          <span
            className="flex size-5 shrink-0 items-center justify-center overflow-hidden"
            title={workspaceLabel}
          >
            <WorkspaceLogo workspace={workspace} />
          </span>

          {showLabels && (
            <span
              className="min-w-0 flex-1 truncate text-base font-semibold"
              aria-label={workspaceLabel}
              onMouseEnter={(event) => {
                const label = event.currentTarget;
                // Keep short names quiet. The native tooltip is added only
                // when the ellipsis is actually hiding part of the name.
                if (label.scrollWidth > label.clientWidth) {
                  label.title = workspaceLabel;
                } else {
                  label.removeAttribute('title');
                }
              }}
            >
              {workspaceLabel}
            </span>
          )}
        </div>
      </SidebarHeader>

      {/* View nav + agents */}
      <SidebarContent>
        {/* The primary action, as dashboard-01's Quick Create row: Manage
            Agents, with Inbox beside it while there is room. */}
        <SidebarGroup className="px-1.5 pb-0">
          <SidebarMenu>
            <SidebarMenuItem className="flex items-center gap-2" data-tour="manage-agents">
              <ConnectAgentButton
                label={connectLabel}
                active={isConnectActive}
                showLabels={showLabels}
                onClick={() => openConnect ? openConnect() : openView('connect')}
              />
              {showLabels && (
                <WithTooltip label={t('views.inbox')}><Button
                      variant="outline"
                      size="icon"
                      className="relative shrink-0"
                      aria-label={t('views.inbox')}
                      aria-current={inboxActive ? 'page' : undefined}
                      onClick={() => openView('inbox')}
                    >
                      <Mail />
                      {unreadNotificationCount > 0 && (
                        <UnreadBadge
                          count={unreadNotificationCount}
                          size="corner"
                          className="absolute -top-1 -right-1"
                          aria-label={t('nav.unreadCount', { count: unreadNotificationCount })}
                        />
                      )}
                    </Button></WithTooltip>
              )}
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>

        <SidebarGroup className="px-1.5">
          {/* Group labels only make sense once there is room for them — the
              collapsed rail is icon-only, and a 52px column has nowhere to put
              a caption. */}
          {showLabels && <SidebarGroupLabel className="px-2">{t('nav.collaboration')}</SidebarGroupLabel>}
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {welcomeNavigation.available && (
                <SidebarMenuItem>
                  <SidebarMenuButton isActive={welcome} aria-current={welcome ? 'page' : undefined} aria-label={t('nav.welcome')}
                    tooltip={{ children: t('nav.welcome'), hidden: showLabels }}
                    className={cn(!showLabels && 'justify-center!')} onClick={() => welcomeNavigation.open ? welcomeNavigation.open() : openView('connect')}>
                    <Sparkles />{showLabels && <span>{t('nav.welcome')}</span>}
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {navItems.map((item) => (
                <SidebarMenuItem key={item.mode} data-tour={`view-${item.mode}`}>
                  <SidebarMenuButton
                    className={cn('relative', !showLabels && 'justify-center!')}
                    aria-label={item.label}
                    tooltip={{ children: item.label, hidden: showLabels }}
                    isActive={!onboarding && railViewMode === item.mode}
                    onClick={() => { if (item.mode === 'threads') { if (onboarding) dismissOnboarding?.(); setThreadFilter('all'); } openView(item.mode); }}
                  >
                    {item.icon}
                    {showLabels && <span className="truncate">{item.label}</span>}
                    {/* Collapsed, the badge sits inside the button's corner: the button
                        (and the scrolling rail) clip overflow, so a negative
                        offset cut it in half. */}
                    {!!item.count && (
                      <UnreadBadge
                        count={item.count}
                        size={showLabels ? 'default' : 'corner'}
                        className={cn(showLabels ? 'ml-auto' : 'absolute right-0 top-0', item.mode === 'issues' && 'cursor-pointer hover:ring-2 hover:ring-destructive/30')}
                        aria-label={t('nav.unreadCount', { count: item.count })}
                        {...(item.mode === 'issues' ? { title: t('nav.openLatestUnreadIssue'), onClick: (event: React.MouseEvent) => { event.stopPropagation(); openLatestUnreadIssue(); } } : {})}
                      />
                    )}

                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
              <YumiVoiceButton showLabels={showLabels} />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <RailAgents showLabels={showLabels} />

        <SidebarMembers showLabels={showLabels} />
      </SidebarContent>

      {/* Notification permission stays inside the rail, above the global tools. */}
      <SidebarFooter className={cn('gap-1 px-1.5 pb-3', !showLabels && 'items-center')}>
        <YumiVoiceAnchor />
        <DesktopNotificationPrompt hidden={!showLabels} />
        {/* dashboard-01's footer: secondary nav (the desktop app offer, then
            Search) above the NavUser row — avatar, name and email, opening the
            account menu. Collapsed, all shrink to their icons. */}
        <SidebarMenu>
          <DesktopAppOffer iconOnly={!showLabels} />
          <SearchMenu iconOnly={!showLabels} />
        </SidebarMenu>
        <UserMenu variant={showLabels ? 'row' : 'icon'} side="right" align="end" />

      </SidebarFooter>

      <RailEdge />
    </Sidebar>
  );
}
