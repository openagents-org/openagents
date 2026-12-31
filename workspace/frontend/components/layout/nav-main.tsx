'use client';
import { useOnboardingSurface, useDismissOnboarding, useWelcomeSurface, useWelcomeNavigation } from './onboarding-surface';

import { Sparkles } from 'lucide-react';
import { UnreadBadge } from '@/components/ui/unread-badge';
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';
import { useWorkspace } from '@/lib/workspace-context';
import { isRecentAgent } from '@/lib/helpers';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { KeyboardEvent } from 'react';
import { useLayout } from './layout-context';
import { useNavItems } from './nav-items';

/** `onNavigate` lets the mobile drawer close itself once a view is picked. */
export function NavMain({ onNavigate }: { onNavigate?: () => void }) {
  const { viewMode, openView, setThreadFilter } = useLayout();
  const onboarding = useOnboardingSurface();
  const welcome = useWelcomeSurface();
  const welcomeNavigation = useWelcomeNavigation();
  const dismissOnboarding = useDismissOnboarding();
  const { agents } = useWorkspace();
  const t = useT();
  const nav = useNavItems();
  const openLatestUnreadIssue = () => { nav.openLatestUnreadIssue(); onNavigate?.(); };

  // Before the first agent joins there is nothing in the other views yet.
  const hasAgents = agents.some((a) => isRecentAgent(a) && !a.builtin);
  const items = hasAgents ? nav.items : nav.items.filter(({ mode }) => mode === 'threads' || mode === 'issues');

  return (
    <SidebarGroup>
      <SidebarGroupLabel>{t('nav.collaboration')}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu className="gap-0.25">
          {welcomeNavigation.available && <SidebarMenuItem>
            <SidebarMenuButton isActive={welcome} aria-current={welcome ? 'page' : undefined} onClick={() => {
              if (welcomeNavigation.open) welcomeNavigation.open(); else openView('connect');
              onNavigate?.();
            }}>
              <Sparkles /><span>{t('nav.welcome')}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>}
          {items.map((item) => (
            <SidebarMenuItem key={item.mode}>
              <SidebarMenuButton
                tooltip={item.label}
                isActive={!onboarding && viewMode === item.mode}
                onClick={() => {
                  if (item.mode === 'threads') { if (onboarding) dismissOnboarding?.(); setThreadFilter('all'); }
                  openView(item.mode);
                  onNavigate?.();
                }}
              >
                {item.icon}
                <span>{item.label}</span>

              </SidebarMenuButton>
              {item.count !== undefined && item.count > 0 && (
                <SidebarMenuBadge
                  className={cn('group-data-[collapsible=icon]:hidden', item.mode === 'issues' && 'pointer-events-auto cursor-pointer hover:ring-2 hover:ring-destructive/30 rounded-full')}
                  {...(item.mode === 'issues' ? {
                    role: 'button',
                    tabIndex: 0,
                    title: t('nav.openLatestUnreadIssue'),
                    'aria-label': t('nav.openLatestUnreadIssue'),
                    onClick: openLatestUnreadIssue,
                    onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLatestUnreadIssue(); } },
                  } : {})}
                >
                  <UnreadBadge count={item.count} />
                </SidebarMenuBadge>
              )}
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}
