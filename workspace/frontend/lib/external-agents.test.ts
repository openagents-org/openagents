import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_AGENT_NAME, externalAgentStatus, externalAppIcon, externalAppLabel, externalAppOf, externalWakeHint,
  suggestAgentName,
} from './external-agents';

describe('external agents', () => {
  it('reads the app from the agent type', () => {
    expect(externalAppOf('external:chatgpt')).toBe('chatgpt');
    expect(externalAppOf('external:something-new')).toBe('other');
    expect(externalAppOf('cloud:openai')).toBeNull();
    expect(externalAppOf('claude')).toBeNull();
    expect(externalAppOf(null)).toBeNull();
  });

  it('names and draws each app', () => {
    expect(externalAppLabel('grok')).toBe('Grok');
    expect(externalAppLabel('other')).toBeNull();
    expect(externalAppIcon('chatgpt')).toBe('openai');
    expect(externalAppIcon('meta')).toBe('default');
  });

  it('suggests a valid handle from a name', () => {
    expect(suggestAgentName('My Dot!')).toBe('my-dot');
    expect(EXTERNAL_AGENT_NAME.test(suggestAgentName('Grok Bot'))).toBe(true);
    expect(EXTERNAL_AGENT_NAME.test('a b')).toBe(false);
    expect(EXTERNAL_AGENT_NAME.test('ab')).toBe(false);
  });

  it('says when the agent will answer', () => {
    expect(externalAgentStatus({ linked: false, delivery: 'webhook', lastSeenAt: null }).key).toBe('connect.externalNotConnected');
    expect(externalAgentStatus({ linked: true, delivery: 'webhook', lastSeenAt: null })).toMatchObject({ key: 'connect.externalWakesOnMention', tone: 'success' });
    expect(externalAgentStatus({ linked: true, delivery: 'events', lastSeenAt: 'x' }).key).toBe('connect.externalWakesOnMention');
    expect(externalAgentStatus({ linked: true, delivery: 'check_in', lastSeenAt: null }).key).toBe('connect.externalChecksIn');
    expect(externalAgentStatus({ linked: true, delivery: 'check_in', lastSeenAt: '2026-12-09T00:00:00Z' }))
      .toMatchObject({ key: 'connect.externalChecksInLast', lastSeenAt: '2026-12-09T00:00:00Z' });
  });

  it('explains how each app is woken', () => {
    expect(externalWakeHint('chatgpt')).toBe('connect.externalWakeChatgpt');
    expect(externalWakeHint('grok')).toBe('connect.externalWakeGrok');
    expect(externalWakeHint('claude')).toBe('connect.externalWakeSchedule');
    expect(externalWakeHint('meta')).toBe('connect.externalWakeSchedule');
  });
});
