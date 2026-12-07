/**
 * Adding agents to a jam (OpenAgents Jam): name rules, the agent types a
 * jam accepts, and the paste-ready instructions. Kept free of React so it
 * can be unit tested.
 */

/** Runtimes a jam agent can use; Claude Code is the default. */
export const JAM_AGENT_TYPES = ['claude', 'codex', 'opencode', 'openclaw', 'hermes', 'gemini', 'cursor', 'aider', 'goose'] as const;
export type JamAgentType = typeof JAM_AGENT_TYPES[number];

/** A jam's agent that runs in the cloud from a pack (not on anyone's computer). */
export const CLOUD_COPY_TYPE = 'cloud:jam-copy';

/** Only these can take other people's requests (run them read-only; a cloud copy holds nothing of its owner's).
 * OpenCode: the 1.x CLI at 1.19 or newer; an older launcher or CLI declines, and the jam says so. */
export const GUEST_CAPABLE_TYPES: readonly string[] = ['claude', 'codex', 'opencode', CLOUD_COPY_TYPE];

export const AGENT_NAME_MAX = 48;

/** Why a name won't do, or null: letters, digits, `-` and `_`, starting with a letter or digit, up to 48. */
export function agentNameProblem(name: string): 'empty' | 'spaces' | 'chars' | 'start' | 'long' | null {
  if (!name) return 'empty';
  if (/\s/.test(name)) return 'spaces';
  if (name.length > AGENT_NAME_MAX) return 'long';
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return 'chars';
  if (!/^[A-Za-z0-9]/.test(name)) return 'start';
  return null;
}

/** A valid name close to what was typed ("Code Reviewer!" → "code-reviewer"), or null if there's nothing to offer. */
export function suggestAgentName(name: string): string | null {
  const fixed = name.trim().toLowerCase()
    .replace(/[\s.]+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/[-_]{2,}/g, (run) => run[0])
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, AGENT_NAME_MAX)
    .replace(/[-_]+$/, '');
  return fixed && fixed !== name && !agentNameProblem(fixed) ? fixed : null;
}

/** One paragraph to paste into a coding agent so it connects the new agent itself. */
export function connectParagraph(commands: string[], intro: string): string {
  return `${intro}\n\n${commands.join('\n')}`;
}
