'use client';
import { AcentaSidebarRows, useAcentaSidebarAgents } from './acenta-sidebar-agents';
import { MoreAgents } from './more-agents';
import { Button } from '@/components/ui/button';
import { AgentSectionLabel } from './agent-section-label';
import { DmUnreadBadge } from './dm-unread-badge';
import { WithTooltip } from '@/components/ui/with-tooltip';

import { Fragment, useState } from 'react';
import { ChevronDown, Plus, TriangleAlert, Users } from 'lucide-react';
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { AgentRosterHints } from '@/components/agents/agent-roster-hints'; // v1.1 M1
import { cn, hasTruncatedLabel } from '@/lib/utils';
import { agentLabel } from '@/lib/helpers';
import { sidebarAgents, isOwnedAgent, isMySidebarAgent, sidebarAgentGroups } from '@/lib/sidebar-agents';
import { availabilityDotClass, availabilityLabel, displayNameFromEmail } from '@/lib/collab'; // v1.1 M3
import { useHumanNames } from '@/hooks/use-team-roster';
import { useAgentAvailability } from '@/hooks/use-agent-availability';
import { useWorkspace } from '@/lib/workspace-context';
import { dmSessionId, myAddress } from '@/lib/dm';
import { useT } from '@/lib/i18n';
import { SidebarMembers } from './sidebar-members';
import { useLayout } from './layout-context';

/**
 * Agents rail: recent/online agents (kept visible on the icon rail as avatars)
 * plus the list of humans currently in the workspace.
 *
 * `onNavigate` fires after anything here changes what the detail area shows —
 * the mobile drawer uses it to close itself, since otherwise the sheet stays
 * parked over the very panel the tap just opened.
 */
