import { describe, expect, it } from 'vitest';
import type { BrowserPersistentContext, BrowserTab } from '@/lib/types';
import { buildTabEntries, closeRisk, displayUrl, hostOf, idleMinutesLeft, normalizeUrl, ownTabs } from './tab-model';
import { knownAction, tabHasFreshAgentActivity } from './agent-activity';

const tab = (over: Partial<BrowserTab>): BrowserTab => ({
  id: 't1', url: 'https://www.example.com/a?b=1', title: 'Example', status: 'active',
  createdBy: 'human:user', sharedWith: [], liveUrl: null, sessionId: null,
  contextId: null, contextName: null, kind: 'temporary', activity: null,
  createdAt: null, lastActiveAt: null, ...over,
});
const ctx = (over: Partial<BrowserPersistentContext>): BrowserPersistentContext => ({
  id: 'c1', name: 'LinkedIn', domain: 'linkedin.com', status: 'active', createdBy: 'human:user',
  sharedWith: [], createdAt: null, lastUsedAt: null, ...over,
});

describe('ownTabs', () => {
  it('keeps the viewer\'s tabs and drops ones that only reach them through a thread', () => {
    const mine = tab({ id: 'mine', mine: true });
    const older = tab({ id: 'older-server' }); // a server that does not say: shown, as before
    const theirs = tab({ id: 'theirs', mine: false, owner: 'mia@acme.test' });
    expect(ownTabs([mine, older, theirs]).map((t) => t.id)).toEqual(['mine', 'older-server']);
  });

  it('keeps a thread tab while the viewer has it open', () => {
    const theirs = tab({ id: 'theirs', mine: false });
    expect(ownTabs([theirs], 'theirs')).toEqual([theirs]);
  });
});

describe('buildTabEntries', () => {
  it('lists every permanent tab (awake or asleep) before any temporary tab', () => {
    const awake = tab({ id: 'live', contextId: 'c1', kind: 'permanent' });
    const temp = tab({ id: 'tmp' });
    const { permanent, temporary } = buildTabEntries([temp, awake], [ctx({ id: 'c1' }), ctx({ id: 'c2', name: 'GitHub' })]);
    expect(permanent.map((e) => [e.context.name, !!e.tab])).toEqual([['LinkedIn', true], ['GitHub', false]]);
    expect(temporary.map((e) => e.tab.id)).toEqual(['tmp']);
  });

  it('keeps a live tab whose context row is missing as a permanent entry', () => {
    const orphan = tab({ id: 'live', contextId: 'gone', contextName: 'Old login', kind: 'permanent' });
    const { permanent, temporary } = buildTabEntries([orphan], []);
    expect(permanent).toHaveLength(1);
    expect(permanent[0].context.name).toBe('Old login');
    expect(permanent[0].tab?.id).toBe('live');
    expect(temporary).toHaveLength(0);
  });
});

describe('url helpers', () => {
  it('normalizes bare hosts to https and leaves schemes alone', () => {
    expect(normalizeUrl('  ')).toBe('about:blank');
    expect(normalizeUrl('example.com/x')).toBe('https://example.com/x');
    expect(normalizeUrl('http://a.b')).toBe('http://a.b');
    expect(normalizeUrl('about:blank')).toBe('about:blank');
  });
  it('shows a compact host + path and drops www.', () => {
    expect(hostOf('https://www.linkedin.com/feed')).toBe('linkedin.com');
    expect(displayUrl('https://www.example.com/a?b=1')).toBe('www.example.com/a?b=1');
    expect(displayUrl('https://example.com/' + 'x'.repeat(100), 20).endsWith('…')).toBe(true);
  });
});

describe('idle + activity', () => {
  it('counts down the idle sweeper and floors at zero', () => {
    const now = Date.parse('2026-01-01T00:40:00Z');
    expect(idleMinutesLeft(tab({ lastActiveAt: '2026-01-01T00:30:00Z' }), 30, now)).toBe(20);
    expect(idleMinutesLeft(tab({ lastActiveAt: '2025-12-31T00:00:00Z' }), 30, now)).toBe(0);
    expect(idleMinutesLeft(tab({ lastActiveAt: null }), 30, now)).toBe(30);
  });
  it('treats only recent agent actions as live activity', () => {
    const now = Date.parse('2026-01-01T00:00:10Z');
    const fresh = tab({ activity: { action: 'click', actor: 'openagents:scout', at: '2026-01-01T00:00:05Z' } });
    const stale = tab({ activity: { action: 'click', actor: 'openagents:scout', at: '2026-01-01T00:00:00Z' } });
    const human = tab({ activity: { action: 'navigate', actor: 'human:user', at: '2026-01-01T00:00:09Z' } });
    expect(tabHasFreshAgentActivity(fresh, now)).toBe(true);
    expect(tabHasFreshAgentActivity(stale, now + 20_000)).toBe(false);
    expect(tabHasFreshAgentActivity(human, now)).toBe(false);
  });
  it('maps unknown actions to a generic label key', () => {
    expect(knownAction('click')).toBe('click');
    expect(knownAction('solve_captcha')).toBe('other');
    expect(knownAction(null)).toBe('other');
  });
});

describe('closeRisk', () => {
  const base = {
    id: 't', url: 'https://example.com', title: 'Example', status: 'active', createdBy: 'human:user', sharedWith: [],
    liveUrl: null, sessionId: null, contextName: null, kind: 'temporary' as const, activity: null, createdAt: null, lastActiveAt: null,
  };
  it('lets an idle permanent tab sleep in one click', () => {
    expect(closeRisk({ ...base, contextId: 'c1', kind: 'permanent' }, false)).toBeNull();
  });
  it('asks before closing a temporary tab, which is gone for good', () => {
    expect(closeRisk({ ...base, contextId: null }, false)).toBe('temporary');
  });
  it('asks before closing any tab an agent is working in', () => {
    expect(closeRisk({ ...base, contextId: 'c1', kind: 'permanent' }, true)).toBe('agent');
    const fresh = { ...base, contextId: 'c1', kind: 'permanent' as const, activity: { action: 'click', actor: 'openagents:scout', at: new Date().toISOString() } };
    expect(closeRisk(fresh)).toBe('agent');
  });
});
