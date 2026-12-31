import { describe, expect, it } from 'vitest';
import { OPENAGENTS_PROJECT, firebaseConfigFrom } from './firebase-config';

describe('firebaseConfigFrom', () => {
  it('uses the OpenAgents project when no project is named', () => {
    expect(firebaseConfigFrom({})).toBe(OPENAGENTS_PROJECT);
    expect(firebaseConfigFrom({ projectId: '  ' })).toBe(OPENAGENTS_PROJECT);
  });

  it('uses the OpenAgents project when it is named, ignoring stray values', () => {
    expect(firebaseConfigFrom({ projectId: 'openagentsweb', apiKey: 'other' })).toBe(OPENAGENTS_PROJECT);
  });

  it("uses a self-hoster's own project and none of the OpenAgents values", () => {
    const config = firebaseConfigFrom({ projectId: 'acme-agents', apiKey: 'AIzaOwn', appId: '1:2:web:3' });
    expect(config).toEqual({
      apiKey: 'AIzaOwn',
      authDomain: 'acme-agents.firebaseapp.com',
      projectId: 'acme-agents',
      appId: '1:2:web:3',
    });
  });

  it('keeps an explicit sign-in domain', () => {
    expect(firebaseConfigFrom({ projectId: 'acme-agents', authDomain: 'login.acme.dev' }).authDomain).toBe('login.acme.dev');
  });
});
