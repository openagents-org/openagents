// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);
const formatters = { formatDate: () => 'D', formatDateTime: () => 'DT', formatNumber: (n: number) => String(n), formatFileSize: (n: number) => `${n} B` };
vi.mock('@/lib/i18n', () => ({ useT: () => t, useFormatters: () => formatters }));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://api.test' }));
const auth = vi.hoisted(() => ({ value: { idToken: null as string | null } }));
vi.mock('@/lib/openagents-auth-context', () => ({ useOpenAgentsAuth: () => auth.value }));
const login = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-redirects', () => ({ goToCentralLogin: login }));

import { DraftForm, JamSetup, SetupAccount, linkSecret, type Draft, type JamSelection } from './jam-setup';
import { svgDataUrl } from './jam-file-preview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const draft = (over: Partial<Draft> = {}): Draft => ({
  title: 'Review', agent_name: 'reviewer', agent_type: 'claude', owner_name: 'Alex', intro: 'Hi guests',
  excerpts: [{ author: 'owner', text: 'Please review' }, { author: 'agent', text: 'Found one bug' }],
  files: ['report.md'], guest_agent_access: 'open', access: 'link', invited_emails: [],
  guests_can_post: true, guests_can_bring_agents: true, link_expires_at: null, ...over,
});

let host: HTMLDivElement;
let root: Root;
// A wide screen has the work area beside the panel; a phone has the panel only.
let wideScreen = true;
beforeEach(() => {
  wideScreen = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  window.matchMedia = ((q: string) => ({ matches: wideScreen, media: q, addEventListener() {}, removeEventListener() {} })) as never;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const click = async (selector: string) => { await act(async () => { (host.querySelector(selector) as HTMLElement).click(); }); };
const section = (id: string) => host.querySelector(`[data-jam-section="${id}"]`) as HTMLElement;

const createButton = () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('jamSetup.createJam')) as HTMLButtonElement;

describe('Jam setup form', () => {
  it("starts with the agent's staged messages and files selected, and sends them in order", async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft(), save })); });
    expect(createButton().disabled).toBe(false);
    await act(async () => { createButton().click(); });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({ excerpts: [0, 1], files: [0], intro: 'Hi guests' });
  });

  it('will not publish an empty jam', async () => {
    const save = vi.fn(async () => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ excerpts: [], files: [], intro: '' }), save })); });
    expect(createButton().disabled).toBe(true);
    expect(host.textContent).toContain('jamSetup.blockerEmpty');
  });

  it('explains when the selection is over the shared-text limit', async () => {
    const long = Array.from({ length: 8 }, () => ({ author: 'agent' as const, text: 'x'.repeat(8000) }));
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ excerpts: long, files: [] }), save: vi.fn() })); });
    expect(createButton().disabled).toBe(true);
    expect(host.textContent).toContain('jamSetup.blockerTooLong:{"used":"64009","max":"60000"}');
  });
});

describe("the owner's name", () => {
  const input = () => host.querySelector('[data-jam-owner-name]') as HTMLInputElement;
  const type = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const shown = () => host.querySelector('[data-jam-shown-as]');
  const change = async () => { await act(async () => { (host.querySelector('[data-jam-shown-as-change]') as HTMLButtonElement).click(); }); };

  it('asks for no name: the jam is created without one when neither the agent nor the account has it', async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ owner_name: null }), save })); });
    expect(input()).toBeNull();
    expect(shown()).toBeNull();
    expect(createButton().disabled).toBe(false);
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).not.toHaveProperty('owner_name');
  });

  it('shows the account name in one line when the agent sent none, and it can be changed', async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ owner_name: null }), save, accountName: 'Maya' })); });
    expect(input()).toBeNull();
    expect(shown()?.textContent).toContain('jamSetup.shownAs:{"name":"Maya"}');
    await change();
    expect(input().value).toBe('Maya');
    await type('Maya Chen');
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).toMatchObject({ owner_name: 'Maya Chen' });
  });

  it('a name cleared on the page never stops the jam', async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft(), save })); });
    await change();
    await type('');
    expect(createButton().disabled).toBe(false);
    expect(host.querySelector('[data-jam-section="agent"]')!.getAttribute('data-open')).toBe('yes');   // the field stays in view
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).not.toHaveProperty('owner_name');
  });

  it("keeps the agent's name for the person when it sent one", async () => {
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft(), save: async () => {}, accountName: 'Someone Else' })); });
    expect(shown()?.textContent).toContain('jamSetup.shownAs:{"name":"Alex"}');
  });
});

describe('naming the agent', () => {
  const nameInput = () => host.querySelector('[data-jam-agent-name]') as HTMLInputElement;
  const type = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput(), value);
      nameInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it("starts from the agent's proposal and sends the name the owner settles on", async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ intro: 'Ask @reviewer about a pull request. @reviewer-two is someone else.' }), save })); });
    expect(nameInput().value).toBe('reviewer');
    await type('pr-helper');
    // The guest preview and the opening message follow the new name; a longer handle that only starts the same is left alone.
    expect(host.querySelector('[data-jam-preview-agent]')?.textContent).toBe('@pr-helper');
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).toMatchObject({ agent_name: 'pr-helper', intro: 'Ask @pr-helper about a pull request. @reviewer-two is someone else.' });
  });

  it('keeps the opening message on the final name when the field is cleared and retyped', async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ agent_name: 'delivery-tracker', intro: '@delivery-tracker 可以整理用户问题。' }), save })); });
    // Deleted letter by letter down to nothing, then a new name typed letter by letter.
    for (const value of ['delivery-tracke', 'deliv', 'd', '', 'f', 'fe', 'fee', 'feed', 'feedy']) await type(value);
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).toMatchObject({ agent_name: 'feedy', intro: '@feedy 可以整理用户问题。' });
  });

  it('will not create a jam with a name guests cannot type, and offers a fixed one', async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft(), save })); });
    await type('PR helper');
    expect(createButton().disabled).toBe(true);
    expect(host.querySelector('[data-jam-agent-name-error]')?.textContent).toContain('jamAgents.name_spaces');
    const fix = host.querySelector('[data-jam-agent-name-suggestion]') as HTMLButtonElement;
    await act(async () => { fix.click(); });
    expect(nameInput().value).toBe(fix.getAttribute('data-jam-agent-name-suggestion'));
    expect(createButton().disabled).toBe(false);
    await type('');
    expect(createButton().disabled).toBe(true);
    expect(host.querySelector('[data-jam-agent-name-error]')?.textContent).toContain('jamSetup.agentNameEmpty');
  });
});

