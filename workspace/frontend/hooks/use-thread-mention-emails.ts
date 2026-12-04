'use client';

import { useEffect, useMemo } from 'react';
import { workspaceApi } from '@/lib/api';
import { loadChannelParticipants, useChannelParticipants } from '@/lib/channel-participants-store';
import { dmPair } from '@/lib/dm';

type MentionParticipants = { emails: string[]; agents: string[] };
const NONE: MentionParticipants = { emails: [], agents: [] };

/**
 * Suggestions follow actual membership, not everyone who can view a public
 * thread. They read the roster the thread header already keeps (shared, and
 * prefetched for recent threads), so the @ picker lists the thread's agents as
 * soon as it opens instead of waiting on a request of its own.
 */
export function useThreadMentionParticipants(channel: string | null, pickerOpen: boolean): MentionParticipants {
  const isDM = !!channel?.startsWith('dm:');
  const roster = useChannelParticipants(channel, !isDM);

  // Opening the picker re-reads a roster older than the store's freshness
  // window; the last known one stays on screen until the answer arrives.
  useEffect(() => {
    if (pickerOpen && channel && !isDM && workspaceApi.isConfigured()) loadChannelParticipants(channel).catch(() => {});
  }, [pickerOpen, channel, isDM]);

  return useMemo(() => {
    if (channel && isDM) {
      const pair = dmPair(channel);
      return {
        emails: pair.filter(p => p.startsWith('human:')).map(p => p.slice(6).toLowerCase()),
        agents: pair.filter(p => p.startsWith('openagents:')).map(p => p.slice(11)),
      };
    }
    if (!roster) return NONE;
    return {
      emails: roster.humans.map(p => p.email.toLowerCase()),
      agents: roster.agents.filter(a => a.request_access === 'yes' || a.request_access === 'approval').map(a => a.agent_name),
    };
  }, [channel, isDM, roster]);
}

export function useThreadMentionEmails(channel: string | null, pickerOpen: boolean): string[] {
  return useThreadMentionParticipants(channel, pickerOpen).emails;
}
