import { describe, expect, it } from 'vitest';
import { agentUpdatePrompt, maskedOwnerLink } from './owner-agent-update-dialog';

describe('Update with my agent', () => {
  const link = 'https://jam.openagents.org/own/857421fe?token=s3cr3t-Token_value';
  it('copies the sentence with the real owner link', () => {
    expect(agentUpdatePrompt('Update my jam. {link}', link)).toBe(`Update my jam. ${link}`);
  });
  it('shows the link with its token hidden', () => {
    const shown = maskedOwnerLink(link);
    expect(shown).toBe('https://jam.openagents.org/own/857421fe?token=••••••••');
    expect(shown).not.toContain('s3cr3t');
    expect(maskedOwnerLink('https://jam.openagents.org/own/x?a=1&token=abc&b=2')).toBe('https://jam.openagents.org/own/x?a=1&token=••••••••&b=2');
  });
});
