import { describe, expect, it } from 'vitest';
import { yumiSetupCards } from './yumi-setup-cards';

describe('yumiSetupCards', () => {
  it('reads the cards Yumi attached', () => {
    expect(yumiSetupCards({ yumi_cards: [
      { type: 'pair_device', method: 'terminal', code: 'ABCD-1234', expires_at: '2026-12-02T10:00:00Z' },
      { type: 'add_agent', node_id: 'node-1', node_name: 'laptop' },
      { type: 'agent_sign_in', agent_name: 'my-codex' },
      { type: 'cloud_agent' },
    ] })).toEqual([
      { type: 'pair_device', method: 'terminal', code: 'ABCD-1234', expires_at: '2026-12-02T10:00:00Z' },
      { type: 'add_agent', node_id: 'node-1', node_name: 'laptop' },
      { type: 'agent_sign_in', agent_name: 'my-codex' },
      { type: 'cloud_agent' },
    ]);
  });

  it('drops malformed cards and falls back to the desktop method', () => {
    expect(yumiSetupCards(undefined)).toEqual([]);
    expect(yumiSetupCards({ yumi_cards: 'nope' })).toEqual([]);
    expect(yumiSetupCards({ yumi_cards: [
      null,
      { type: 'pair_device', code: '' , expires_at: 'x' },
      { type: 'add_agent' },
      { type: 'agent_sign_in', agent_name: '  ' },
      { type: 'remove_everything' },
      { type: 'pair_device', method: 'rm', code: 'ABCD-1234', expires_at: '2026-12-02T10:00:00Z' },
    ] })).toEqual([
      { type: 'pair_device', method: 'desktop', code: 'ABCD-1234', expires_at: '2026-12-02T10:00:00Z' },
    ]);
  });
});
