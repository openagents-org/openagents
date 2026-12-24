import { expect, it } from 'vitest';
import { agentNameKey, defaultAgentNameBase, uniqueAgentName } from './agent-name';

it('compares workspace aliases the way the server does for ASCII IDs', () => {
  expect(agentNameKey('Ｓtraße')).toBe(agentNameKey('STRASSE'));
  expect(agentNameKey('İ')).not.toBe(agentNameKey('i'));
});

it('keeps a free name and numbers one that is taken', () => {
  expect(uniqueAgentName('cursor', new Set())).toBe('cursor');
  expect(uniqueAgentName('cursor', new Set(['cursor']))).toBe('cursor-2');
  expect(uniqueAgentName('cursor', new Set(['cursor', 'cursor-2']))).toBe('cursor-3');
});

it('starts a WorkBuddy agent from the product name, not the CLI name', () => {
  expect(defaultAgentNameBase('codebuddy')).toBe('workbuddy');
  expect(defaultAgentNameBase('claude')).toBe('claude');
});

it('starts a Grok Build agent (type cursor) from its new name', () => {
  expect(defaultAgentNameBase('cursor')).toBe('grok-build');
  expect(uniqueAgentName(defaultAgentNameBase('cursor'), new Set(['grok-build']))).toBe('grok-build-2');
});