describe('a session shared as topics', () => {
  const topics = [
    { title: 'Winter hours', summary: 'The page shows **8am to 2pm** in winter.', files: ['report.md'] },
    { title: 'Prices', summary: 'Prices moved into prices.json.' },
    { title: 'A dead end', summary: 'We tried a framework and dropped it.' },
  ];
  const topicDraft = () => draft({ excerpts: [], topics });

  it('lists the topics, not messages, and sends the ones kept', async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: topicDraft(), save })); });
    expect(host.querySelectorAll('[data-jam-topic]').length).toBe(3);
    expect(host.querySelector('[data-jam-share-count]')?.textContent).toBe('jamSetup.shareKicker:{"shared":4,"total":4}');
    expect(section('share').querySelector('[data-jam-section-summary]')?.textContent).toBe('jamSetup.summaryTopics:{"count":3} · jamSetup.summaryFiles:{"count":1}');
    // A topic opens as a page beside the list, with the files it is applied in.
    await click('[data-jam-view="topic:0"]');
    expect(host.querySelector('[data-jam-topic-files="0"]')?.textContent).toContain('report.md');
    await act(async () => { (host.querySelector('[data-jam-topic-keep="2"]') as HTMLInputElement).click(); });
    expect(host.querySelector('[data-jam-topic="2"]')?.getAttribute('data-jam-topic-kept')).toBe('no');
    await act(async () => { createButton().click(); });
    // No raw messages go anywhere; an untouched summary is sent as "keep the agent's".
    expect(save.mock.calls[0][0]).toMatchObject({ excerpts: [], topics: [{ index: 0 }, { index: 1 }] });
    expect(save.mock.calls[0][0].topics![0]).not.toHaveProperty('summary');
  });

  it('lets the owner rewrite a summary, shows it as edited, and can go back to the agent\'s version', async () => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: topicDraft(), save })); });
    // Rewriting happens on the topic's page.
    await click('[data-jam-view="topic:1"]');
    await act(async () => { (host.querySelector('[data-jam-topic-edit="1"]') as HTMLElement).click(); });
    const box = host.querySelector('[data-jam-topic-text="1"]') as HTMLTextAreaElement;
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value);
        box.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await type('Prices now live in prices.json, without currency symbols.');
    expect(host.querySelector('[data-jam-topic="1"] [data-jam-topic-edited]')).not.toBeNull();
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0].topics).toEqual([{ index: 0 }, { index: 1, summary: 'Prices now live in prices.json, without currency symbols.' }, { index: 2 }]);
    // An emptied summary can't be shared; going back to the agent's version clears the edit.
    await type('   ');
    expect(createButton().disabled).toBe(true);
    expect(host.textContent).toContain('jamSetup.blockerTopicEmpty');
    await act(async () => { (host.querySelector('[data-jam-topic-reset="1"]') as HTMLElement).click(); });
    expect(createButton().disabled).toBe(false);
    expect(host.querySelector('[data-jam-topic="1"] [data-jam-topic-edited]')).toBeNull();
  });

  it('still shows a session\'s messages when an older agent sent those', async () => {
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft(), save: vi.fn() })); });
    expect(host.querySelector('[data-jam-topics]')).toBeNull();
    expect(host.querySelector('[data-jam-topic]')).toBeNull();
    expect(host.querySelector('section[aria-label="jamSetup.conversationLabel"]')).not.toBeNull();
    expect(host.querySelector('[data-jam-share-count]')?.textContent).toBe('jamSetup.shareKickerLegacy:{"shared":3,"total":3}');
    // Its files are still rows of the list, and the work area shows the files only.
    expect(host.querySelector('[data-jam-file="report.md"]')?.getAttribute('data-jam-file-kept')).toBe('yes');
    expect(host.querySelector('[data-jam-row="topics"]')).toBeNull();
    expect(host.querySelector('[data-jam-row="artifacts"]')).not.toBeNull();
  });
});

