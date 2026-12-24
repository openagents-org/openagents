import { beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceApi } from './api';
import { addThreadParticipants } from './thread-participants';
import type { Grantee } from './types';

vi.mock('./api', () => ({ workspaceApi: {
  inviteHumanToChannel: vi.fn(),
  addChannelParticipant: vi.fn(),
} }));

const person: Grantee = { kind: 'human', id: 'sam@example.com', label: 'Sam' };
const agent: Grantee = { kind: 'agent', id: 'scout', label: 'Scout' };

describe('addThreadParticipants', () => {
  beforeEach(() => vi.resetAllMocks());

  it('adds people to the human roster and agents to the actual conversation', async () => {
    vi.mocked(workspaceApi.inviteHumanToChannel).mockResolvedValue({ added: true, email: person.id });
    vi.mocked(workspaceApi.addChannelParticipant).mockResolvedValue();
    expect(await addThreadParticipants('thread-1', [person, agent]))
      .toEqual({ added: [person, agent], failed: [], invites: [] });
    expect(workspaceApi.inviteHumanToChannel).toHaveBeenCalledWith('thread-1', person.id);
    expect(workspaceApi.addChannelParticipant).toHaveBeenCalledWith('thread-1', agent.id);
  });

  it('retains failed selections for retry while adding the other selections', async () => {
    vi.mocked(workspaceApi.inviteHumanToChannel).mockRejectedValue(new Error('Forbidden'));
    vi.mocked(workspaceApi.addChannelParticipant).mockResolvedValue();
    expect(await addThreadParticipants('thread-1', [person, agent]))
      .toEqual({ added: [agent], failed: [person], invites: [] });
  });

  it('adds up to three people at once, then agents one by one, and reports them in the order picked', async () => {
    const people = ['a', 'b', 'c', 'd', 'e'].map((name): Grantee => ({ kind: 'human', id: `${name}@example.com`, label: name }));
    const agents = ['one', 'two', 'three'].map((id): Grantee => ({ kind: 'agent', id, label: id }));
    const picks = [agents[0], people[0], people[1], agents[1], people[2], people[3], agents[2], people[4]];
    let running = 0;
    const most = { human: 0, agent: 0 };
    const joined: string[] = [];
    const work = async (kind: 'human' | 'agent', id: string, ms: number) => {
      most[kind] = Math.max(most[kind], ++running);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running -= 1;
      joined.push(id);
    };
    vi.mocked(workspaceApi.inviteHumanToChannel).mockImplementation(async (_channel, email) => {
      // The first person is the slowest, so people finish out of order.
      await work('human', email, email === people[0].id ? 20 : 2);
      return { added: true, email };
    });
    vi.mocked(workspaceApi.addChannelParticipant).mockImplementation((_channel, name) => work('agent', name, name === 'one' ? 10 : 1));
    expect(await addThreadParticipants('thread-1', picks)).toEqual({ added: picks, failed: [], invites: [] });
    expect(most).toEqual({ human: 3, agent: 1 });
    expect(joined.slice(-3)).toEqual(['one', 'two', 'three']);
  });

  it('returns invite links without reporting invitees as joined participants', async () => {
    vi.mocked(workspaceApi.inviteHumanToChannel).mockResolvedValue({
      added: false, invited: true, invite_token: 'test', invite_url: 'https://example.com/invite/test',
    });
    expect(await addThreadParticipants('thread-1', [person]))
      .toEqual({ added: [], failed: [], invites: [{ email: person.id, url: 'https://example.com/invite/test' }] });
  });
});