export function NavAgents({ onNavigate }: { onNavigate?: () => void }) {
  const { setSelectedAgentName, openMobileDetail, openView, openAddAgent, setThreadFilter } = useLayout();
  const { agents, onlineUsers, currentUser, setCurrentSessionId, unreadDmCounts, dmConversations } = useWorkspace();
  const t = useT();
  // Health check included: a connected agent that fails it is not shown green.
  const availabilityOf = useAgentAvailability();
  const [open, setOpen] = useState(true);
  // Expanded, a row repeats its name in a tooltip only when the name is cut off.
  const { state: sidebarState } = useSidebar();
  const [truncatedAgent, setTruncatedAgent] = useState<string | null>(null);

  const { pending: pendingCloudAgents, roster } = useAcentaSidebarAgents(agents);
  const recentAgents = sidebarAgents(roster, currentUser.id);
  const totalAgents = recentAgents.length + pendingCloudAgents.length;
  const onlineAgents = recentAgents.filter(agent => agent.status === 'online');
  const groups = sidebarAgentGroups(roster, currentUser.id, dmConversations);
  const visibleAgents = groups.flatMap(group => group.shown);
  const firstSharedIndex = visibleAgents.findIndex(agent => !isMySidebarAgent(agent, currentUser.id));
  const humanNames = useHumanNames();
  // Shared agents carry their owner's name, so they never pass for the viewer's own.
  const ownerName = (email: string | null | undefined) => email ? humanNames[email.toLowerCase()] || displayNameFromEmail(email) : '';

  if (totalAgents === 0 && onlineUsers.length === 0) return null;

  return (
    <>
      {totalAgents > 0 && (
        <SidebarGroup>
          <div className="flex items-center">
          <SidebarGroupLabel
            asChild
            className="min-w-0 flex-1 cursor-pointer focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
          >
            <button
              type="button"
              onClick={() => setOpen((prev) => !prev)}
              aria-expanded={open}
              aria-controls="sidebar-agent-list"
            >
              {t('nav.agentsWithCount', { online: onlineAgents.length, total: totalAgents })}
              <ChevronDown
                className={cn(
                  'ml-auto size-4 shrink-0 opacity-60 transition-transform duration-200',
                  !open && '-rotate-90',
                )}
              />
            </button>
          </SidebarGroupLabel>
          {/* Same "+" as the Members header: straight to the add-agent gallery. */}
          <WithTooltip label={t('nav.addAgent')}>
            <Button
              variant="ghost"
              size="icon-sm"
              className="shrink-0 text-muted-foreground group-data-[collapsible=icon]:hidden"
              aria-label={t('nav.addAgent')}
              onClick={() => { openAddAgent(); onNavigate?.(); }}
            >
              <Plus />
            </Button>
          </WithTooltip>
          </div>

          {/* The rail keeps avatars visible even when the group is collapsed on desktop */}
          <SidebarGroupContent
            id="sidebar-agent-list"
            className={cn(!open && 'hidden group-data-[collapsible=icon]:block')}
          >
            <SidebarMenu className="gap-0.25">
              <AcentaSidebarRows agents={pendingCloudAgents} onNavigate={onNavigate} />
              {visibleAgents.map((agent, index) => {
                // v1.1 M3: one dot vocabulary everywhere — busy (blue), waiting
                // for a person (amber), device down (grey with a red ring).
                const availability = availabilityOf(agent);
                const label = availabilityLabel(t, availability, agent.queueDepth ?? 0);
                return (
                  <Fragment key={agent.agentName}>
                    {(index === 0 || index === firstSharedIndex) && <AgentSectionLabel owned={index !== firstSharedIndex} online={groups[index === firstSharedIndex ? 1 : 0].all.length} total={groups[index === firstSharedIndex ? 1 : 0].total} first={index === 0} labelClassName="group-data-[collapsible=icon]:hidden" />}
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      // Collapsed, the only place the name shows; open, only for a
                      // name cut off by the ellipsis.
                      tooltip={{ children: `${agentLabel(agent)} · ${label}`, hidden: sidebarState !== 'collapsed' && truncatedAgent !== agent.agentName }}
                      onPointerEnter={(e) => setTruncatedAgent(hasTruncatedLabel(e.currentTarget) ? agent.agentName : null)}
                      onClick={() => {
                        // Same as the desktop rail: a person-click opens the DM
                        // (the profile is one more tap away via the overlay).
                        setCurrentSessionId(dmSessionId(myAddress(currentUser), `openagents:${agent.agentName}`));
                        openMobileDetail();
                        setSelectedAgentName(null);
                        openView('threads');
                        setThreadFilter('all');
                        openMobileDetail();
                        onNavigate?.();
                      }}
                    >
                      {/* No title: the row's tooltip already gives the status,
                          and a native one on top showed two hints at once. */}
                      <span className="relative shrink-0" aria-label={label}>
                        <AgentAvatar
                          name={agent.agentName}
                          size={20}
                          className="[&_svg]:size-full!"
                        />
                        <span
                          className={cn(
                            'absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-background',
                            availabilityDotClass(availability),
                          )}
                        />
                      </span>
                      <span className="min-w-0 truncate" data-truncatable>{agentLabel(agent)}</span>
                      {/* The dot alone is easy to miss for the one state that needs a fix. */}
                      {availability === 'unavailable' && <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-destructive group-data-[collapsible=icon]:hidden" />}
                      {!isMySidebarAgent(agent, currentUser.id) && agent.ownerEmail && <span className="ml-auto min-w-0 max-w-[45%] shrink truncate text-xs text-muted-foreground group-data-[collapsible=icon]:hidden" title={t('collab.ownedBy', { owner: ownerName(agent.ownerEmail) })}>{ownerName(agent.ownerEmail)}</span>}
                      {/* v1.1 M1: Personal badge + "device offline" marker */}
                      {isOwnedAgent(agent, currentUser.id) && <AgentRosterHints agent={agent} showShared={!agent.builtin} className="pointer-events-none ml-auto" />}
                      <DmUnreadBadge count={unreadDmCounts[dmSessionId(myAddress(currentUser), `openagents:${agent.agentName}`)]} />
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  {groups.map(group => group.shown.at(-1)?.agentName === agent.agentName && group.all.length > group.shown.length ? <MoreAgents key={String(group.owned)} agents={group.all} moreOnline={group.moreOnline} owned={group.owned} onNavigate={onNavigate} /> : null)}
                    </Fragment>
                );
              })}
            {groups.filter(group => !group.shown.length && group.all.length).map(group => <MoreAgents key={String(group.owned)} agents={group.all} moreOnline={0} owned={group.owned} onNavigate={onNavigate} />)}
                </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      )}

      <SidebarMembers showLabels onNavigate={onNavigate} />
    </>
  );
}