describe('live agent or cloud copy', () => {
  const render = async (over: Partial<Draft>, cloudCopies = true) => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft(over), save, cloudCopies })); });
    return save;
  };
  const sent = async (save: ReturnType<typeof vi.fn>) => {
    await act(async () => { createButton().click(); });
    return save.mock.calls[0][0] as JamSelection;
  };
  const radio = (value: string) => host.querySelector(`[role="radio"][data-hosting="${value}"]`) as HTMLButtonElement;
  const openSettings = async () => {
    await click('[data-jam-section-toggle="access"]');
    expect(section('access').getAttribute('data-open')).toBe('yes');
  };
  const selects = () => [...host.querySelectorAll('select')] as HTMLSelectElement[];
  const policySelect = () => selects().find(s => [...s.options].some(o => o.value === 'approval'))!;
  const accessSelect = () => selects().find(s => [...s.options].some(o => o.value === 'invited'))!;
  const pick = async (select: HTMLSelectElement, value: string) => {
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  it('offers no choice where cloud copies are unavailable, and creates a live jam', async () => {
    const save = await render({ hosting: 'cloud', skills: ['house-style'], knowledge: 'Notes' }, false);
    expect(host.querySelector('[data-jam-hosting]')).toBeNull();
    expect(host.querySelector('[data-jam-pack]')).toBeNull();
    expect(await sent(save)).toMatchObject({ hosting: 'local', skills: [], include_knowledge: false });
  });

  it('starts on a cloud copy unless the agent says the person asked for their live agent', async () => {
    await render({});
    expect(radio('cloud').getAttribute('aria-checked')).toBe('true');
    expect(radio('local').getAttribute('aria-checked')).toBe('false');
    expect(host.querySelector('[data-jam-pack]')).not.toBeNull();
    act(() => root.unmount()); root = createRoot(host);
    await render({ hosting: 'local' });
    expect(radio('local').getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('[data-jam-pack]')).toBeNull();
  });

  it('sends the cloud choice with the skills and knowledge the person kept', async () => {
    const save = await render({ hosting: 'cloud', skills: ['house-style', 'review-notes', 'tone'], knowledge: 'The bakery opens at 7.' });
    const pack = host.querySelector('[data-jam-pack]')!;
    expect(pack.textContent).toContain('The bakery opens at 7.');
    expect(pack.textContent).toContain('jamSetup.packWarning');
    const boxes = [...pack.querySelectorAll('input[data-jam-pack-skill]')] as HTMLInputElement[];
    expect(boxes.map(b => b.checked)).toEqual([true, true, true]);
    await act(async () => { boxes[1].click(); });
    expect(await sent(save)).toMatchObject({ hosting: 'cloud', skills: [0, 2], include_knowledge: true, guest_agent_access: 'open', access: 'link' });
  });

  it('a cloud copy always gets the knowledge summary: no switch, and never a claim of one that was not written', async () => {
    const save = await render({ hosting: 'cloud', knowledge: 'Notes' });
    expect(host.querySelector('[data-jam-pack-knowledge] [role="switch"]')).toBeNull();
    expect(await sent(save)).toMatchObject({ hosting: 'cloud', include_knowledge: true, knowledge: 'Notes' });
    act(() => root.unmount()); root = createRoot(host);
    const empty = await render({ hosting: 'cloud', knowledge: '  ' });
    // Nothing was written: the page says so and never claims a summary.
    expect(host.querySelector('[data-jam-pack-knowledge-gist]')?.textContent).toBe('jamSetup.packNoKnowledge');
    expect(await sent(empty)).toMatchObject({ include_knowledge: false, knowledge: '' });
  });

  it('shows the knowledge summary as one sentence, opens the full text on request, and sends what the owner left', async () => {
    const save = await render({ hosting: 'cloud', knowledge: '## Role\nHow the work is done.', knowledge_summary: 'How the bakery page is built.' });
    const pack = host.querySelector('[data-jam-pack]')!;
    expect(pack.querySelector('li')?.hasAttribute('data-jam-pack-knowledge')).toBe(true);   // first in the list
    expect(pack.querySelector('[data-jam-pack-knowledge-gist]')?.textContent).toBe('How the bakery page is built.');
    expect(host.querySelector('[data-jam-pack-knowledge-text]')).toBeNull();                 // closed until asked for
    expect(host.textContent).not.toContain('jamSetup.packFiles');                            // files are chosen in the gallery, not listed here
    expect(host.querySelector('[data-jam-pack-not-carried]')).not.toBeNull();
    await act(async () => { (host.querySelector('[data-jam-pack-knowledge-toggle]') as HTMLElement).click(); });
    const box = host.querySelector('[data-jam-pack-knowledge-text]') as HTMLTextAreaElement;
    expect(box.value).toBe('## Role\nHow the work is done.');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'How the work is done. Always sign off pages.');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(await sent(save)).toMatchObject({ include_knowledge: true, knowledge: 'How the work is done. Always sign off pages.' });
  });

  it('without the agent\'s sentence, the first line that says something stands in for it', async () => {
    await render({ hosting: 'cloud', knowledge: '## Role\nHelp reviewers navigate the gallery.\n## Conventions\nUse the dark surfaces.' });
    expect(host.querySelector('[data-jam-pack-knowledge-gist]')?.textContent).toBe('Help reviewers navigate the gallery.');
  });

  it('shows nothing about the pack for an agent that stays on the owner\'s computer, and still saves its summary', async () => {
    const save = await render({ hosting: 'local', knowledge: 'How the work is done.', skills: ['house-style'] });
    expect(host.querySelector('[data-jam-pack]')).toBeNull();
    expect(await sent(save)).toMatchObject({ hosting: 'local', knowledge: 'How the work is done.' });
  });

  it('lists skills by name only, ticks the ones the role relies on, and says when there are none', async () => {
    const save = await render({ hosting: 'cloud', knowledge: 'x', skills: ['house-style', 'seo-check'], skills_recommended: ['house-style'],
      skill_notes: { 'house-style': 'How this bakery writes.' } });
    expect(host.querySelector('[data-jam-pack-skills]')?.textContent).not.toContain('How this bakery writes.');
    expect((host.querySelector('[data-jam-pack-skill="house-style"]') as HTMLInputElement).checked).toBe(true);
    expect((host.querySelector('[data-jam-pack-skill="seo-check"]') as HTMLInputElement).checked).toBe(false);
    expect(await sent(save)).toMatchObject({ skills: [0] });
    act(() => root.unmount()); root = createRoot(host);
    await render({ hosting: 'cloud', knowledge: 'x', skills: [] });
    expect(host.querySelector('[data-jam-pack-no-skills]')?.textContent).toBe('jamSetup.packNoSkills');
  });

  it('a live agent open to anyone with the link asks for approval first, and says why', async () => {
    const save = await render({ hosting: 'local', guest_agent_access: 'open', access: 'link' });
    await openSettings();
    expect(policySelect().value).toBe('approval');
    expect(policySelect().querySelector<HTMLOptionElement>('option[value="open"]')!.disabled).toBe(true);
    expect(host.querySelector('[data-jam-policy-note]')?.textContent).toBe('jamSetup.policyNoteCloud');
    await pick(policySelect(), 'open');   // a disabled option can't be chosen in a browser; even forced, it isn't sent
    expect(await sent(save)).toMatchObject({ hosting: 'local', access: 'link', guest_agent_access: 'approval' });
  });

  it('an invite-only live jam may run requests without approval; back on a link it needs approval again', async () => {
    const save = await render({ hosting: 'local', guest_agent_access: 'open', access: 'invited', invited_emails: ['sam@example.com'] });
    await openSettings();
    expect(policySelect().value).toBe('open');
    expect(host.querySelector('[data-jam-policy-note]')).toBeNull();
    await pick(accessSelect(), 'link');
    expect(policySelect().value).toBe('approval');
    expect(host.querySelector('[data-jam-policy-note]')).not.toBeNull();
    await pick(accessSelect(), 'invited');
    expect(policySelect().value).toBe('open');
    expect(await sent(save)).toMatchObject({ access: 'invited', guest_agent_access: 'open', hosting: 'local' });
  });

  it('a cloud copy may run requests for anyone with the link', async () => {
    const save = await render({ hosting: 'local', guest_agent_access: 'open', access: 'link' });
    await openSettings();
    expect(policySelect().value).toBe('approval');
    await act(async () => { radio('cloud').click(); });
    expect(policySelect().value).toBe('open');
    expect(host.querySelector('[data-jam-policy-note]')).toBeNull();
    expect(host.textContent).toContain('jamSetup.guestAccessCloud');
    expect(await sent(save)).toMatchObject({ hosting: 'cloud', access: 'link', guest_agent_access: 'open' });
  });

  it('keeps a choice the person made themselves (approval stays approval in the cloud)', async () => {
    const save = await render({ hosting: 'local', guest_agent_access: 'approval', access: 'link' });
    await act(async () => { radio('cloud').click(); });
    expect(await sent(save)).toMatchObject({ hosting: 'cloud', guest_agent_access: 'approval' });
  });

  it('the choice works from the keyboard', async () => {
    await render({});
    await act(async () => { radio('cloud').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
    expect(radio('local').getAttribute('aria-checked')).toBe('true');
    expect(radio('local').tabIndex).toBe(0);
    expect(radio('cloud').tabIndex).toBe(-1);
  });
});

