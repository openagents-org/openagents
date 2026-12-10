'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, CheckCircle2, Copy, LoaderCircle, Eye, Link2, LockKeyhole, Paperclip, MessagesSquare, SlidersHorizontal, X, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AgentIcon } from '@/components/icons/agent-icons';
import { AGENT_NAME_MAX, GUEST_CAPABLE_TYPES, agentNameProblem, suggestAgentName } from '@/lib/jam-agents';
import { agentTypeLabel } from '@/lib/guest-thread';
import dynamic from 'next/dynamic';
import { Switch } from '@/components/ui/switch';
import { JamFilePreview, JamFileSource } from './jam-file-preview';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { JamArtifactPicker } from './jam-artifact-picker';
import { JamConversationPicker } from './jam-conversation-picker';
import { plainPreview } from '@/lib/jam-exchanges';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { JamLogo } from '@/components/jam/jam-logo';
import { JamTopicPicker, type JamTopic } from './jam-topic-picker';
import { Textarea } from '@/components/ui/textarea';
import { getApiBaseUrl } from '@/lib/api-base';
import { GuestThreadError, request } from '@/lib/guest-thread-api';
import { ConnectAgentPanel } from '@/components/guest-thread/connect-agent-dialog';
import { mintOwnerAgentCode, type AgentCode } from '@/lib/jam-pairing';
import { useOpenAgentsAuth } from '@/lib/openagents-auth-context';
import { goToCentralLogin } from '@/lib/auth-redirects';
import { useFormatters, useT, type MessageKey } from '@/lib/i18n';
import { CloudCopyStatus, HostingChoice, PackReview, type CopyView, type Hosting } from './jam-setup-hosting';
import { JamSafetyCheck } from './jam-safety-check';
import { JamAddition, type AdditionState } from './jam-addition';
import { applySelection, safetyOf, type SafetyReport } from '@/lib/jam-safety';

function OpeningPreview() {
  const t = useT();
  return <p role="status" className="py-8 text-sm text-muted-foreground">{t('jamSetup.openingPreview')}</p>;
}

const JamGuestReview = dynamic(() => import('./jam-guest-review').then(module => module.JamGuestReview), {
  loading: () => <OpeningPreview />,
});

export interface Draft {
  title: string;
  agent_name: string;
  agent_type: string | null;
  owner_name: string | null;
  intro: string | null;
  excerpts: { author: 'owner' | 'agent'; text: string; time?: string }[];
  files: string[];
  guest_agent_access: 'open' | 'approval' | 'off';
  access: 'link' | 'signed_in' | 'invited';
  invited_emails: string[];
  guests_can_post: boolean;
  guests_can_bring_agents: boolean;
  link_expires_at: string | null;
  /** What the agent proposed: its own agent, live, or a cloud copy built from a pack (older drafts: live). */
  hosting?: Hosting;
  /** What the agent wrote down for a cloud copy (markdown). */
  knowledge?: string | null;
  /** One sentence from the agent on what its knowledge summary covers. */
  knowledge_summary?: string | null;
  /** Names of the skills the agent can hand to a cloud copy. */
  skills?: string[];
  /** One line about each offered skill, and the ones this role relies on (ticked; absent: all). */
  skill_notes?: Record<string, string>;
  skills_recommended?: string[] | null;
  /** What the session covered, as the agent's summaries. With topics there are no raw messages. */
  topics?: JamTopic[];
}
interface Published {
  slug: string;
  token: string;
  ownerUrl: string;
  guestUrl: string;
  agentName: string;
}
type Review = ({ status: 'draft'; draft: Draft; mode?: undefined } | { status: 'published'; draft: Draft; jam: Published; copy?: CopyView | null; mode?: undefined }
  // An addition to a jam that exists (the agent's "Add to my jam"): its own, simpler review.
  | (AdditionState & { draft: AdditionState['draft'] & { skills?: string[] } }))
  // cloudCopies: this server can run cloud copies, so the page offers the choice.
  & { cloudCopies?: boolean } & DraftUploads;

/** What the agent has handed to the private draft so far (files to preview, each skill's files). */
export interface DraftUploads {
  /** This server takes files into the draft before approval. */
  draftUploads?: boolean;
  uploads?: { files?: Record<string, { bytes: number; contentType: string }>; skills?: Record<string, string[]> };
}

const section = 'space-y-4 rounded-2xl border bg-card p-5 sm:p-6';
// Same limit the backend applies to the shared messages plus the opening message.
const MAX_SHARED_CHARS = 60000;
const inputStyle = 'h-10 w-full rounded-lg border bg-background px-3 text-sm';
const setupApi = () => getApiBaseUrl() + '/v1/jam/setup';
const errorText = (e: unknown, fallback: string) => e instanceof Error ? e.message : fallback;
const TAB_LABELS = { Messages: 'jamSetup.tabMessages', Artifacts: 'jamSetup.tabArtifacts', Settings: 'jamSetup.tabSettings' } as const;

