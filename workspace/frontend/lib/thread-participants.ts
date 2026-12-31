import { workspaceApi } from './api';
import type { Grantee } from './types';

export const THREAD_PARTICIPANTS_CHANGED = 'thread-participants-changed';

/** People added at once. The server partly queues requests from one sender, so more would gain little. */
const PEOPLE_AT_ONCE = 3;

/** People join the human roster; agents must join the conversation, not just receive a read grant. */
export async function addThreadParticipants(channel: string, picks: readonly Grantee[]) {
  const outcomes = new Map<Grantee, 'added' | 'failed' | { email: string; url: string }>();
  const add = async (person: Grantee) => {
    try {
      if (person.kind === 'human') {
        const result = await workspaceApi.inviteHumanToChannel(channel, person.id);
        outcomes.set(person, result.added ? 'added' : { email: person.id, url: result.invite_url });
      } else if (person.kind === 'agent') {
        await workspaceApi.addChannelParticipant(channel, person.id);
        outcomes.set(person, 'added');
      } else {
        throw new Error('Only people and agents can join a thread');
      }
    } catch {
      outcomes.set(person, 'failed');
    }
  };

  const people = picks.filter((pick) => pick.kind === 'human');
  await Promise.all(Array.from({ length: PEOPLE_AT_ONCE }, async () => {
    for (let person = people.shift(); person; person = people.shift()) await add(person);
  }));
  // One by one: agents keep the order they were picked in.
  for (const pick of picks) if (pick.kind !== 'human') await add(pick);

  const invites = picks.map((pick) => outcomes.get(pick)!).filter((outcome) => typeof outcome === 'object');
  return {
    added: picks.filter((pick) => outcomes.get(pick) === 'added'),
    failed: picks.filter((pick) => outcomes.get(pick) === 'failed'),
    invites,
  };
}