describe('a created jam with a cloud copy', () => {
  const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, message: 'ok', data }), { status: 200 });
  const jam = { guestUrl: 'https://jam.test/g', ownerUrl: 'https://jam.test/own/s?token=t', slug: 's', token: 't', agentName: 'reviewer' };
  const copy = (over: Record<string, unknown>) => ({ id: 'c1', status: 'waiting_for_pack', error: null, agentName: 'reviewer', packVersion: null, progress: null, ...over });
  const flush = async (n = 10) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  async function open(first: unknown, calls: { url: string; init?: RequestInit }[] = [], next?: (url: string) => Response | undefined) {
    window.location.hash = '#secret';
    await new Promise((r) => setTimeout(r, 0));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return next?.(url) ?? ok({ status: 'published', draft: draft({ hosting: 'cloud' }), jam, copy: first, cloudCopies: true });
    }));
    await act(async () => root.render(React.createElement(JamSetup)));
    await flush();
    return calls;
  }
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); window.location.hash = ''; });

  it('shows what the agent still has to hand over, and never waits for a launcher', async () => {
    const calls = await open(copy({ progress: { missingFiles: ['report.md'], missingSkills: ['house-style'], knowledge: false, wantsKnowledge: true } }));
    expect(host.querySelector('[data-copy-status]')?.getAttribute('data-copy-status')).toBe('waiting_for_pack');
    const missing = host.querySelector('[data-copy-missing]')!.textContent!;
    expect(missing).toContain('jamSetup.copyMissingFiles:{"names":"report.md"}');
    expect(missing).toContain('jamSetup.copyMissingSkills:{"names":"house-style"}');
    expect(missing).toContain('jamSetup.copyMissingKnowledge');
    expect(host.textContent).toContain('jamSetup.createdBodyCloud');
    expect(host.textContent).not.toContain('jamSetup.waitingLauncher');
    expect(calls.some(c => c.url.includes('/guest-links/'))).toBe(false);   // no launcher connection check
  });

  it('a cloud copy asks for no second step, and the page carries the links the agent used to report', async () => {
    await open(copy({ status: 'checking' }));
    expect(host.querySelector('[data-jam-created]')?.getAttribute('data-jam-created')).toBe('cloud');
    expect(host.querySelector('[data-jam-connect-step]')).toBeNull();
    expect((host.querySelector('#jam-guest-link') as HTMLInputElement).value).toBe(jam.guestUrl);
    expect((host.querySelector('#jam-owner-link') as HTMLInputElement).value).toBe(jam.ownerUrl);
    // Created without an account: the link to send is the main action; claiming is offered after it.
    expect(host.querySelector('[data-jam-copy="main"]')?.textContent).toContain('jamSetup.copyLink');
    const claim = host.querySelector('[data-jam-claim]')!;
    expect(claim.textContent).toContain('jamSetup.claimTitle');
    expect(claim.querySelector('a')?.getAttribute('href')).toBe(jam.ownerUrl + '#claim');   // the owner page goes straight to the sign-in
    expect(host.querySelector('#jam-guest-link')!.compareDocumentPosition(claim) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(claim.compareDocumentPosition(host.querySelector('#jam-owner-link')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a live agent is a second step: the page shows the sentence with a pairing code and waits for it', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    await open(null, calls, (url) => url.includes('/jam/agent-codes')
      ? ok({ code: 'K7M2Q-9XWPA', url: 'https://api.test/v1/jam/connect/K7M2Q-9XWPA', expiresInSeconds: 900 })
      : url.includes('/v1/jam/setup') ? ok({ status: 'published', draft: draft({ hosting: 'local' }), jam, cloudCopies: true }) : undefined);
    expect(host.querySelector('[data-jam-created]')?.getAttribute('data-jam-created')).toBe('local');
    expect(host.querySelector('[data-copy-status]')).toBeNull();
    const minted = calls.find(c => c.url.includes('/jam/agent-codes'))!;
    expect(minted.url).toContain('network=s');
    expect(minted.init?.method).toBe('POST');
    const sentence = host.querySelector('[data-jam-connect-step] [data-connect-agent-sentence]')!.textContent!;
    expect(sentence).toContain('Connect my agent reviewer to my OpenAgents Jam');
    expect(sentence).toContain('K7M2Q-9XWPA');
    expect(host.querySelector('[data-connect-agent-status]')?.getAttribute('data-connect-agent-status')).toBe('waiting');
    expect(host.textContent).toContain('jamSetup.connectStepTitle');
  });

  it('a copy that is not registered yet reads as waiting', async () => {
    await open(null);
    expect(host.querySelector('[data-copy-status]')?.getAttribute('data-copy-status')).toBe('waiting_for_pack');
    expect(host.querySelector('[data-copy-missing]')).toBeNull();
  });

  it('follows the copy until it is ready, then stops asking', async () => {
    const states = [copy({}), copy({ status: 'checking' }), copy({ status: 'ready', packVersion: 1 })];
    let asked = 0;
    window.location.hash = '#secret';
    await new Promise((r) => setTimeout(r, 0));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('fetch', vi.fn(async () => ok({ status: 'published', draft: draft({ hosting: 'cloud' }), jam, copy: states[Math.min(asked++, 2)], cloudCopies: true })));
    await act(async () => root.render(React.createElement(JamSetup)));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(host.querySelector('[data-copy-status]')?.getAttribute('data-copy-status')).toBe('waiting_for_pack');
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(host.querySelector('[data-copy-status]')?.getAttribute('data-copy-status')).toBe('checking');
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(host.querySelector('[data-copy-status]')?.getAttribute('data-copy-status')).toBe('ready');
    expect(host.textContent).toContain('jamSetup.copyReadyHint');
    const total = asked;
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(asked).toBe(total);
  });

  it('a failed copy shows the reason and Retry seals the pack again with the owner token', async () => {
    const calls = await open(copy({ status: 'failed', error: 'The copy didn’t answer its readiness check.' }), [],
      url => url.includes('/copy/pack/seal') ? ok({ copy: copy({ status: 'checking', packVersion: 2 }) }) : undefined);
    expect(host.querySelector('[data-copy-status]')?.textContent).toContain('The copy didn’t answer its readiness check.');
    const retry = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('jamSetup.copyRetry')) as HTMLButtonElement;
    await act(async () => { retry.click(); });
    await flush();
    const seal = calls.find(c => c.url.includes('/copy/pack/seal'))!;
    expect(seal.url).toBe('https://api.test/v1/jam/copy/pack/seal?network=s');
    expect(seal.init?.method).toBe('POST');
    expect((seal.init?.headers as Record<string, string>)['X-Workspace-Token']).toBe('t');
    expect(host.querySelector('[data-copy-status]')?.getAttribute('data-copy-status')).toBe('checking');
  });

  it('says so when the retry itself is refused', async () => {
    await open(copy({ status: 'failed', error: 'x' }), [],
      url => url.includes('/copy/pack/seal') ? new Response(JSON.stringify({ code: 409, message: 'The copy is already being checked.', data: null }), { status: 409 }) : undefined);
    const retry = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('jamSetup.copyRetry')) as HTMLButtonElement;
    await act(async () => { retry.click(); });
    await flush();
    expect(host.querySelector('[data-copy-status] [role="alert"]')?.textContent).toBe('The copy is already being checked.');
  });
});