function CopyField({ id, label, value, hint }: { id: string; label: string; value: string; hint: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  async function copyLink() {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch {}
  }
  return <div className="space-y-2 text-sm font-medium">
    <label htmlFor={id}>{label}</label>
    <div className="flex gap-2">
      <Input id={id} readOnly value={value} onFocus={e => e.currentTarget.select()} />
      <Button type="button" variant="outline" onClick={copyLink} aria-live="polite">
        {copied ? <Check /> : <Copy />}{copied ? t('jamSetup.copied') : t('jamSetup.copy')}</Button>
    </div>
    <p className="text-xs font-normal text-muted-foreground">{hint}</p>
  </div>;
}

/**
 * "Your jam is created": everything the person needs from here on, because the agent that
 * prepared the draft stopped when it handed over the setup link. A cloud copy needs nothing
 * more. A live agent is connected in a second step: one sentence, shown here, to paste into it.
 */
function PublishedJam({ jam, draft, fromApp = false, copy, loadCopy, signedIn = false, mintCode }: {
  jam: Published; draft: Draft; fromApp?: boolean; copy?: CopyView | null; loadCopy?: () => Promise<CopyView | null>;
  /** Created while signed in: the jam is in their My jams already. */
  signedIn?: boolean;
  mintCode?: () => Promise<AgentCode>;
}) {
  const t = useT();
  const cloud = draft.hosting === 'cloud';
  const mint = useCallback(() => (mintCode ?? (() => mintOwnerAgentCode({ slug: jam.slug, token: jam.token })))(), [mintCode, jam.slug, jam.token]);
  return <section className={section} data-jam-created={cloud ? 'cloud' : 'local'}>
    <CheckCircle2 className="size-6 text-primary" />
    <h1 className="text-2xl font-semibold">{t('jamSetup.createdTitle')}</h1>
    <p className="text-muted-foreground">{draft.title}</p>
    {cloud ? <>
      <CloudCopyStatus agentName={jam.agentName} initial={copy ?? null} load={loadCopy ?? (async () => copy ?? null)} jam={jam} />
      <p className="text-sm">{t(fromApp ? 'jamSetup.createdBodyCloudApp' : 'jamSetup.createdBodyCloud')}</p>
    </> : <div className="space-y-3 rounded-xl border p-4" data-jam-connect-step="">
      <h2 className="text-base font-semibold">{t('jamSetup.connectStepTitle', { agent: jam.agentName })}</h2>
      <p className="text-sm text-muted-foreground">{t('jamSetup.connectStepBody', { agent: jam.agentName })}</p>
      <ConnectAgentPanel viewer="owner" agentName={jam.agentName} mint={mint} />
    </div>}
    <CopyField id="jam-guest-link" label={t('jamSetup.guestLink')} value={jam.guestUrl} hint={t('jamSetup.guestLinkHint')} />
    <CopyField id="jam-owner-link" label={t('jamSetup.ownerLink')} value={jam.ownerUrl} hint={t('jamSetup.ownerLinkHint')} />
    {!signedIn && <div className="rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm" role="note" data-jam-unsaved="">
      <p className="font-medium">{t('jamSetup.unsavedTitle')}</p>
      <p className="mt-1 text-muted-foreground">{t('jamSetup.unsavedBody')}</p>
    </div>}
    <Button asChild><a href={jam.ownerUrl}>{t(signedIn ? 'jamSetup.openOwnerView' : 'jamSetup.openOwnerViewSave')} <ArrowRight /></a></Button>
    <p className="text-xs text-muted-foreground">{t('jamSetup.createdLater')}</p>
  </section>;
}

export type JamSelection = Pick<Draft, 'title' | 'intro' | 'access' | 'invited_emails' | 'guest_agent_access' | 'guests_can_post' | 'guests_can_bring_agents'> & {
  excerpts: number[]; files: number[]; expiry: string;
  hosting: Hosting; skills: number[]; include_knowledge: boolean;
  /** The name the owner settled on for the agent (the draft proposes one). */
  agent_name: string;
  /** How guests see the owner, as typed on the page. */
  owner_name?: string;
  /** Findings of our own safety check the owner marked "not a secret". */
  safety_ignore?: string[];
  /** The topics kept, each with the owner's rewrite when there is one (drafts with topics). */
  topics?: { index: number; summary?: string }[];
  /** The knowledge summary as the owner left it. */
  knowledge?: string;
};

/** The safety checks on the draft as the agent proposed it, run by the page once it is on screen. */
export interface DraftSafety { report: SafetyReport | null; state: 'checking' | 'ready' | 'failed'; recheck: () => void }

export function DraftForm({ draft, save, sampleBase, cloudCopies = false, uploads, draftUploads = false, loadFile, safety, accountName }: {
  draft: Draft; sampleBase?: string; save?: (selection: JamSelection) => Promise<void>;
  /** The signed-in person's name: what "Your name" starts with when the agent didn't send one. */
  accountName?: string;
  safety?: DraftSafety;
  /** Files and skills already in the private draft, and how to read a file for its preview. */
  uploads?: DraftUploads['uploads']; draftUploads?: boolean; loadFile?: (file: string) => Promise<Blob>;
  /** This server can run cloud copies: offer the choice between a live agent and a cloud copy. */
  cloudCopies?: boolean;
}) {
  const t = useT();
  const { formatDate, formatDateTime, formatNumber } = useFormatters();
  const formId = useId();
  const uploadedKey = Object.keys(uploads?.files ?? {}).sort().join('\n');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const uploadedFiles = useMemo(() => new Set(Object.keys(uploads?.files ?? {})), [uploadedKey]);
  const editor = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<JamSelection | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  // The review card sits beside the steps on a wide screen and after them on a phone, where
  // a bar at the bottom leads to it until it is on screen.
  const review = useRef<HTMLElement>(null);
  const [reviewInView, setReviewInView] = useState(false);
  useEffect(() => {
    const node = review.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setReviewInView(entry.isIntersecting));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const [pane, setPane] = useState<'Messages' | 'Artifacts' | 'Settings'>('Messages');
  const [context, setContext] = useState<number | null>(null);
  const [title, setTitle] = useState(draft.title);
  const [intro, setIntro] = useState(draft.intro || '');
  // The agent proposes its name; the owner may change it. Guests address it as @name, so the
  // opening message follows a rename where it mentions the old one.
  const [agentName, setAgentName] = useState(draft.agent_name);
  // The agent never asks for the person's name: it sends one it already knows, else the page starts
  // from the signed-in account's name, and the person can always change it here.
  const [ownerName, setOwnerName] = useState(draft.owner_name || '');
  const ownerTouched = useRef(false);
  useEffect(() => {
    if (!ownerTouched.current && !draft.owner_name && accountName) setOwnerName(accountName);
  }, [accountName, draft.owner_name]);
  const nameProblem = agentNameProblem(agentName);
  const nameSuggestion = nameProblem && nameProblem !== 'empty' ? suggestAgentName(agentName) : null;
  // The name the opening message currently mentions. It follows the field only through valid
  // names: clearing the field on the way to a new name must not strand the message on a
  // half-typed one ("@d").
  const mentioned = useRef(draft.agent_name);
  function rename(next: string) {
    setAgentName(next);
    const from = mentioned.current;
    if (from && next && !agentNameProblem(next) && from !== next) {
      const mention = new RegExp(`@${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g');
      setIntro(text => text.replace(mention, `@${next}`));
      mentioned.current = next;
    }
  }
  // A session is shared as topic summaries the agent wrote; an older agent sends its messages instead.
  // Either way the rest of the form works with `items`: what guests will read, one entry each.
  const topics = draft.topics ?? [];
  const hasTopics = topics.length > 0;
  const [topicText, setTopicText] = useState(() => topics.map(topic => topic.summary));
  const items: Draft['excerpts'] = hasTopics
    ? topics.map((topic, i) => ({ author: 'agent' as const, text: `## ${topic.title}\n\n${topicText[i] ?? topic.summary}` }))
    : draft.excerpts;
  // A real draft holds what the agent already picked for the owner, so it
  // starts selected; the demo session (no save) starts empty to show picking.
  const [selected, setSelected] = useState({ excerpts: items.map(() => !!save), files: draft.files.map(() => !!save) });
  const [access, setAccess] = useState(draft.access);
  const [emails, setEmails] = useState(draft.invited_emails.join(', '));
  // What the person asked for; `policy` below is what the jam can have.
  const [wantedPolicy, setPolicy] = useState(draft.guest_agent_access);
  // A cloud copy unless the agent's draft says the person asked for their live agent.
  const [hosting, setHosting] = useState<Hosting>(cloudCopies && draft.hosting !== 'local' ? 'cloud' : 'local');
  const offeredSkills = draft.skills ?? [];
  // The agent's account of how it works. The owner reads it here and may change it.
  const [knowledge, setKnowledge] = useState(draft.knowledge ?? '');
  const recommended = draft.skills_recommended;
  const [skills, setSkills] = useState(offeredSkills.map(name => !recommended || recommended.includes(name)));
  const cloud = hosting === 'cloud';
  // A live agent runs on the owner's computer: requests that skip their approval are for invited people only.
  const openAllowed = cloud || access === 'invited';
  const policy = wantedPolicy === 'open' && !openAllowed ? 'approval' : wantedPolicy;
  const [expiry, setExpiry] = useState(draft.link_expires_at ? 'keep' : 'never');
  const [post, setPost] = useState(draft.guests_can_post);
  const [bring, setBring] = useState(draft.guests_can_bring_agents);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const indices = (items: boolean[]) => items.flatMap((yes, i) => yes ? [i] : []);
  const messageIds = indices(selected.excerpts);
  const fileIds = indices(selected.files);
  // Safety check. The page's report reads the draft as proposed; a part the owner has edited
  // since is read again by Create jam, whose refusal carries a report on the text as it is now.
  const [ignoredFindings, setIgnoredFindings] = useState<ReadonlySet<string>>(() => new Set());
  const [refusal, setRefusal] = useState<{ report: SafetyReport; text: string } | null>(null);
  const editedText = JSON.stringify([title, intro, topicText, knowledge]);
  const refused = refusal && refusal.text === editedText ? refusal.report : null;
  const partSelected = (where: string): boolean => {
    const [kind, rest] = [where.slice(0, where.indexOf(':') < 0 ? where.length : where.indexOf(':')), where.slice(where.indexOf(':') + 1)];
    if (kind === 'title') return refused ? true : title === draft.title;
    if (kind === 'intro') return !!intro.trim() && (refused ? true : intro === (draft.intro || ''));
    if (kind === 'topic') return hasTopics && messageIds.includes(Number(rest)) && (refused ? true : topicText[Number(rest)] === topics[Number(rest)]?.summary);
    if (kind === 'excerpt') return !hasTopics && messageIds.includes(Number(rest));
    if (kind === 'file') return fileIds.some(i => draft.files[i] === rest);
    if (kind === 'knowledge') return cloud && !!knowledge.trim() && (refused ? true : knowledge === (draft.knowledge ?? ''));
    if (kind === 'skill') return cloud && offeredSkills.some((name, i) => name === rest && skills[i]);
    return true;
  };
  const baseReport = refused ?? safety?.report ?? null;
  const safetyReport = baseReport ? applySelection(baseReport, partSelected, ignoredFindings) : null;
  const safetyChecking = !!safety && safety.state === 'checking' && !refused;
  function showFinding(where: string) {
    const index = where.startsWith('topic:') || where.startsWith('excerpt:') ? Number(where.slice(where.indexOf(':') + 1)) : null;
    showEditor(index !== null ? 'Messages' : where.startsWith('file:') ? 'Artifacts' : 'Settings', index);
  }
  function toggle(field: 'excerpts' | 'files', index: number) {
    setSelected(s => ({ ...s, [field]: s[field].map((v, i) => i === index ? !v : v) }));
  }
  function choose(field: 'excerpts' | 'files', indices: number[], include: boolean) {
    const changed = new Set(indices);
    setSelected(s => ({ ...s, [field]: s[field].map((v, index) => changed.has(index) ? include : v) }));
  }
  const invitees = [...new Set(emails.trim().toLowerCase().split(/[,;\s]+/).filter(Boolean))];
  function selection(): JamSelection {
    return { title: title.trim(), intro: intro.trim(), excerpts: hasTopics ? [] : messageIds, files: fileIds,
      access, expiry, invited_emails: access === 'invited' ? invitees : [], guest_agent_access: post ? policy : 'off',
      guests_can_post: post, guests_can_bring_agents: post && bring,
      hosting, skills: cloud ? indices(skills) : [], include_knowledge: cloud && !!knowledge.trim(),
      agent_name: agentName.trim(), ...(ownerName.trim() ? { owner_name: ownerName.trim() } : {}), ...(ignoredFindings.size ? { safety_ignore: [...ignoredFindings] } : {}),
      ...(hasTopics ? { topics: messageIds.map(index => ({ index, ...(topicText[index].trim() !== topics[index].summary.trim() ? { summary: topicText[index].trim() } : {}) })) } : {}),
      ...(draft.knowledge != null || knowledge.trim() ? { knowledge: knowledge.trim() } : {}) };
  }
  function previewGuest() {
    returnTo.current = document.activeElement as HTMLElement;
    // The guest view reads what guests will read: the kept topics as the agent's summaries.
    setPreview({ ...selection(), excerpts: messageIds });
  }
  async function confirm(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !save || blocker) return;
    setBusy(true); setError('');
    try {
      await save(selection());
    } catch (e) {
      const report = safetyOf(e);
      // Refused by the safety check: the card shows what it found in the text as it is now.
      if (report) { setRefusal({ report, text: editedText }); setError(''); }
      else setError(errorText(e, t('jamSetup.networkError')));
    } finally { setBusy(false); }
  }
  const messageCount = messageIds.length;
  const fileCount = fileIds.length;

  function showEditor(pane: 'Messages' | 'Artifacts' | 'Settings', messageIndex: number | null = null) {
    setPane(pane);
    setContext(messageIndex);
    requestAnimationFrame(() => {
      editor.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus({ preventScroll: true });
      editor.current?.scrollIntoView({ block: 'start' });
    });
  }
  // Each problem is already phrased as "… in Settings", the place to fix it.
  const inviteProblem = access !== 'invited' ? '' : !invitees.length ? t('jamSetup.blockerInviteEmpty')
    : invitees.length > 100 ? t('jamSetup.blockerInviteMax')
    : invitees.some(email => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) ? t('jamSetup.blockerInviteInvalid') : '';

  const usedChars = messageIds.reduce((n, i) => n + items[i].text.length, 0) + intro.trim().length;
  const overBudget = usedChars > MAX_SHARED_CHARS;
  const nothingShared = !messageIds.length && !fileIds.length && !intro.trim();
  const charParams = { used: formatNumber(usedChars), max: formatNumber(MAX_SHARED_CHARS) };
  const blocker = !title.trim() ? t('jamSetup.blockerTitle')
    : nameProblem ? t('jamSetup.blockerAgentName') : !ownerName.trim() ? t('jamSetup.blockerOwnerName') : inviteProblem ? inviteProblem
    : hasTopics && messageIds.some(i => !topicText[i].trim()) ? t('jamSetup.blockerTopicEmpty')
    : nothingShared ? t('jamSetup.blockerEmpty')
    : overBudget ? t('jamSetup.blockerTooLong', charParams)
    : safetyReport?.blocked ? t('jamSafety.blocker') : '';
  const owner = ownerName.trim() || t('jamSetup.you');
  const typeName = agentTypeLabel(draft.agent_type) || agentName;
  const totalSelected = messageCount + fileCount;
  const firstDay = items[0]?.time?.split(' · ')[0];
  const lastDay = items.at(-1)?.time?.split(' · ')[0];

  const selectedSummary = [
    messageCount ? t(hasTopics ? 'jamSetup.summaryTopics' : 'jamSetup.summaryMessages', { count: messageCount }) : '',
    fileCount ? t('jamSetup.summaryFiles', { count: fileCount }) : '',
  ].filter(Boolean).join(' · ') || t('jamSetup.summaryEmpty');
  const expires = expiry === 'keep' && draft.link_expires_at
    ? t('jamSetup.expiresOn', { date: formatDate(draft.link_expires_at, { year: 'numeric', month: 'short', day: 'numeric' }) })
    : expiry === 'never' ? '' : t('jamSetup.expiresIn', { count: Number(expiry) });

  const proof = <>
    <header className="relative isolate min-h-32 bg-slate-800 [@media(max-height:820px)]:min-h-20 bg-cover bg-[center_60%] p-5 text-white"
      style={{backgroundImage: 'linear-gradient(100deg,rgba(16,29,37,.55),rgba(22,37,53,.10)),url(/images/onboarding/water-lilies.webp)'}}>
      <p className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-black/20 px-2.5 py-1 text-xs font-medium backdrop-blur"><Eye size={13} /> {t('jamSetup.guestView')}</p>
    </header>
    <div className="relative space-y-4 px-5 pb-5 sm:px-6">
      <div className="-mt-5 flex items-end justify-between">
        <span className="grid size-11 place-items-center rounded-xl border bg-card shadow-sm"><AgentIcon name={draft.agent_type || 'default'} size={26} /></span>
        <button type="button" className="inline-flex items-center gap-1.5 py-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => showEditor('Settings')}><Pencil size={12} />{t('jamSetup.editDetails')}</button>
      </div>
      <div>
        <h2 className="break-words text-2xl font-semibold leading-tight tracking-[-.04em]">{title.trim() || t('jamSetup.untitled')}</h2>
        <p className="mt-1.5 break-all text-xs text-muted-foreground" data-jam-preview-agent="">@{agentName || draft.agent_name}</p>
        {intro.trim() && <p className="mt-3 max-h-32 overflow-auto whitespace-pre-wrap break-words text-sm leading-relaxed">{intro.trim()}</p>}
      </div>
      <section className="space-y-2 border-t pt-4">
        <div className="flex items-center justify-between"><h3 className="text-sm font-semibold">{t('jamSetup.included')}</h3><span className="text-xs tabular-nums text-muted-foreground">{selectedSummary}</span></div>
        {!totalSelected ? <p className="flex items-center gap-2 rounded-lg bg-muted/50 p-3 text-xs leading-relaxed text-muted-foreground"><MessagesSquare size={16} className="shrink-0" /> {t('jamSetup.emptySelection')}</p> :
          <ul className="max-h-44 divide-y overflow-y-auto">
            {messageIds.map(i => <li key={i} className="flex items-start gap-2 py-1.5 text-xs">
              <MessagesSquare size={13} className="mt-1 shrink-0 text-muted-foreground" />
              <button type="button" className="min-w-0 flex-1 text-left hover:underline" onClick={() => showEditor('Messages', i)}>
                <span className="block font-medium">{hasTopics ? topics[i].title : items[i].author === 'owner' ? owner : agentName}</span>
                <span className="line-clamp-2 break-words leading-relaxed text-muted-foreground">{plainPreview(hasTopics ? topicText[i] : items[i].text)}</span></button>
              <button type="button" className="rounded p-1.5 text-muted-foreground hover:bg-muted" aria-label={t('jamSetup.removeMessage', { index: i + 1 })} onClick={() => toggle('excerpts', i)}><X size={12} /></button></li>)}
            {fileIds.map(i => <li key={draft.files[i]} className="flex items-center gap-2 py-1.5 text-xs"><Paperclip size={13} className="shrink-0" /><div className="min-w-0 flex-1 break-all"><JamFilePreview file={draft.files[i]}>{draft.files[i]}</JamFilePreview></div>
              <button type="button" className="rounded p-1.5 text-muted-foreground hover:bg-muted" aria-label={t('jamSetup.removeFile', { name: draft.files[i] })} onClick={() => toggle('files', i)}><X size={12} /></button></li>)}
          </ul>}
      </section>
      <button type="button" className="flex w-full items-center gap-2 border-t pt-3 text-left text-xs text-muted-foreground hover:text-foreground" onClick={() => showEditor('Settings')} title={t('jamSetup.editAccess')}>
        {access === 'invited' ? <LockKeyhole size={14} /> : <Link2 size={14} />}<span className="flex-1"><span className="sr-only">{t('jamSetup.editAccess')}: </span>{access === 'link' ? t('jamSetup.accessLink') : access === 'signed_in' ? t('jamSetup.accessSignedIn') : t('jamSetup.accessInvited')}<span className="mt-0.5 block">{post ? t('jamSetup.canPost') : t('jamSetup.viewOnly')}{expires ? ` · ${expires}` : ''}</span></span><SlidersHorizontal size={14} /></button>
      {(safety || refused) && <JamSafetyCheck report={safetyReport} state={refused ? 'ready' : safety?.state ?? 'ready'} onRecheck={refused ? undefined : safety?.recheck}
        onShow={showFinding} onIgnore={(finding, ignored) => setIgnoredFindings(now => {
          const next = new Set(now);
          if (ignored) next.add(finding.id); else next.delete(finding.id);
          return next;
        })} />}
      {usedChars > MAX_SHARED_CHARS * 0.8 && !overBudget && <p className="text-xs tabular-nums text-muted-foreground">{t('jamSetup.charCount', charParams)}</p>}
      {/* Pinned to the bottom of the card (and of the phone sheet), so Create jam is
          on screen however long the selection list gets. */}
      <div className="sticky -bottom-px z-10 -mx-5 -mb-5 space-y-2 border-t bg-card px-5 pt-3 pb-[calc(1.25rem+1px)] sm:-mx-6 sm:px-6" data-jam-proof-actions="">
        {blocker && <button className="text-left text-xs text-destructive underline" type="button"
          onClick={() => showEditor(!title.trim() || inviteProblem ? 'Settings' : 'Messages')}>{blocker}</button>}
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <div className="grid gap-2">
          {save && <Button className="h-11 w-full rounded-xl bg-violet-700 text-white hover:bg-violet-800" disabled={busy || !!blocker || safetyChecking} form={formId} type="submit">
            {busy || safetyChecking ? <LoaderCircle className="animate-spin" /> : null}{safetyChecking ? t('jamSafety.checking') : t('jamSetup.createJam')}<ArrowRight /></Button>}
          <Button type="button" variant={save ? 'outline' : 'default'} className={save ? 'w-full' : 'h-11 w-full rounded-xl bg-violet-700 text-white hover:bg-violet-800'}
            disabled={busy} onClick={previewGuest}><Eye />{t('jamSetup.previewAsGuest')}</Button>
        </div>
      </div>
    </div>
  </>;

  return <JamFileSource sampleBase={sampleBase} uploaded={uploadedFiles} load={loadFile}>{preview && <JamGuestReview draft={{ ...draft, agent_name: agentName, excerpts: items }} selection={preview} back={() => {
    setPreview(null); requestAnimationFrame(() => returnTo.current?.focus());
  }} />}<div hidden={!!preview}><form id={formId} onSubmit={confirm} onKeyDown={event => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && ['text', 'email', 'search'].includes(event.target.type)) event.preventDefault();
  }} className="grid items-start gap-x-8 gap-y-6 pb-20 lg:grid-cols-[minmax(0,1fr)_minmax(320px,35%)] lg:pb-0">
    <header className="space-y-2 lg:col-span-2">
      <h1 className="max-w-4xl text-[clamp(1.75rem,3.2vw,2.5rem)] font-semibold leading-tight tracking-[-0.045em]">{t('jamSetup.heading')}</h1>
      <p className="max-w-2xl text-sm text-muted-foreground sm:text-base">{t(hasTopics ? 'jamSetup.subheadingTopics' : 'jamSetup.subheading')}</p>
    </header>
    <div className="min-w-0 space-y-8">
    <section className="space-y-3" aria-labelledby={formId + '-step-agent'}>
      <StepHeading id={formId + '-step-agent'} step={1} title={t('jamSetup.stepAgent')} />
      <div className="space-y-5 rounded-2xl border bg-card p-4 shadow-sm sm:p-5">
    <div className="max-w-xl space-y-1.5" data-jam-agent-name-field="">
      <Label htmlFor={formId + '-agent-name'}>{t('jamSetup.agentName')}</Label>
      <div className="flex items-center gap-2">
        {/* The mascot guests will see for this name; it changes as the name is typed. */}
        <span className="shrink-0" data-jam-agent-avatar=""><AgentAvatar name={agentName.trim() || draft.agent_name} size={36} /></span>
        <Input id={formId + '-agent-name'} value={agentName} onChange={e => rename(e.target.value)} maxLength={AGENT_NAME_MAX + 8}
          autoComplete="off" autoCapitalize="none" spellCheck={false} className="font-mono" aria-invalid={!!nameProblem}
          disabled={!save} data-jam-agent-name="" />
      </div>
      {nameProblem
        ? <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-destructive" role="alert" data-jam-agent-name-error="">
            {nameProblem === 'empty' ? t('jamSetup.agentNameEmpty') : t(`jamAgents.name_${nameProblem}`, { max: AGENT_NAME_MAX })}
            {nameSuggestion && <Button type="button" variant="outline" size="xs" className="font-mono text-foreground" data-jam-agent-name-suggestion={nameSuggestion}
              onClick={() => rename(nameSuggestion)}>{t('jamAgents.useSuggestion', { name: nameSuggestion })}</Button>}
          </p>
        : <p className="text-xs text-muted-foreground">{t('jamSetup.agentNameHelp', { name: agentName })}</p>}
    </div>
    <div className="max-w-xl space-y-1.5" data-jam-owner-name-field="">
      <Label htmlFor={formId + '-owner-name'}>{t('jamSetup.ownerName')}</Label>
      <Input id={formId + '-owner-name'} value={ownerName} maxLength={60} autoComplete="name" disabled={!save} data-jam-owner-name=""
        aria-invalid={!ownerName.trim()} placeholder={t('jamSetup.ownerNamePlaceholder')}
        onChange={e => { ownerTouched.current = true; setOwnerName(e.target.value); }} />
      <p className="text-xs text-muted-foreground">{t('jamSetup.ownerNameHelp')}</p>
    </div>
    {cloudCopies && <div data-jam-hosting=""><HostingChoice value={hosting} change={setHosting} /></div>}
      {/* What a cloud copy is built from. A live agent's knowledge summary is still saved with the jam (so it can move to the cloud later), without being shown here. */}
      {cloudCopies && cloud && <PackReview editable={!!save} knowledge={knowledge} setKnowledge={setKnowledge} gist={draft.knowledge_summary}
        skills={offeredSkills} skillNotes={draft.skill_notes ?? {}} skillsOffered={draft.skills != null} selectedSkills={skills}
        toggleSkill={i => setSkills(s => s.map((v, index) => index === i ? !v : v))} />}
      </div>
    </section>
    <section className="space-y-3" aria-labelledby={formId + '-step-share'}>
      <StepHeading id={formId + '-step-share'} step={2} title={t('jamSetup.stepShare')} />
    <div id="jam-editor" ref={editor} className="min-w-0 scroll-mt-3 overflow-hidden rounded-2xl border bg-card shadow-sm">
      <div className="flex items-start gap-3 px-4 pb-3 pt-4 sm:px-5">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl border bg-background shadow-xs">
          <AgentIcon name={draft.agent_type || 'default'} size={24} /></span>
        <div className="min-w-0"><h3 className="text-base font-semibold tracking-tight">{t('jamSetup.sessionTitle', { agent: typeName })}</h3>
          <p className="mt-0.5 text-sm leading-snug text-muted-foreground" data-jam-session-hint="">{t(hasTopics ? 'jamSetup.sessionHintTopics' : 'jamSetup.sessionHint')}</p>
          <p className="mt-1 truncate text-xs text-muted-foreground">{owner}{firstDay ? ` · ${firstDay}${lastDay && lastDay !== firstDay ? ' – ' + lastDay : ''}` : ''}</p></div>
      </div>
      <nav aria-label={t('jamSetup.sectionsLabel')} className="grid grid-cols-3 border-b px-1 sm:flex sm:items-center sm:gap-3 sm:px-5">
        {(['Messages', 'Artifacts', 'Settings'] as const).map((name, i) => {
          const Icon = [MessagesSquare, Paperclip, SlidersHorizontal][i];
          return <button key={name} type="button" aria-pressed={pane === name} onClick={() => setPane(name)}
            className={`inline-flex min-h-11 min-w-0 items-center justify-center gap-1 border-b-2 px-1 text-xs sm:min-h-12 sm:gap-1.5 sm:px-2 sm:text-sm font-medium transition-colors ${pane === name ? 'border-violet-600 text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
            <Icon size={15} className="hidden sm:block" />{t(name === 'Messages' && hasTopics ? 'jamSetup.tabTopics' : TAB_LABELS[name])}{name !== 'Settings' && <span className="rounded bg-muted px-1 text-[10px] tabular-nums text-muted-foreground">{formatNumber(name === 'Messages' ? items.length : draft.files.length)}</span>}</button>;
        })}
      </nav>
      <div hidden={pane !== 'Messages'}>
        {hasTopics
          ? <JamTopicPicker topics={topics} text={topicText} kept={selected.excerpts} toggle={i => toggle('excerpts', i)} readOnly={!save}
              change={(i, summary) => setTopicText(all => all.map((value, index) => index === i ? summary : value))} />
          : <JamConversationPicker messages={items} files={draft.files} owner={owner} agent={agentName}
              selected={selected.excerpts} selectedFiles={selected.files} change={(ids, value) => choose('excerpts', ids, value)} toggleFile={i => toggle('files', i)}
              focusIndex={context} clearFocus={() => setContext(null)} />}
      </div>
      <div hidden={pane !== 'Artifacts'}>
        <JamArtifactPicker active={pane === 'Artifacts'} files={draft.files} messages={items} selected={selected.files}
          hint={draftUploads ? t(draft.files.every(name => uploadedFiles.has(name)) ? 'jamSetup.draftFilesHint' : 'jamSetup.draftFilesArriving') : undefined}
          change={(ids, value) => choose('files', ids, value)} showSource={i => showEditor('Messages', i)} />
      </div>
    {pane === 'Settings' && <div className="divide-y"><section className="space-y-4 p-5">
      <label className="grid gap-1.5 text-sm font-medium">{t('jamSetup.titleLabel')}<Input required maxLength={120} value={title} onChange={e => setTitle(e.target.value)} className="h-11 text-base" /></label>
      <label className="grid gap-2 text-sm font-medium">{t('jamSetup.introLabel')}
        <Textarea maxLength={8000} value={intro} onChange={e => setIntro(e.target.value)} placeholder={t('jamSetup.introPlaceholder')} />
      </label>
    </section>
    <section className="space-y-4 p-5"><h2 className="font-semibold">{t('jamSetup.guestAccess')}</h2>
      <p className="text-sm text-muted-foreground">{cloud ? t('jamSetup.guestAccessCloud') : GUEST_CAPABLE_TYPES.includes(draft.agent_type || '')
        ? t('jamSetup.guestAccessCapable')
        : t('jamSetup.guestAccessReadOnly')}</p>
      <label className="grid gap-1.5 text-sm font-medium">{t('jamSetup.whoCanOpen')}
        <select value={access} className={inputStyle} onChange={e => setAccess(e.target.value as Draft['access'])}><option value="link">{t('jamSetup.accessLink')}</option><option value="invited">{t('jamSetup.accessInvited')}</option></select>
        {access === 'link' && <span className="text-xs font-normal text-muted-foreground">{t('jamSetup.accessLinkHint')}</span>}</label>
      {access === 'invited' && <label className="grid gap-1.5 text-sm font-medium">{t('jamSetup.invitedEmails')}<Input aria-invalid={!!emails.trim() && !!inviteProblem} required value={emails} onChange={e => setEmails(e.target.value)} placeholder="alex@example.com, sam@example.com" /></label>}
      <label className="flex items-center justify-between gap-3 text-sm">{t('jamSetup.allowPost')}<Switch checked={post} onCheckedChange={setPost} /></label>
      {post && <><label className="grid gap-1.5 text-sm font-medium">{t('jamSetup.whenGuestAsks')}
        <select value={policy} className={inputStyle} onChange={e => setPolicy(e.target.value as Draft['guest_agent_access'])}><option value="open" disabled={!openAllowed}>{t(openAllowed ? 'jamSetup.policyOpen' : 'jamSetup.policyOpenInviteOnly')}</option><option value="approval">{t('jamSetup.policyApproval')}</option><option value="off">{t('jamSetup.policyOff')}</option></select>
        {!openAllowed && <span className="text-xs font-normal text-muted-foreground" data-jam-policy-note="">{t(cloudCopies ? 'jamSetup.policyNoteCloud' : 'jamSetup.policyNote')}</span>}</label>
        <label className="flex items-center justify-between gap-3 text-sm">{t('jamSetup.allowBring')}<Switch checked={bring} onCheckedChange={setBring} /></label></>}
      <label className="grid gap-1.5 text-sm font-medium">{t('jamSetup.linkExpires')}
        <select className={inputStyle} value={expiry} onChange={e => setExpiry(e.target.value)}>
          {draft.link_expires_at && <option value="keep">{formatDateTime(draft.link_expires_at)}</option>}
          <option value="never">{t('jamSetup.expiryNever')}</option><option value="1">{t('jamSetup.expiry1')}</option><option value="7">{t('jamSetup.expiry7')}</option><option value="30">{t('jamSetup.expiry30')}</option>
        </select></label>
    </section></div>}
    </div>
    </section>
    </div>
    <section id="jam-proof" ref={review} className="min-w-0 scroll-mt-3 space-y-3 lg:sticky lg:top-4" aria-labelledby={formId + '-step-review'}>
      <StepHeading id={formId + '-step-review'} step={3} title={t('jamSetup.stepReview')} />
      <div className="overflow-clip rounded-2xl border bg-card shadow-sm lg:max-h-[calc(100dvh-7.5rem)] lg:overflow-y-auto">{proof}</div>
    </section>
    {!reviewInView && <div className="fixed inset-x-0 bottom-0 z-20 border-t bg-background/95 px-4 pt-2 pb-[max(.5rem,env(safe-area-inset-bottom))] backdrop-blur lg:hidden">
      <Button id={formId + '-review'} type="button" className="h-11 w-full justify-between bg-violet-700 px-4 text-white hover:bg-violet-800"
        onClick={() => review.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })}>
        <span>{t('jamSetup.stepReview')}</span><span>{t('jamSetup.itemCount', { count: totalSelected })} <span aria-hidden>↓</span></span>
      </Button>
    </div>}
  </form></div></JamFileSource>;
}

function StepHeading({ id, step, title }: { id: string; step: number; title: string }) {
  return <h2 id={id} className="flex items-center gap-2.5 text-lg font-semibold tracking-tight">
    <span className="grid size-6 shrink-0 place-items-center rounded-full bg-violet-700 text-xs font-semibold tabular-nums text-white" aria-hidden>{step}</span>{title}</h2>;
}

export function JamSetupShell({ children, status, wide = true }: {
  children: React.ReactNode; status?: string; wide?: boolean;
}) {
  // Always light: undo the app theme's dark class while this page is open, and put it back after.
  useEffect(() => {
    const root = document.documentElement;
    const wasDark = root.classList.contains('dark');
    const apply = () => {
      if (root.classList.contains('dark')) root.classList.remove('dark');
      if (!root.classList.contains('light')) root.classList.add('light');
      if (root.style.colorScheme !== 'light') root.style.colorScheme = 'light';
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => {
      observer.disconnect();
      if (wasDark) { root.classList.remove('light'); root.classList.add('dark'); root.style.colorScheme = 'dark'; }
    };
  }, []);
  return <main className="h-dvh overflow-y-auto bg-muted/35 text-foreground accent-violet-700" data-jam-setup-light="">
    <header className="border-b bg-background">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4 sm:px-8">
        <JamLogo size={24} />
        {status && <span className="ml-auto text-xs text-muted-foreground">{status}</span>}
      </div>
    </header>
    <div className={`mx-auto px-3 py-6 min-[375px]:px-5 sm:px-8 sm:py-8 ${wide ? 'max-w-6xl' : 'max-w-2xl'}`}>{children}</div>
  </main>;
}

type SetupError = { key: MessageKey; expired?: boolean } | { text: string; final?: boolean };

export function JamSetup() {
  const t = useT();
  // Signed in: the jam is created in this account (in My jams, nothing to save).
  const { idToken, loading: authLoading, signIn, user } = useOpenAgentsAuth();
  // An account without a name shows its email address: guests get the part before the @.
  const accountName = (user?.displayName || '').split('@')[0].trim().slice(0, 60);
  const [secret, setSecret] = useState<string | null>(null);
  // "#draft:<id>": a draft an app made through the Jam MCP server. It opens with the
  // signed-in account that asked for it, not a secret in the link.
  const draftId = secret?.startsWith('draft:') ? secret.slice('draft:'.length) : null;
  const needsSignIn = !!draftId && !authLoading && !idToken;
  const draftHeaders = (): Record<string, string> => draftId
    ? { 'X-Jam-Draft': draftId, ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) }
    : { 'X-Jam-Setup': secret! };
  const [state, setState] = useState<Review>();
  // Kept as a key where we wrote the message, so it follows a language switch.
  const [error, setError] = useState<SetupError | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    function readLink() {
      setState(undefined);
      setError(null);
      setSecret(window.location.hash.slice(1));
    }
    readLink();
    window.addEventListener('hashchange', readLink);
    return () => window.removeEventListener('hashchange', readLink);
  }, []);
  useEffect(() => {
    if (secret === null) return;
    if (!secret) { setError({ key: 'jamSetup.noSecret' }); return; }
    if (draftId && !idToken) return;  // waits for the sign-in
    let active = true;
    setError(null);
    request<Review>(setupApi(), { headers: draftHeaders(), cache: 'no-store' })
      .then(s => { if (active) setState(s); })
      .catch(e => {
        if (!active) return;
        // Setup links last an hour; retrying an expired one can't help.
        if (e instanceof GuestThreadError && e.status === 404) setError({ key: 'jamSetup.linkExpired', expired: true });
        // 410: the jam moved or its link was turned off. The server says which; retrying can't change it.
        else if (e instanceof GuestThreadError && e.status === 410) setError({ text: e.message, final: true });
        else if (e instanceof GuestThreadError && e.kind === 'network') setError({ key: 'jamSetup.networkError' });
        else setError(e instanceof Error ? { text: e.message } : { key: 'jamSetup.networkError' });
      });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret, attempt, draftId ? idToken : null]);
  // The agent uploads the listed files while the person is already reading the page: pick them
  // up as they arrive (only the list of uploads changes; nothing the person edited is touched).
  const waitingForFiles = state?.status === 'draft' && !!state.draftUploads
    && (state.draft.files.some(name => !state.uploads?.files?.[name]) || (state.draft.skills ?? []).some(name => !state.uploads?.skills?.[name]));
  useEffect(() => {
    if (!waitingForFiles) return;
    let active = true;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > 10 * 60_000) { clearInterval(timer); return; }
      request<Review>(setupApi(), { headers: draftHeaders(), cache: 'no-store' })
        .then(next => { if (active) setState(now => (now?.status === 'draft' && next.status === 'draft' ? { ...now, uploads: next.uploads } : now)); })
        .catch(() => { /* the next tick tries again */ });
    }, 4000);
    return () => { active = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingForFiles, secret, draftId ? idToken : null]);
  // The safety checks run once the draft is on screen, and again when a file or skill arrives.
  const [safety, setSafety] = useState<{ report: SafetyReport | null; state: 'checking' | 'ready' | 'failed' }>({ report: null, state: 'checking' });
  const [safetyRun, setSafetyRun] = useState(0);
  const isDraft = state?.status === 'draft';
  const arrived = isDraft ? [...Object.keys(state.uploads?.files ?? {}), ...Object.keys(state.uploads?.skills ?? {})].sort().join('\n') : '';
  useEffect(() => {
    if (!isDraft) return;
    let active = true;
    setSafety(now => ({ ...now, state: 'checking' }));
    request<{ safety: SafetyReport }>(setupApi() + '/safety', { method: 'POST', headers: draftHeaders(), cache: 'no-store' })
      .then(result => { if (active) setSafety({ report: result.safety, state: 'ready' }); })
      .catch(() => { if (active) setSafety({ report: null, state: 'failed' }); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDraft, arrived, safetyRun, secret, draftId ? idToken : null]);
  const loadFile = useCallback(async (file: string): Promise<Blob> => {
    const response = await fetch(`${setupApi()}/files/${encodeURIComponent(file)}`, { headers: draftHeaders(), cache: 'no-store', credentials: 'omit' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret, draftId ? idToken : null]);
  return <JamSetupShell wide={state?.status === 'draft'} status={state?.status === 'draft' ? t('jamSetup.privateDraft') : undefined}>
      {needsSignIn ? <div className={section} data-setup-sign-in=""><p>{t('jamSetup.signInToReview')}</p>
          <Button onClick={() => goToCentralLogin(() => { void signIn(); })}>{t('jamSetup.signInButton')}</Button></div>
        : error ? <div className={section}><p role="alert">{'key' in error ? t(error.key) : error.text}</p>
          {'key' in error && error.expired
            ? <p className="text-sm text-muted-foreground" data-setup-expired="">{t('jamSetup.linkExpiredHelp')} <a href="/jams" className="font-medium text-foreground underline underline-offset-2">{t('jamSetup.myJams')}</a>{t('jamSetup.linkExpiredHelpEnd')}</p>
            : secret && !('final' in error && error.final) && <Button variant="outline" onClick={() => setAttempt(x => x + 1)}>{t('jamSetup.tryAgain')}</Button>}</div>
        : !state ? <p role="status">{t('jamSetup.loadingDraft')}</p>
        : state.mode === 'add' ? <JamAddition state={state} safety={{ ...safety, recheck: () => setSafetyRun(n => n + 1) }} save={async selection => {
          const result = await request<Review>(setupApi() + '/add', { method: 'POST', headers: { 'Content-Type': 'application/json', ...draftHeaders() }, body: JSON.stringify(selection) });
          if (window.location.hash.slice(1) === secret) setState(result);
        }} />
        : state.status === 'published' ? <PublishedJam jam={state.jam} draft={state.draft} fromApp={!!draftId} copy={state.copy} signedIn={!!draftId}
          loadCopy={async () => {
            const next = await request<Review>(setupApi(), { headers: draftHeaders(), cache: 'no-store' });
            return next.status === 'published' ? next.copy ?? null : null;
          }} />
        : <DraftForm draft={state.draft} accountName={accountName} cloudCopies={!!state.cloudCopies} uploads={state.uploads} draftUploads={!!state.draftUploads} loadFile={loadFile}
          safety={{ ...safety, recheck: () => setSafetyRun(n => n + 1) }} save={async selection => {
          const result = await request<Review>(setupApi() + '/confirm', { method: 'POST',
            headers: { 'Content-Type': 'application/json', ...draftHeaders(), ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
            body: JSON.stringify(selection) });
          if (window.location.hash.slice(1) === secret) setState(result);
        }} />}
  </JamSetupShell>;
}
