import type { ExternalAgent, ExternalAgentApp } from '@/lib/types';
import type { MessageKey } from '@/lib/i18n';

/** Agents that live in another app (ChatGPT, Grok, Claude, Meta AI) and join over MCP. */
export const EXTERNAL_APPS: { id: ExternalAgentApp; label: string; icon: string }[] = [
  { id: 'chatgpt', label: 'ChatGPT', icon: 'openai' },
  { id: 'grok', label: 'Grok', icon: 'xai' },
  { id: 'claude', label: 'Claude', icon: 'claude' },
  { id: 'meta', label: 'Meta AI', icon: 'default' },
  { id: 'other', label: '', icon: 'default' },
];

const PREFIX = 'external:';

/** The app behind an agent type like `external:chatgpt`, or null for any other agent. */
export function externalAppOf(agentType: string | null | undefined): ExternalAgentApp | null {
  if (!agentType?.startsWith(PREFIX)) return null;
  const id = agentType.slice(PREFIX.length);
  return EXTERNAL_APPS.some((app) => app.id === id) ? (id as ExternalAgentApp) : 'other';
}

export function externalAppIcon(app: ExternalAgentApp): string {
  return EXTERNAL_APPS.find((entry) => entry.id === app)?.icon ?? 'default';
}

/** The app's name, or null for "another app" (callers translate that one). */
export function externalAppLabel(app: ExternalAgentApp): string | null {
  return EXTERNAL_APPS.find((entry) => entry.id === app)?.label || null;
}

/** A valid agent handle: 3-64 letters, digits, hyphens or underscores. */
export const EXTERNAL_AGENT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,62}[a-zA-Z0-9]$/;

/** A handle suggested from what the person typed as the display name. */
export function suggestAgentName(displayName: string): string {
  return displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

/**
 * One honest line about when the agent answers: right away when a mention is
 * pushed to it, or only when it next checks in.
 */
export function externalAgentStatus(agent: Pick<ExternalAgent, 'linked' | 'delivery' | 'lastSeenAt'>): {
  key: MessageKey; tone: 'muted' | 'success'; lastSeenAt: string | null;
} {
  if (!agent.linked) return { key: 'connect.externalNotConnected', tone: 'muted', lastSeenAt: null };
  if (agent.delivery === 'check_in') {
    return agent.lastSeenAt
      ? { key: 'connect.externalChecksInLast', tone: 'muted', lastSeenAt: agent.lastSeenAt }
      : { key: 'connect.externalChecksIn', tone: 'muted', lastSeenAt: null };
  }
  return { key: 'connect.externalWakesOnMention', tone: 'success', lastSeenAt: null };
}

/** What to tell the owner about waking this app's agent. */
export function externalWakeHint(app: ExternalAgentApp): MessageKey {
  if (app === 'chatgpt') return 'connect.externalWakeChatgpt';
  if (app === 'grok') return 'connect.externalWakeGrok';
  return 'connect.externalWakeSchedule';
}