describe('local SVG preview', () => {
  it('becomes a data: URL (never a same-origin page that could run its script)', async () => {
    const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/svg+xml' });
    const url = await svgDataUrl(svg);
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(atob(url.split(',')[1])).toContain('<script>');
  });
});

describe('setup link states', () => {
  async function openSetup(hash: string, response: () => Response) {
    window.location.hash = hash;
    await new Promise((r) => setTimeout(r, 0)); // let the hashchange from setting it fire first
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
  afterEach(() => { vi.unstubAllGlobals(); window.location.hash = ''; });

  it('says an expired link has expired, points to the owner link and My jams, and offers no retry', async () => {
    await openSetup('#old', () => new Response(JSON.stringify({ code: 404, message: 'This setup link is invalid or expired.', data: null }), { status: 404 }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('jamSetup.linkExpired');
    expect(host.querySelector('[data-setup-expired] a')?.getAttribute('href')).toBe('/jams');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'jamSetup.tryAgain')).toBe(false);
  });

  it('shows why a moved or turned-off jam can’t open, without a retry', async () => {
    await openSetup('#moved', () => new Response(JSON.stringify({ code: 410, message: 'The jam has moved or its link was turned off.', data: null }), { status: 410 }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The jam has moved or its link was turned off.');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'jamSetup.tryAgain')).toBe(false);
  });

  it('offers a retry when OpenAgents can’t be reached', async () => {
    window.location.hash = '#tok';
    await new Promise((r) => setTimeout(r, 0));
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('jamSetup.networkError');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'jamSetup.tryAgain')).toBe(true);
  });
});

describe('creating the jam', () => {
  async function createJam(idToken: string | null, hash = '#secret') {
    auth.value = { idToken };
    window.location.hash = hash;
    await new Promise((r) => setTimeout(r, 0));
    const calls: { url: string; init?: RequestInit }[] = [];
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, message: 'ok', data }), { status: 200 });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/confirm')) return ok({ status: 'published', draft: draft(), jam: { guestUrl: 'https://jam.test/g', ownerUrl: 'https://jam.test/own/s?token=t', slug: 's', token: 't', link: { url: 'https://jam.test/g' } } });
      return ok({ status: 'draft', draft: draft() });
    }));
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const form = host.querySelector('form') as HTMLFormElement;
    await act(async () => { form.requestSubmit(); });
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    vi.unstubAllGlobals(); window.location.hash = '';
    return calls.find((c) => c.url.endsWith('/confirm'))!;
  }

  it('creates it in the signed-in account, so there is nothing to save afterwards', async () => {
    const call = await createJam('id-token');
    expect((call.init?.headers as Record<string, string>).Authorization).toBe('Bearer id-token');
  });

  it('creates an unowned jam when nobody is signed in', async () => {
    const call = await createJam(null);
    expect((call.init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('an app’s draft (#draft:) opens and is created with the draft id and the sign-in, never a setup secret', async () => {
    const call = await createJam('id-token', '#draft:d1');
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['X-Jam-Draft']).toBe('d1');
    expect(headers['X-Jam-Setup']).toBeUndefined();
    expect(headers.Authorization).toBe('Bearer id-token');
  });
});


describe('a draft an app made through the Jam MCP server', () => {
  afterEach(() => { vi.unstubAllGlobals(); window.location.hash = ''; auth.value = { idToken: null }; });

  it('asks for a sign-in instead of loading it, and loads nothing meanwhile', async () => {
    auth.value = { idToken: null };
    window.location.hash = '#draft:d1';
    await new Promise((r) => setTimeout(r, 0));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(React.createElement(JamSetup)));
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector('[data-setup-sign-in]')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { (host.querySelector('[data-setup-sign-in] button') as HTMLElement).click(); });
    expect(login).toHaveBeenCalled();
  });

});

