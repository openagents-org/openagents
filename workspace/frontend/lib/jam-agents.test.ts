import { describe, expect, it } from 'vitest';
import { agentNameProblem, suggestAgentName, connectParagraph, GUEST_CAPABLE_TYPES, JAM_AGENT_TYPES } from './jam-agents';

describe('jam agents', () => {
  it('checks names: letters, digits, - and _, no spaces, up to 48, starting with a letter or digit', () => {
    expect(agentNameProblem('my-reviewer_2')).toBeNull();
    expect(agentNameProblem('')).toBe('empty');
    expect(agentNameProblem('my reviewer')).toBe('spaces');
    expect(agentNameProblem('rev!ew')).toBe('chars');
    expect(agentNameProblem('-reviewer')).toBe('start');
    expect(agentNameProblem('a'.repeat(49))).toBe('long');
    expect(agentNameProblem('a'.repeat(48))).toBeNull();
  });

  it('knows the runtimes and that only Claude Code, Codex and OpenCode take others’ requests', () => {
    expect(JAM_AGENT_TYPES[0]).toBe('claude');
    expect(JAM_AGENT_TYPES).toContain('goose');
    // …and a cloud copy, which runs in the cloud and holds nothing of its owner's.
    expect(GUEST_CAPABLE_TYPES).toEqual(['claude', 'codex', 'opencode', 'cloud:jam-copy']);
    expect(JAM_AGENT_TYPES).not.toContain('cloud:jam-copy');
  });

  it('builds one paragraph to paste into a coding agent', () => {
    expect(connectParagraph(['npx a', 'npx b', 'npx c'], 'Connect an OpenAgents agent: run these commands in a terminal:'))
      .toBe('Connect an OpenAgents agent: run these commands in a terminal:\n\nnpx a\nnpx b\nnpx c');
  });
});

describe('suggestAgentName', () => {
  it('offers a valid name close to what was typed', () => {
    expect(suggestAgentName('Code Reviewer!')).toBe('code-reviewer');
    expect(suggestAgentName('  _my  bot.v2 ')).toBe('my-bot-v2');
    expect(suggestAgentName('評論 bot')).toBe('bot');
    expect(agentNameProblem(suggestAgentName('x'.repeat(80) + ' y')!)).toBeNull();
  });
  it('offers nothing when there is nothing valid to offer, or nothing to change', () => {
    expect(suggestAgentName('!!!')).toBeNull();
    expect(suggestAgentName('評論')).toBeNull();
    expect(suggestAgentName('code-reviewer')).toBeNull();
  });
});
