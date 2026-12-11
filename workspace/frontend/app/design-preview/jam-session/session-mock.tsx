'use client';

import { DraftForm, JamSetupShell, type Draft, type DraftSafety } from '@/components/share/jam-setup';
import history from './history.json';

const messages: Draft['excerpts'] = [];
const push = (author: 'owner' | 'agent', text: string) => {
  const index = messages.length;
  const minutes = 9 * 60 + (index % 88) * 4;
  messages.push({ author, text, time: `Nov ${10 + Math.floor(index / 88)} · ${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}` });
};

// Synthetic release-review conversation anchored in the public repository history.
for (const [index, [subject, files, note]] of history.entries()) {
  const first = files.split(', ')[0];
  push('owner', [
    `I’m reviewing “${subject}”. Which part of the patch should I read first?`,
    `Can you trace “${subject}” before we include it in the release notes?`,
    `Next up is “${subject}”. Walk me through what landed.`,
    `I’m handing off “${subject}”. Pull together the implementation references.`,
  ][index % 4]);
  push('agent', `I’d start with ${first}. The patch touches ${files}.`);
  push('owner', ['What should go into the handoff?', 'What did the change description say?', 'Can you capture the author’s intent?', 'Give me the relevant note for the reviewer.'][index % 4]);
  push('agent', note);
}
const handoff = [
  'Before we hand this to support, can you replay the case where the launcher goes offline just after the guest link is created?',
  'I stopped the launcher after creating the jam. The guest link still opened. The owner page showed “Waiting for the launcher” and the guest could read the approved messages.',
  'Did you test with a second browser profile? My owner session was still signed in the first time.',
  'Yes. In the guest profile the thread opened without owner controls. I saved the two views in guest-offline.png and owner-waiting.png.',
  'Now try the reconnect. I care about duplicate replies more than the spinner.',
  'With one guest request pending, I restarted the launcher twice. The first reconnect delivered one reply. The second restart produced no extra reply. The event sequence is in reconnect-trace.json.\n\n| Checkpoint | Guest view |\n| --- | --- |\n| Before reconnect | One pending request |\n| First reconnect | One answer in the thread |\n| Second reconnect | The same answer, still once |\n\n**Support note:** Refresh the guest view before asking someone to submit their question again.',
  'Can we also capture the failure case where the review link expires before someone clicks Create jam?',
  'The expired review page asked for a new draft. No guest link was created. I added the reproduction and expected result to support-handoff.md.\n\n1. Open the expired setup link in a fresh profile.\n2. Verify the page asks the owner to request a new draft.\n3. Check that the earlier guest session still opens.',
  'Which files should I actually send support? The raw trace has too much detail.',
  'Use support-handoff.md and guest-offline.png. The trace is useful for engineering. Guests only need the behavior and the screenshot.',
  'Let’s make a Jam from this part. I want support to ask follow-ups without giving them the entire release audit.',
  'I’ve gathered the candidate messages and artifacts. Choose the reconnect exchange and the files you want in the handoff.',
];
handoff.forEach((text, i) => push(i % 2 ? 'agent' : 'owner', text));

const draft: Draft = {
  title: 'Jam reconnect · support handoff', agent_name: 'codex', agent_type: 'codex', owner_name: 'Maya',
  intro: 'This handoff covers what a guest sees when the launcher disconnects and how to verify recovery.',
  excerpts: messages, files: ['support-handoff.md', 'guest-offline.png', 'owner-waiting.png', 'reconnect-trace.json',
    'release-notes.md', 'guest-invite-flow.png', 'permissions-matrix.csv', 'tablet-review.png', 'queue-timeline.json',
    'session-expiry.md', 'retry-sequence.png', 'owner-checklist.md', 'launch-readiness.pdf', 'regression-results.csv',
    'mobile-guest.png', 'workspace-upgrade.md', 'before-reconnect.png', 'after-reconnect.png'],
  guests_can_post: true, guests_can_bring_agents: false, access: 'link', guest_agent_access: 'approval', invited_emails: [], link_expires_at: null,
  // What the session covered, as the agent wrote it up. With topics the page lists these, not the messages above.
  topics: [
    { title: 'What a guest sees when the launcher goes offline',
      summary: 'The guest link **still opens**. The guest reads the approved messages, and the owner page shows “Waiting for the launcher”.\n\n- Tested in a second browser profile, signed out\n- No owner controls appear in the guest view',
      files: ['support-handoff.md', 'guest-offline.png'] },
    { title: 'Reconnecting without duplicate replies',
      summary: 'One pending request, two launcher restarts, **one reply**.\n\n| Checkpoint | Guest view |\n| --- | --- |\n| Before reconnect | One pending request |\n| First reconnect | One answer in the thread |\n| Second reconnect | The same answer, still once |\n\nSupport note: refresh the guest view before asking someone to submit again.' },
    { title: 'An expired setup link',
      summary: 'The expired review page asks for a new draft and creates no guest link.\n\n1. Open the expired setup link in a fresh profile.\n2. Check that the page asks the owner to request a new draft.\n3. Check that the earlier guest session still opens with the test key `sk_demo_4f2a`.' },
  ],
  hosting: 'cloud', knowledge: '## Role\nWalk support through what a guest sees when the launcher disconnects.\n\n## Pitfalls\nAsk for a refresh before a resubmit.',
  knowledge_summary: 'How to verify launcher recovery from the guest side.', skills: ['support-handoff', 'trace-reader'],
};

// A made-up result of the safety check, so the page shows a marked topic.
const safety: DraftSafety = {
  state: 'ready', recheck: () => {},
  report: {
    checkers: [
      { id: 'guardrail', status: 'found', findings: [{ id: 'demo-key', where: 'topic:2', label: 'Topic “An expired setup link”', kind: 'secret', type: 'API key', masked: 'sk_d…4f2a', blocking: true, overridable: true, ignored: false }] },
      { id: 'google', status: 'not_configured', findings: [] },
    ],
    blocked: true, unread: [],
  },
};

export function SessionMock() {
  // `save` does nothing here: it makes the page start as a real draft does, with everything the agent picked ticked.
  return <JamSetupShell status="Local demo"><DraftForm draft={draft} sampleBase="/design-preview/jam-files" cloudCopies safety={safety} save={async () => {}} /></JamSetupShell>;
}