describe('the safety check on the setup page', () => {
  const finding = (over: Record<string, unknown> = {}) => ({
    id: 'f1', where: 'topic:0', label: 'Topic “Deploy”', kind: 'secret', type: 'Password', masked: 'hun…ord',
    blocking: true, overridable: true, ignored: false, ...over,
  });
  const report = (guardrail: unknown[], google: unknown[] = [], googleStatus = 'not_configured') => ({
    checkers: [{ id: 'guardrail', status: guardrail.length ? 'found' : 'passed', findings: guardrail }, { id: 'google', status: googleStatus, findings: google }],
    blocked: true, unread: [{ where: 'file:report.md', label: 'File report.md' }],
  });
  const topics = [{ title: 'Deploy', summary: 'We logged in.' }, { title: 'Page', summary: 'Built the page.' }];
  const card = () => host.querySelector('[data-jam-safety]') as HTMLElement;
  const show = async (safety: unknown, save = vi.fn(async (_: JamSelection) => {})) => {
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ topics, excerpts: [] }), save, safety: safety as never })); });
    return save;
  };

  it('waits for the checkers, then shows each one with its result', async () => {
    await show({ report: null, state: 'checking', recheck: vi.fn() });
    expect(card().getAttribute('data-jam-safety')).toBe('checking');
    const submit = host.querySelector('[data-jam-proof-actions] button[type="submit"]') as HTMLButtonElement;
    expect(submit.textContent).toContain('jamSafety.checking');
    expect(submit.disabled).toBe(true);
    expect(section('safety').querySelector('[data-jam-section-summary]')?.textContent).toBe('jamSafety.checking');
    const recheck = vi.fn();
    await show({ report: { ...report([]), blocked: false }, state: 'ready', recheck });
    expect(host.querySelector('[data-jam-safety-checker="guardrail"]')!.getAttribute('data-status')).toBe('passed');
    expect(host.querySelector('[data-jam-safety-checker="google"]')!.textContent).toContain('jamSafety.notConfigured');
    expect(host.querySelector('[data-jam-safety-unread]')!.textContent).toContain('File report.md');
    expect(createButton().disabled).toBe(false);
    await act(async () => { (host.querySelector('[data-jam-safety-recheck]') as HTMLButtonElement).click(); });
    expect(recheck).toHaveBeenCalledOnce();
  });

  it('a secret blocks Create jam until that part is left out or marked not a secret', async () => {
    const save = await show({ report: report([finding()]), state: 'ready', recheck: vi.fn() });
    expect(card().getAttribute('data-jam-safety')).toBe('blocked');
    expect(host.querySelector('[data-jam-safety-finding="f1"]')!.textContent).toContain('hun…ord');
    expect(createButton().disabled).toBe(true);
    expect(host.textContent).toContain('jamSafety.blocker');
    // "Not a secret": our own checker's judgement, which the owner may overrule. Sent with the selection.
    await act(async () => { (host.querySelector('[data-jam-safety-ignore]') as HTMLButtonElement).click(); });
    expect(createButton().disabled).toBe(false);
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).toMatchObject({ safety_ignore: ['f1'], topics: [{ index: 0 }, { index: 1 }] });
  });

  it('a credential Google found cannot be waved through; leaving the topic out lifts the block', async () => {
    await show({ report: report([], [finding({ id: 'g1', overridable: false, type: 'OpenAI API key' })], 'found'), state: 'ready', recheck: vi.fn() });
    expect(host.querySelector('[data-jam-safety-ignore]')).toBeNull();
    expect(createButton().disabled).toBe(true);
    await click('[data-jam-topic-keep="0"]');
    expect(host.querySelector('[data-jam-safety-finding]')).toBeNull();
    expect(createButton().disabled).toBe(false);
  });

  it('shows what Create jam refused: the report on the text as the owner left it', async () => {
    const { GuestThreadError } = await import('@/lib/guest-thread-api');
    const save = vi.fn(async (_: JamSelection) => { throw new GuestThreadError('server', 'The safety check found a secret', 409, { safety: report([finding({ id: 'late' })]) }); });
    await show({ report: { ...report([]), blocked: false }, state: 'ready', recheck: vi.fn() }, save);
    await act(async () => { createButton().click(); });
    expect(host.querySelector('[data-jam-safety-finding="late"]')).not.toBeNull();
    expect(createButton().disabled).toBe(true);
  });
});

describe('the setup layout: sections, one list, and the work area', () => {
  const topics = [
    { title: 'Winter hours', summary: 'The page shows **8am to 2pm** in winter.', files: ['report.md'] },
    { title: 'Prices', summary: 'Prices moved into prices.json.' },
  ];
  const render = async (over: Partial<Draft> = {}, props: Record<string, unknown> = {}) => {
    const save = vi.fn(async (_: JamSelection) => {});
    await act(async () => { root.render(React.createElement(DraftForm, { draft: draft({ excerpts: [], topics, files: ['report.md', 'page.html'], ...over }), save, ...props })); });
    return save;
  };
  const open = (id: string) => section(id).getAttribute('data-open');
  const pills = () => [...host.querySelectorAll('[data-jam-row="topics"] [data-share-topic]')].map(b => b.textContent);
  const chips = () => [...host.querySelectorAll('[data-jam-artifact-chip]')].map(b => b.getAttribute('data-jam-artifact-chip'));

  it('opens only "What to share" at first, and opening a section leaves the others as they are', async () => {
    await render({}, { safety: { report: { checkers: [], blocked: false, unread: [] }, state: 'ready', recheck: vi.fn() } });
    expect(['agent', 'share', 'access', 'safety'].map(open)).toEqual(['no', 'yes', 'no', 'no']);
    await click('[data-jam-section-toggle="access"]');
    expect(['agent', 'share', 'access', 'safety'].map(open)).toEqual(['no', 'yes', 'yes', 'no']);
    await click('[data-jam-section-toggle="share"]');
    expect(['agent', 'share', 'access', 'safety'].map(open)).toEqual(['no', 'no', 'yes', 'no']);
    expect(section('agent').querySelector('[data-jam-section-summary]')?.textContent).toBe('@reviewer · jamSetup.hostingLocal');
    expect(section('access').querySelector('[data-jam-section-summary]')?.textContent).toBe('jamSetup.accessLink · jamSetup.canPost');
    expect(section('safety').querySelector('[data-jam-section-summary]')?.textContent).toBe('jamSafety.passed');
  });

  it('keeps "Your agent" open while a name is missing, and the blocker leads to its section', async () => {
    await render({ agent_name: '' });
    expect(open('agent')).toBe('yes');
    await click('[data-jam-section-toggle="agent"]');
    expect(open('agent')).toBe('yes');   // can't be closed on a name that stops the jam
    act(() => root.unmount()); root = createRoot(host);
    await render({ access: 'invited', invited_emails: [] });
    expect(open('access')).toBe('no');
    expect(host.querySelector('[data-jam-blocker]')?.textContent).toBe('jamSetup.blockerInviteEmpty');
    await click('[data-jam-blocker]');
    expect(open('access')).toBe('yes');
  });

  it('lists topics first, then files; a tick changes what is sent and what the work area shows', async () => {
    const save = await render();
    const rows = [...host.querySelectorAll('[data-jam-share-list] > li')];
    expect(rows.map(r => r.getAttribute('data-jam-topic') ?? r.getAttribute('data-jam-file'))).toEqual(['0', '1', 'report.md', 'page.html']);
    expect(pills()).toEqual(['1Winter hours', '2Prices']);
    expect(chips()).toEqual(['report.md', 'page.html']);
    await click('[data-jam-topic-keep="0"]');
    await click('[data-jam-file-keep="0"]');
    expect(host.querySelector('[data-jam-file="report.md"]')?.getAttribute('data-jam-file-kept')).toBe('no');
    expect(pills()).toEqual(['1Prices']);   // numbered in the order kept
    expect(chips()).toEqual(['page.html']);
    expect(host.querySelector('[data-jam-share-count]')?.textContent).toBe('jamSetup.shareKicker:{"shared":2,"total":4}');
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).toMatchObject({ topics: [{ index: 1 }], files: [1], excerpts: [] });
  });

  it('shows the lead file first (a web page before the others), and falls back when it is left out', async () => {
    await render({}, { sampleBase: '/samples' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x')));
    expect(host.querySelector('[data-jam-file-inline]')?.getAttribute('data-jam-file-inline')).toBe('page.html');
    await click('[data-jam-file-keep="1"]');
    expect(host.querySelector('[data-jam-file-inline]')?.getAttribute('data-jam-file-inline')).toBe('report.md');
    await click('[data-jam-file-keep="0"]');
    // No file left: the first kept topic.
    expect(host.querySelector('[data-jam-topic-page] h2')?.textContent).toBe('Winter hours');
    await click('[data-jam-topic-keep="0"]');
    await click('[data-jam-topic-keep="1"]');
    expect(host.querySelector('[data-jam-desk-empty]')?.textContent).toBe('jamSetup.deskEmpty');
    vi.unstubAllGlobals();
  });

  it('"View" opens a topic as a page with its place among the kept topics, and the way to the next', async () => {
    await render();
    await click('[data-jam-view="topic:0"]');
    const page = () => host.querySelector('[data-jam-topic-page]') as HTMLElement;
    expect(page().textContent).toContain('jamWork.topicPosition:{"index":1,"total":2}');
    expect(page().querySelector('h2')?.textContent).toBe('Winter hours');
    expect(page().querySelector('[data-jam-topic-summary="0"] strong')?.textContent).toBe('8am to 2pm');
    expect(host.querySelector('[data-share-topic="0"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(page().querySelector('[data-jam-topic-previous]')).toBeNull();
    await click('[data-jam-topic-next]');
    expect(page().querySelector('h2')?.textContent).toBe('Prices');
    // The file a topic names opens from its page while that file is shared.
    await click('[data-jam-view="topic:0"]');
    await click('[data-jam-topic-file="report.md"]');
    expect(host.querySelector('[data-jam-file-inline]')?.getAttribute('data-jam-file-inline')).toBe('report.md');
  });

  it('"View" also opens what is not shared, and says so; leaving out what is open puts the lead back', async () => {
    await render();
    await click('[data-jam-topic-keep="1"]');
    await click('[data-jam-view="topic:1"]');
    const page = () => host.querySelector('[data-jam-topic-page]') as HTMLElement;
    expect(page().querySelector('h2')?.textContent).toBe('Prices');
    expect(page().querySelector('[data-jam-not-shared]')?.textContent).toBe('jamSetup.notShared');
    expect(page().querySelector('[data-jam-topic-next], [data-jam-topic-previous]')).toBeNull();
    await click('[data-jam-view="topic:0"]');
    await click('[data-jam-topic-keep="0"]');
    expect(page()).toBeNull();
    expect(host.querySelector('[data-jam-file-inline]')?.getAttribute('data-jam-file-inline')).toBe('page.html');
  });

  it('marks a topic the safety check found something in, on its row and its pill, and opens the check', async () => {
    const finding = { id: 'f1', where: 'topic:1', label: 'Topic “Prices”', kind: 'secret', type: 'Password', masked: 'hun…ord', blocking: true, overridable: true, ignored: false };
    const report = { checkers: [{ id: 'guardrail', status: 'found', findings: [finding] }, { id: 'google', status: 'not_configured', findings: [] }], blocked: true, unread: [] };
    await render({}, { safety: { report, state: 'ready', recheck: vi.fn() } });
    expect(host.querySelector('[data-jam-topic="1"] [data-jam-row-flag]')?.textContent).toBe('jamSetup.secretCount:{"count":1}');
    expect(host.querySelector('[data-jam-topic="0"] [data-jam-row-flag]')).toBeNull();
    expect(host.querySelector('[data-share-topic="1"] [data-jam-topic-flagged]')).not.toBeNull();
    expect(host.querySelector('[data-share-topic="0"] [data-jam-topic-flagged]')).toBeNull();
    expect(open('safety')).toBe('yes');
    expect(section('safety').querySelector('[data-jam-section-summary]')?.textContent).toBe('jamSetup.safetyToReview:{"count":1}');
    // "Show" on the finding opens that topic's page.
    const show = [...section('safety').querySelectorAll('button')].find(b => b.textContent === 'jamSafety.show') as HTMLButtonElement;
    await act(async () => { show.click(); });
    expect(host.querySelector('[data-jam-topic-page] h2')?.textContent).toBe('Prices');
    // Marked "not a secret": no mark, and the section may close again.
    await click('[data-jam-safety-ignore]');
    expect(host.querySelector('[data-jam-row-flag]')).toBeNull();
    expect(host.querySelector('[data-jam-topic-flagged]')).toBeNull();
    expect(section('safety').querySelector('[data-jam-section-summary]')?.textContent).toBe('jamSafety.passed');
  });

  it('a draft of messages with no files has a quiet note in the work area, never an error', async () => {
    await render({ topics: undefined, files: [], excerpts: [{ author: 'owner', text: 'Please review' }] });
    expect(host.querySelector('[data-jam-work-rows]')).toBeNull();
    expect(host.querySelector('[data-jam-desk-empty]')?.textContent).toBe('jamSetup.deskLegacy');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('on a phone there is no work area: a topic opens over the list, and Create jam still sends the selection', async () => {
    wideScreen = false;
    const save = await render();
    expect(host.querySelector('[data-jam-setup-work]')).toBeNull();
    expect(host.querySelector('[data-jam-topic-page]')).toBeNull();
    await click('[data-jam-view="topic:1"]');
    const page = document.body.querySelector('[role="dialog"] [data-jam-topic-page]');
    expect(page?.querySelector('h2')?.textContent).toBe('Prices');
    // A file's "View" is the preview dialog's own trigger.
    expect(host.querySelector('[data-jam-file="page.html"] button')?.getAttribute('aria-label')).toBe('jamSetup.previewFile:{"name":"page.html"}');
    await act(async () => { createButton().click(); });
    expect(save.mock.calls[0][0]).toMatchObject({ topics: [{ index: 0 }, { index: 1 }], files: [0, 1] });
  });

  it('the page header carries the title as it is typed', async () => {
    const { JamSetupShell } = await import('./jam-setup');
    await act(async () => { root.render(React.createElement(JamSetupShell, { status: 'jamSetup.privateDraft', children: React.createElement(DraftForm, { draft: draft(), save: vi.fn() }) })); });
    expect(host.querySelector('[data-jam-setup-title]')?.textContent).toBe('Review');
    expect(host.querySelector('[data-jam-setup-status]')?.textContent).toBe('jamSetup.privateDraft');
    const input = host.querySelector('[data-jam-title]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Bakery review');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-jam-setup-title]')?.textContent).toBe('Bakery review');
  });
});

describe('the secret in a setup link', () => {
  const secret = 'aB3_'.repeat(10) + 'x-Z';
  it('drops a word or a full stop an agent glued onto the link', () => {
    expect(secret).toHaveLength(43);
    expect(linkSecret(`#${secret}It`)).toBe(secret);
    expect(linkSecret(`#${secret}.`)).toBe(secret);
    expect(linkSecret(`#${secret})`)).toBe(secret);
  });
  it('leaves a whole secret, an app draft and a short value as they are', () => {
    expect(linkSecret(`#${secret}`)).toBe(secret);
    expect(linkSecret('#draft:d1')).toBe('draft:d1');
    expect(linkSecret('#tok')).toBe('tok');
    expect(linkSecret('')).toBe('');
  });
});


describe('who is signed in, at the top of the setup page', () => {
  const show = (props: React.ComponentProps<typeof SetupAccount>) => act(async () => { root.render(React.createElement(SetupAccount, props)); });

  it('names the signed-in account', async () => {
    await show({ user: { email: 'alex@example.com', displayName: 'Alex', photoURL: null }, loading: false, onSignIn: vi.fn() });
    const box = host.querySelector('[data-setup-account="signed-in"]')!;
    expect(box.getAttribute('title')).toBe('alex@example.com');
    expect(box.querySelector('[data-setup-account-name]')!.textContent).toBe('jamSetup.signedInAs:{"name":"Alex"}');
    expect(box.textContent).toContain('jamSetup.signedInNote');
    expect(host.querySelector('[data-setup-account-sign-in]')).toBeNull();
  });

  it('says so when nobody is signed in, and offers the sign-in', async () => {
    const onSignIn = vi.fn();
    await show({ user: null, loading: false, onSignIn });
    const box = host.querySelector('[data-setup-account="signed-out"]')!;
    expect(box.textContent).toContain('jamSetup.notSignedIn');
    await act(async () => { (box.querySelector('[data-setup-account-sign-in]') as HTMLButtonElement).click(); });
    expect(onSignIn).toHaveBeenCalledOnce();
  });

  it('shows nothing while the sign-in is still being read', async () => {
    await show({ user: null, loading: true, onSignIn: vi.fn() });
    expect(host.querySelector('[data-setup-account]')).toBeNull();
  });
});
