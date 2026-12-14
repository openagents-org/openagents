'use client';

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, ArrowUpRight, Check, Copy, LoaderCircle, Eye, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AGENT_NAME_MAX, GUEST_CAPABLE_TYPES, agentNameProblem, suggestAgentName } from '@/lib/jam-agents';
import dynamic from 'next/dynamic';
import { Switch } from '@/components/ui/switch';
import { JamFileInline, JamFilePreview, JamFileSource } from './jam-file-preview';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { JamShareList, type ShareRow } from './jam-share-list';
import { JamConversationPicker } from './jam-conversation-picker';
import { plainPreview } from '@/lib/jam-exchanges';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { JamLogo } from '@/components/jam/jam-logo';
import { JamTopicEditor, JamTopicSummary, type JamTopic } from './jam-topic-picker';
import { JamDesk, JamKicker, JamTopicPage, JamWorkRows } from '@/components/jam/jam-work';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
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
  /** The jam is in an account (created signed in, or saved since): the owner link is not the only way back. */
  saved?: boolean;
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

/** The small mono label of the Jam pages ("WHAT IT KNOWS"). */
const kicker = 'font-mono text-[11px] font-normal tracking-[0.14em] uppercase';

function CopyField({ id, label, value, hint, primary = false, action }: { id: string; label: string; value: string; hint: string;
  /** The page's main action: a taller field and a filled button that says what it copies. */
  primary?: boolean;
  /** A second button beside Copy (open the link). */
  action?: React.ReactNode }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  async function copyLink() {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch {}
  }
  return <div className="space-y-2 text-sm font-medium">
    <label htmlFor={id} className={primary ? cn(kicker, 'block text-violet-700') : undefined}>{label}</label>
    {/* On a phone the link gets the whole width (it was cut off beside the button), the buttons their own line. */}
    <div className="flex flex-col gap-2 sm:flex-row">
      <Input id={id} readOnly value={value} onFocus={e => e.currentTarget.select()}
        className={cn('min-w-0 text-[13px] md:text-sm', primary && 'h-11 border-violet-300 bg-violet-50/40 font-mono')} />
      <div className="flex gap-2">
        <Button type="button" variant={primary ? 'default' : 'outline'} onClick={copyLink} aria-live="polite" data-jam-copy={primary ? 'main' : ''}
          className={cn('flex-1 sm:flex-none', primary && 'h-11 bg-violet-700 px-4 font-semibold text-white hover:bg-violet-800')}>
          {copied ? <Check /> : <Copy />}{copied ? t('jamSetup.copied') : t(primary ? 'jamSetup.copyLink' : 'jamSetup.copy')}</Button>
        {action}
      </div>
    </div>
    <p className="text-xs font-normal text-muted-foreground">{hint}</p>
  </div>;
}

/**
 * "Your jam is created": everything the person needs from here on, because the agent that
 * prepared the draft stopped when it handed over the setup link. A cloud copy needs nothing
 * more. A live agent is connected in a second step: one sentence, shown here, to paste into it.
 *
 * In reading order: what happened, the link to send (the one thing most people came for), the
 * offer to claim, and, set apart at the bottom, what is only for the owner.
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
  return <section className={cn(section, 'space-y-6 sm:p-8')} data-jam-created={cloud ? 'cloud' : 'local'}>
    <header className="flex items-center gap-3.5">
      <span className="grid size-11 shrink-0 place-items-center rounded-full bg-violet-100 text-violet-700" aria-hidden="true"><Check className="size-5" strokeWidth={2.5} /></span>
      <div className="min-w-0">
        <h1 className="font-serif text-[28px] leading-tight font-medium tracking-tight">{t('jamSetup.createdTitle')}</h1>
        <p className="truncate text-sm text-muted-foreground" data-jam-created-title="">{draft.title}</p>
      </div>
    </header>
    {cloud ? <>
      <CloudCopyStatus agentName={jam.agentName} initial={copy ?? null} load={loadCopy ?? (async () => copy ?? null)} jam={jam} quiet />
      {fromApp && <p className="text-sm">{t('jamSetup.createdBodyCloudApp')}</p>}
    </> : <div className="space-y-3 rounded-xl border p-4" data-jam-connect-step="">
      <h2 className="text-base font-semibold">{t('jamSetup.connectStepTitle', { agent: jam.agentName })}</h2>
      <p className="text-sm text-muted-foreground">{t('jamSetup.connectStepBody', { agent: jam.agentName })}</p>
      <ConnectAgentPanel viewer="owner" agentName={jam.agentName} mint={mint} />
    </div>}
    {/* The link to send comes first: the jam works as it is. Claiming it is offered, never required. */}
    <CopyField id="jam-guest-link" label={t('jamSetup.guestLink')} value={jam.guestUrl} hint={t('jamSetup.guestLinkHint')} primary
      action={<Button asChild variant="outline" className="h-11" data-jam-open-guest="">
        <a href={jam.guestUrl} target="_blank" rel="noreferrer">{t('jamSetup.openJam')} <ArrowUpRight /></a></Button>} />
    {!signedIn && <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-violet-200 bg-violet-50/60 px-4 py-3 text-sm" role="note" data-jam-claim="">
      <p className="min-w-0 flex-1 basis-64"><span className="font-medium">{t('jamSetup.claimTitle')}</span>{' '}<span className="text-muted-foreground">{t('jamSetup.claimBody')}</span></p>
      <Button asChild variant="outline" size="sm" className="bg-background"><a href={jam.ownerUrl + '#claim'}>{t('jamSetup.claimAction')} <ArrowRight /></a></Button>
    </div>}
    <div className="space-y-3 border-t pt-6" data-jam-created-owner="">
      <p className={cn(kicker, 'text-muted-foreground')}>{t('jamSetup.forYouOnly')}</p>
      <CopyField id="jam-owner-link" label={t('jamSetup.ownerLink')} value={jam.ownerUrl} hint={t('jamSetup.ownerLinkHint')}
        action={<Button asChild variant="outline"><a href={jam.ownerUrl}>{t('jamSetup.openOwnerView')} <ArrowRight /></a></Button>} />
      <p className="text-xs text-muted-foreground">{t('jamSetup.createdLater')}</p>
    </div>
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

type OpenItem = { kind: 'topic' | 'file'; index: number };
type SectionId = 'agent' | 'share' | 'access' | 'safety';

/** Wide enough for the work area beside the panel (Tailwind's `lg`). */
function useWideLayout(): boolean {
  const query = '(min-width: 1024px)';
  const [wide, setWide] = useState(() => typeof window === 'undefined' || typeof window.matchMedia !== 'function' || window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query);
    const update = () => setWide(media.matches);
    update();
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);
  return wide;
}

/** The page header's title follows the form's title field. */
const ShellTitle = createContext<((title: string) => void) | null>(null);

/** One numbered row of the setup panel that opens to its fields. Opening one leaves the others as they are. */
function SetupSection({ id, step, title, summary, tone, open, toggle, children, holder }: {
  id: SectionId; step: number; title: string; summary: React.ReactNode; tone?: 'good' | 'bad';
  open: boolean; toggle: () => void; children: React.ReactNode; holder: (node: HTMLElement | null) => void;
}) {
  const body = useId();
  return <section ref={holder} className="scroll-mt-2 border-b" data-jam-section={id} data-open={open ? 'yes' : 'no'}>
    <h3>
      <button type="button" aria-expanded={open} aria-controls={body} onClick={toggle} data-jam-section-toggle={id}
        className="grid w-full grid-cols-[1.25rem_auto_minmax(0,1fr)_0.75rem] items-baseline gap-2 rounded-sm py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-violet-600/40">
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground" aria-hidden="true">{step}</span>
        <span className="text-sm font-semibold">{title}</span>
        <span className={cn('truncate text-right text-xs text-muted-foreground', tone === 'good' && 'text-emerald-700', tone === 'bad' && 'text-destructive')} data-jam-section-summary="">{summary}</span>
        <span className="text-center text-muted-foreground" aria-hidden="true">{open ? '−' : '+'}</span>
      </button>
    </h3>
    <div id={body} hidden={!open} className="pb-5 pl-7">{children}</div>
  </section>;
}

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
  const { formatDate, formatDateTime, formatNumber, formatFileSize } = useFormatters();
  const formId = useId();
  const uploadedKey = Object.keys(uploads?.files ?? {}).sort().join('\n');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const uploadedFiles = useMemo(() => new Set(Object.keys(uploads?.files ?? {})), [uploadedKey]);
  const [preview, setPreview] = useState<JamSelection | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  // Beside the panel on a wide screen: what is ticked, and the open topic or file. A phone has
  // the panel only, and "View" opens a dialog.
  const wide = useWideLayout();
  // What the owner opened with "View" or from the rows; nothing chosen shows the lead (see `lead`).
  const [openItem, setOpenItem] = useState<OpenItem | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [openSections, setOpenSections] = useState<Record<SectionId, boolean>>({ agent: false, share: true, access: false, safety: false });
  const sectionNodes = useRef<Partial<Record<SectionId, HTMLElement | null>>>({});
  const [context, setContext] = useState<number | null>(null);
  const [title, setTitle] = useState(draft.title);
  const setShellTitle = useContext(ShellTitle);
  useEffect(() => {
    setShellTitle?.(title.trim());
    return () => setShellTitle?.('');
  }, [setShellTitle, title]);
  const [intro, setIntro] = useState(draft.intro || '');
  // The agent proposes its name; the owner may change it. Guests address it as @name, so the
  // opening message follows a rename where it mentions the old one.
  const [agentName, setAgentName] = useState(draft.agent_name);
  // Nobody is asked for their name. The agent sends one it already knows, else the signed-in
  // account's name is used; either is shown in one line the person can change. With neither,
  // the jam has no owner name until someone claims it.
  const [ownerName, setOwnerName] = useState(draft.owner_name || '');
  const [editingOwner, setEditingOwner] = useState(false);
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
  const changeTopic = (i: number, summary: string) => setTopicText(all => all.map((value, index) => index === i ? summary : value));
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
  // What the check found and the owner has not waved through, by the part it is in ("topic:2").
  const openFindings = safetyChecking ? [] : (safetyReport?.checkers ?? []).flatMap(checker => checker.findings).filter(finding => !finding.ignored);
  const flagOf = (where: string) => {
    const found = openFindings.filter(finding => finding.where === where);
    if (!found.length) return undefined;
    return t(found.every(finding => finding.kind === 'secret') ? 'jamSetup.secretCount' : 'jamSetup.safetyToReview', { count: found.length });
  };
  function openSection(id: SectionId) {
    setOpenSections(now => now[id] ? now : { ...now, [id]: true });
    requestAnimationFrame(() => sectionNodes.current[id]?.scrollIntoView?.({ block: 'nearest' }));
  }
  function showFinding(where: string) {
    const rest = where.slice(where.indexOf(':') + 1);
    if (where.startsWith('knowledge') || where.startsWith('skill:')) { openSection('agent'); return; }
    openSection('share');
    if (where.startsWith('topic:') && topics[Number(rest)]) setOpenItem({ kind: 'topic', index: Number(rest) });
    else if (where.startsWith('excerpt:')) setContext(Number(rest));
    else if (where.startsWith('file:') && wide && draft.files.includes(rest)) setOpenItem({ kind: 'file', index: draft.files.indexOf(rest) });
  }
  function toggle(field: 'excerpts' | 'files', index: number) {
    // Leaving out what is open puts the lead back on the desk.
    if (selected[field][index] && openItem?.index === index && (openItem.kind === 'file') === (field === 'files')) setOpenItem(null);
    setSelected(s => ({ ...s, [field]: s[field].map((v, i) => i === index ? !v : v) }));
  }
  function choose(field: 'excerpts' | 'files', indices: number[], include: boolean) {
    const changed = new Set(indices);
    if (!include && openItem && changed.has(openItem.index) && (openItem.kind === 'file') === (field === 'files')) setOpenItem(null);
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

  const inviteProblem = access !== 'invited' ? '' : !invitees.length ? t('jamSetup.blockerInviteEmpty')
    : invitees.length > 100 ? t('jamSetup.blockerInviteMax')
    : invitees.some(email => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) ? t('jamSetup.blockerInviteInvalid') : '';

  const usedChars = messageIds.reduce((n, i) => n + items[i].text.length, 0) + intro.trim().length;
  const overBudget = usedChars > MAX_SHARED_CHARS;
  const nothingShared = !messageIds.length && !fileIds.length && !intro.trim();
  const charParams = { used: formatNumber(usedChars), max: formatNumber(MAX_SHARED_CHARS) };
  const namesMissing = !!nameProblem;
  // The agent section is held open while a name is missing. Keep it open once the name is
  // there too: otherwise it folds away on the first letter typed, taking the field with it.
  useEffect(() => { if (namesMissing) setOpenSections(now => now.agent ? now : { ...now, agent: true }); }, [namesMissing]);
  const emptyTopic = hasTopics ? messageIds.find(i => !topicText[i].trim()) : undefined;
  const blocker = !title.trim() ? t('jamSetup.blockerTitle')
    : nameProblem ? t('jamSetup.blockerAgentName') : inviteProblem ? inviteProblem
    : emptyTopic !== undefined ? t('jamSetup.blockerTopicEmpty')
    : nothingShared ? t('jamSetup.blockerEmpty')
    : overBudget ? t('jamSetup.blockerTooLong', charParams)
    : safetyReport?.blocked ? t('jamSafety.blocker') : '';
  // The section where the blocker is fixed.
  function showBlocker() {
    if (!title.trim()) openSection('share');
    else if (namesMissing) openSection('agent');
    else if (inviteProblem) openSection('access');
    else if (emptyTopic !== undefined) { openSection('share'); setOpenItem({ kind: 'topic', index: emptyTopic }); }
    else if (nothingShared || overBudget) openSection('share');
    else openSection('safety');
  }
  const owner = ownerName.trim() || t('jamSetup.you');
  const totalSelected = messageCount + fileCount;

  const selectedSummary = [
    messageCount ? t(hasTopics ? 'jamSetup.summaryTopics' : 'jamSetup.summaryMessages', { count: messageCount }) : '',
    fileCount ? t('jamSetup.summaryFiles', { count: fileCount }) : '',
  ].filter(Boolean).join(' · ') || t('jamSetup.summaryEmpty');
  const expires = expiry === 'keep' && draft.link_expires_at
    ? t('jamSetup.expiresOn', { date: formatDate(draft.link_expires_at, { year: 'numeric', month: 'short', day: 'numeric' }) })
    : expiry === 'never' ? '' : t('jamSetup.expiresIn', { count: Number(expiry) });
  const accessSummary = [access === 'link' ? t('jamSetup.accessLink') : access === 'signed_in' ? t('jamSetup.accessSignedIn') : t('jamSetup.accessInvited'),
    post ? t('jamSetup.canPost') : t('jamSetup.viewOnly'), expires].filter(Boolean).join(' · ');
  const safetyShown = !!safety || !!refused;
  const safetySummary = safetyChecking ? { text: t('jamSafety.checking') }
    : openFindings.length ? { text: t('jamSetup.safetyToReview', { count: openFindings.length }), tone: 'bad' as const }
    : refused || safety?.state === 'ready' ? { text: t('jamSafety.passed'), tone: 'good' as const }
    : { text: t('jamSafety.error') };

  // On the desk when the owner has opened nothing: the first kept file (a web page before the
  // others), else the first kept topic.
  const keptTopics = hasTopics ? messageIds : [];
  const leadFile = fileIds.find(i => /\.html?$/i.test(draft.files[i])) ?? fileIds[0];
  const lead: OpenItem | null = leadFile !== undefined ? { kind: 'file', index: leadFile } : keptTopics.length ? { kind: 'topic', index: keptTopics[0] } : null;
  const viewing = openItem ?? (wide ? lead : null);
  const notShared = <span data-jam-not-shared="">{t('jamSetup.notShared')}</span>;
  const previewLink = <button type="button" disabled={busy} onClick={previewGuest} data-jam-preview-guest=""
    className="rounded-sm text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-violet-600/40">{t('jamSetup.previewAsGuest')}</button>;

  function topicPage(i: number, bare = false) {
    const topic = topics[i];
    const at = keptTopics.indexOf(i);
    const kept = at >= 0;
    const edited = topicText[i].trim() !== topic.summary.trim();
    const isEditing = !!save && editing === i;
    const neighbour = (j: number | undefined) => j === undefined ? null : { title: topics[j].title, onOpen: () => setOpenItem({ kind: 'topic', index: j }) };
    return <JamTopicPage className={bare ? 'max-w-none rounded-none border-0 px-0 py-0 shadow-none sm:px-0 sm:py-0' : undefined}
      position={kept ? t('jamWork.topicPosition', { index: at + 1, total: keptTopics.length }) : t('jamSetup.rowTopic')}
      title={topic.title}
      byline={<>
        {!kept && notShared}
        {edited && <span data-jam-topic-edited="">{t('jamSetup.topicEdited')}</span>}
        {save && <span className="ml-auto">{isEditing
          ? <Button type="button" size="xs" variant="outline" onClick={() => setEditing(null)} data-jam-topic-done={i}><Check data-icon="inline-start" />{t('common.done')}</Button>
          : <Button type="button" size="xs" variant="ghost" className="text-muted-foreground" onClick={() => setEditing(i)} data-jam-topic-edit={i}><Pencil data-icon="inline-start" />{t('jamSetup.topicEdit')}</Button>}</span>}
      </>}
      previous={kept ? neighbour(keptTopics[at - 1]) : null} next={kept ? neighbour(keptTopics[at + 1]) : null}
      labels={{ previous: t('jamWork.previousTopic'), next: t('jamWork.nextTopic') }}
      actions={topic.files?.length ? <div className="space-y-2" data-jam-topic-files={i}>
        <JamKicker>{t('jamSetup.topicFiles')}</JamKicker>
        <p className="flex flex-wrap gap-1.5">{topic.files.map(name => {
          const at = draft.files.indexOf(name);
          const chip = 'inline-flex h-7 max-w-full items-center rounded-md border bg-background px-2 font-mono text-xs break-all';
          return wide && at >= 0 && selected.files[at]
            ? <button key={name} type="button" className={`${chip} hover:bg-muted/60`} onClick={() => setOpenItem({ kind: 'file', index: at })} data-jam-topic-file={name}>{name}</button>
            : <span key={name} className={`${chip} text-muted-foreground`}>{name}</span>;
        })}</p>
      </div> : undefined}>
      {isEditing
        ? <JamTopicEditor index={i} topic={topic} text={topicText[i]} change={changeTopic} />
        : <div data-jam-topic-summary={i}><JamTopicSummary text={topicText[i]} /></div>}
    </JamTopicPage>;
  }

  const rows: ShareRow[] = [
    ...topics.map((topic, i): ShareRow => ({ kind: 'topic', index: i, title: topic.title, detail: plainPreview(topicText[i]), kept: selected.excerpts[i] ?? false,
      keepLabel: t('jamSetup.topicKeep', { title: topic.title }), edited: topicText[i].trim() !== topic.summary.trim(), flag: flagOf(`topic:${i}`), locked: !save })),
    ...draft.files.map((name, i): ShareRow => {
      const arrived = uploads?.files?.[name];
      return { kind: 'file', index: i, title: name, kept: selected.files[i] ?? false, keepLabel: t('jamSetup.includeFile', { name }), flag: flagOf(`file:${name}`),
        detail: [arrived ? formatFileSize(arrived.bytes) : '', t(!draftUploads ? 'jamSetup.fileLater' : arrived ? 'jamSetup.fileInDraft' : 'jamSetup.fileArriving')].filter(Boolean).join(' · ') };
    }),
  ];
  const allFiles = fileCount > 0 && fileCount === draft.files.length;
  const sectionProps = (id: SectionId, forced = false) => ({
    id, open: openSections[id] || forced, toggle: () => setOpenSections(now => ({ ...now, [id]: !(now[id] || forced) })),
    holder: (node: HTMLElement | null) => { sectionNodes.current[id] = node; },
  });
  const field = 'grid gap-1.5 text-sm font-medium';

  return <JamFileSource sampleBase={sampleBase} uploaded={uploadedFiles} load={loadFile}>
    {preview && <div className="min-h-0 flex-1"><JamGuestReview draft={{ ...draft, agent_name: agentName, excerpts: items }} selection={preview} back={() => {
      setPreview(null); requestAnimationFrame(() => returnTo.current?.focus());
    }} /></div>}
    <div className={preview ? 'hidden' : 'flex min-h-0 flex-1'} data-jam-setup-draft={wide ? 'wide' : 'narrow'}>
      {wide && <div className="flex min-w-0 flex-1 flex-col" data-jam-setup-work="">
        {hasTopics || draft.files.length > 0
          ? <JamWorkRows
              topics={keptTopics.map(i => ({ id: String(i), title: topics[i].title, flagged: !!flagOf(`topic:${i}`) }))}
              artifacts={fileIds.map(i => ({ id: draft.files[i], name: draft.files[i], kind: 'file' as const }))}
              activeTopic={viewing?.kind === 'topic' ? String(viewing.index) : null}
              activeArtifact={viewing?.kind === 'file' ? draft.files[viewing.index] : null}
              onTopic={id => setOpenItem({ kind: 'topic', index: Number(id) })}
              onArtifact={artifact => setOpenItem({ kind: 'file', index: draft.files.indexOf(artifact.id) })}
              labels={{ topics: t('jamWork.topics'), topicsHint: t('jamWork.topicsHint', { count: keptTopics.length }), artifacts: t('jamWork.artifacts'),
                artifactsHint: t('jamWork.artifactsHint', { count: fileCount }), noArtifacts: t(hasTopics ? 'jamWork.noArtifacts' : 'jamSetup.noFilesTicked'), flagged: t('jamWork.flagged') }}
              trailing={previewLink} />
          : <div className="flex shrink-0 justify-end border-b bg-background px-3 py-2 sm:px-4">{previewLink}</div>}
        <JamDesk>
          {!viewing
            ? <p className="grid h-full place-items-center px-6 text-center text-sm text-muted-foreground" data-jam-desk-empty="">{t(hasTopics || draft.files.length > 0 ? 'jamSetup.deskEmpty' : 'jamSetup.deskLegacy')}</p>
            : viewing.kind === 'topic' ? topicPage(viewing.index)
            : <JamFileInline file={draft.files[viewing.index]} note={selected.files[viewing.index] ? undefined : notShared} />}
        </JamDesk>
      </div>}
      <form id={formId} onSubmit={confirm} onKeyDown={event => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && ['text', 'email', 'search'].includes(event.target.type)) event.preventDefault();
      }} className="flex min-h-0 w-full min-w-0 flex-col bg-background lg:w-[440px] lg:shrink-0 lg:border-l" data-jam-setup-panel="">
        <div className="shrink-0 border-b px-4">
          <h2 className="-mb-px inline-block border-b-2 border-foreground py-3 text-[13px] font-semibold">{t('jamSetup.heading')}</h2>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4">
          <SetupSection {...sectionProps('agent', namesMissing)} step={1} title={t('jamSetup.stepAgent')}
            summary={<><span data-jam-preview-agent="">@{agentName || draft.agent_name}</span>{' · '}{t(cloud ? 'jamSetup.hostingCloud' : 'jamSetup.hostingLocal')}</>}>
            <div className="space-y-5">
              <div className="space-y-1.5" data-jam-agent-name-field="">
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
              {editingOwner
                ? <div className="space-y-1.5" data-jam-owner-name-field="">
                    <Label htmlFor={formId + '-owner-name'}>{t('jamSetup.ownerName')}</Label>
                    <Input id={formId + '-owner-name'} value={ownerName} maxLength={60} autoComplete="name" disabled={!save} data-jam-owner-name="" autoFocus
                      onChange={e => { ownerTouched.current = true; setOwnerName(e.target.value); }} />
                    <p className="text-xs text-muted-foreground">{t('jamSetup.ownerNameHelp')}</p>
                  </div>
                : null}
              {cloudCopies && <div data-jam-hosting=""><HostingChoice value={hosting} change={setHosting} stacked /></div>}
              {/* What a cloud copy is built from. A live agent's knowledge summary is still saved with the jam (so it can move to the cloud later), without being shown here. */}
              {cloudCopies && cloud && <PackReview editable={!!save} knowledge={knowledge} setKnowledge={setKnowledge} gist={draft.knowledge_summary}
                skills={offeredSkills} skillNotes={draft.skill_notes ?? {}} skillsOffered={draft.skills != null} selectedSkills={skills}
                toggleSkill={i => setSkills(s => s.map((v, index) => index === i ? !v : v))} />}
            </div>
          </SetupSection>

          <SetupSection {...sectionProps('share')} step={2} title={t('jamSetup.stepShare')} summary={selectedSummary}>
            <div className="flex items-center justify-between gap-2">
              <div data-jam-share-count=""><JamKicker>{t(hasTopics ? 'jamSetup.shareKicker' : 'jamSetup.shareKickerLegacy', { shared: totalSelected, total: items.length + draft.files.length })}</JamKicker></div>
              {/* Many files: tick or untick them in one go (topics are few, and each is worth a look). */}
              {draft.files.length > 5 && (
                <button type="button" className="shrink-0 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" data-jam-files-all=""
                  onClick={() => choose('files', draft.files.map((_, i) => i), !allFiles)}>{t(allFiles ? 'jamSetup.clearAllFiles' : 'jamSetup.selectAllFiles')}</button>
              )}
            </div>
            {!hasTopics && <div className="mt-2 overflow-hidden rounded-lg border">
              <JamConversationPicker messages={items} files={draft.files} owner={owner} agent={agentName}
                selected={selected.excerpts} selectedFiles={selected.files} change={(ids, value) => choose('excerpts', ids, value)} toggleFile={i => toggle('files', i)}
                focusIndex={context} clearFocus={() => setContext(null)} />
            </div>}
            <div className="mt-1">
              <JamShareList rows={rows} hasTopics={hasTopics} active={viewing}
                labels={{ topic: t('jamSetup.rowTopic'), file: t('jamSetup.rowFile'), view: t('jamSetup.view'), edited: t('jamSetup.topicEdited') }}
                toggle={row => toggle(row.kind === 'topic' ? 'excerpts' : 'files', row.index)}
                view={row => setOpenItem({ kind: row.kind, index: row.index })}
                viewFile={wide ? undefined : (row, className) => <JamFilePreview file={row.title} className={className}>{t('jamSetup.view')}</JamFilePreview>} />
            </div>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground" data-jam-session-hint="">{t(!hasTopics ? 'jamSetup.sessionHint' : wide ? 'jamSetup.shareHint' : 'jamSetup.sessionHintTopics')}</p>
            {draft.files.length > 0 && draftUploads && <p className="mt-2 text-xs leading-relaxed text-muted-foreground" data-jam-files-hint="">
              {t(draft.files.every(name => uploadedFiles.has(name)) ? 'jamSetup.draftFilesHint' : 'jamSetup.draftFilesArriving')}</p>}
            <JamKicker className="mt-6">{t('jamSetup.titleKicker')}</JamKicker>
            <div className="mt-2 space-y-4">
              <label className={field}>{t('jamSetup.titleLabel')}<Input required maxLength={120} value={title} onChange={e => setTitle(e.target.value)} data-jam-title="" /></label>
              <label className={field}>{t('jamSetup.introLabel')}
                <Textarea maxLength={8000} value={intro} onChange={e => setIntro(e.target.value)} placeholder={t('jamSetup.introPlaceholder')} data-jam-intro="" />
              </label>
              {usedChars > MAX_SHARED_CHARS * 0.8 && !overBudget && <p className="text-xs tabular-nums text-muted-foreground">{t('jamSetup.charCount', charParams)}</p>}
            </div>
          </SetupSection>

          <SetupSection {...sectionProps('access')} step={3} title={t('jamSetup.guestAccess')} summary={accessSummary}>
            <div className="space-y-4">
              <p className="text-xs leading-relaxed text-muted-foreground">{cloud ? t('jamSetup.guestAccessCloud') : GUEST_CAPABLE_TYPES.includes(draft.agent_type || '')
                ? t('jamSetup.guestAccessCapable')
                : t('jamSetup.guestAccessReadOnly')}</p>
              <label className={field}>{t('jamSetup.whoCanOpen')}
                <select value={access} className={inputStyle} onChange={e => setAccess(e.target.value as Draft['access'])}><option value="link">{t('jamSetup.accessLink')}</option><option value="invited">{t('jamSetup.accessInvited')}</option></select>
                {access === 'link' && <span className="text-xs font-normal text-muted-foreground">{t('jamSetup.accessLinkHint')}</span>}</label>
              {access === 'invited' && <label className={field}>{t('jamSetup.invitedEmails')}<Input aria-invalid={!!emails.trim() && !!inviteProblem} required value={emails} onChange={e => setEmails(e.target.value)} placeholder="alex@example.com, sam@example.com" /></label>}
              <label className="flex items-center justify-between gap-3 text-sm">{t('jamSetup.allowPost')}<Switch checked={post} onCheckedChange={setPost} /></label>
              {post && <><label className={field}>{t('jamSetup.whenGuestAsks')}
                <select value={policy} className={inputStyle} onChange={e => setPolicy(e.target.value as Draft['guest_agent_access'])}><option value="open" disabled={!openAllowed}>{t(openAllowed ? 'jamSetup.policyOpen' : 'jamSetup.policyOpenInviteOnly')}</option><option value="approval">{t('jamSetup.policyApproval')}</option><option value="off">{t('jamSetup.policyOff')}</option></select>
                {!openAllowed && <span className="text-xs font-normal text-muted-foreground" data-jam-policy-note="">{t(cloudCopies ? 'jamSetup.policyNoteCloud' : 'jamSetup.policyNote')}</span>}</label>
                <label className="flex items-center justify-between gap-3 text-sm">{t('jamSetup.allowBring')}<Switch checked={bring} onCheckedChange={setBring} /></label></>}
              <label className={field}>{t('jamSetup.linkExpires')}
                <select className={inputStyle} value={expiry} onChange={e => setExpiry(e.target.value)}>
                  {draft.link_expires_at && <option value="keep">{formatDateTime(draft.link_expires_at)}</option>}
                  <option value="never">{t('jamSetup.expiryNever')}</option><option value="1">{t('jamSetup.expiry1')}</option><option value="7">{t('jamSetup.expiry7')}</option><option value="30">{t('jamSetup.expiry30')}</option>
                </select></label>
            </div>
          </SetupSection>

          {safetyShown && <SetupSection {...sectionProps('safety', !!safetyReport?.blocked)} step={4} title={t('jamSafety.title')} summary={safetySummary.text} tone={safetySummary.tone}>
            <JamSafetyCheck bare className="border-t-0 pt-0" report={safetyReport} state={refused ? 'ready' : safety?.state ?? 'ready'} onRecheck={refused ? undefined : safety?.recheck}
              onShow={showFinding} onIgnore={(finding, ignored) => setIgnoredFindings(now => {
                const next = new Set(now);
                if (ignored) next.add(finding.id); else next.delete(finding.id);
                return next;
              })} />
          </SetupSection>}
        </div>
        {/* Always on screen, under the sections: what still stops the jam, then Create jam. */}
        <div className="shrink-0 space-y-2 border-t bg-background p-4 pb-[max(1rem,env(safe-area-inset-bottom))]" data-jam-proof-actions="">
          {blocker && <button className="block text-left text-xs text-destructive underline underline-offset-2" type="button" onClick={showBlocker} data-jam-blocker="">{blocker}</button>}
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          {/* The one place the owner's name appears, and only when there is one: nothing is asked. */}
          {!editingOwner && ownerName.trim() && <p className="text-xs text-muted-foreground" data-jam-shown-as="">
            {t('jamSetup.shownAs', { name: ownerName.trim() })}
            {save && <>{' · '}<button type="button" className="underline underline-offset-4 hover:text-foreground" data-jam-shown-as-change=""
              onClick={() => { setEditingOwner(true); openSection('agent'); }}>{t('jamSetup.shownAsChange')}</button></>}
          </p>}
          {save && <Button className="h-10 w-full justify-between rounded-md bg-violet-700 px-3.5 font-semibold text-white hover:bg-violet-800 disabled:bg-border disabled:text-muted-foreground disabled:opacity-100 dark:bg-violet-400 dark:text-violet-950 dark:hover:bg-violet-300" disabled={busy || !!blocker || safetyChecking} form={formId} type="submit">
            {busy || safetyChecking ? <LoaderCircle className="animate-spin" /> : null}{safetyChecking ? t('jamSafety.checking') : t('jamSetup.createJam')}<ArrowRight /></Button>}
          {!wide && <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={previewGuest}><Eye />{t('jamSetup.previewAsGuest')}</Button>}
        </div>
      </form>
    </div>
    {/* A phone has no desk: a topic opens over the list. */}
    {!wide && hasTopics && <Dialog open={openItem?.kind === 'topic'} onOpenChange={open => { if (!open) setOpenItem(null); }}>
      <DialogContent className="sm:max-w-2xl" aria-describedby={undefined}>
        <DialogHeader><DialogTitle className="sr-only">{openItem?.kind === 'topic' ? topics[openItem.index].title : ''}</DialogTitle></DialogHeader>
        <DialogBody>{openItem?.kind === 'topic' && topicPage(openItem.index, true)}</DialogBody>
      </DialogContent>
    </Dialog>}
  </JamFileSource>;
}

/**
 * The secret in a setup link's `#…` part. An agent's message sometimes glues
 * the next word or a full stop onto the link ("…Q2wIt", "…Q2w."), and the page
 * then said the link was invalid. A secret is 43 letters, digits, `-` and `_`;
 * anything after that is not part of it.
 */
export function linkSecret(hash: string): string {
  const body = (hash || '').replace(/^#/, '');
  // Only a full secret with something after it; an app's draft (`draft:<id>`) and anything else stay as given.
  return /^[A-Za-z0-9_-]{43}./.test(body) ? body.slice(0, 43) : body;
}

export function JamSetupShell({ children, status, wide = true, aside }: {
  children: React.ReactNode; status?: string;
  /** Shown at the right of the header: who is signed in. */
  aside?: React.ReactNode;
  /** The page fills the screen under the header (the draft); otherwise one narrow, centred column. */
  wide?: boolean;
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
  const [title, setTitle] = useState('');
  return <main className="flex h-dvh flex-col bg-background text-foreground accent-violet-700" data-jam-setup-light="" data-jam-type="">
    <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-background px-4">
      <JamLogo size={28} className="shrink-0" />
      {title && <>
        <span className="h-5 w-px shrink-0 bg-border" aria-hidden="true" />
        <h1 className="min-w-0 truncate text-[15px] font-medium" data-jam-setup-title="">{title}</h1>
      </>}
      {status && <span className="shrink-0 rounded-sm border border-amber-600/45 px-1.5 font-mono text-[11px] leading-5 tracking-wide whitespace-nowrap text-amber-700 uppercase" data-jam-setup-status="">{status}</span>}
      {aside && <div className="ml-auto flex min-w-0 shrink-0 items-center">{aside}</div>}
    </header>
    <ShellTitle.Provider value={setTitle}>
      {wide
        ? <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        : <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-2xl px-3 py-6 min-[375px]:px-5 sm:px-8 sm:py-8">{children}</div></div>}
    </ShellTitle.Provider>
  </main>;
}

/**
 * Who this page is for, at the right of the header: the signed-in account (the jam is then created
 * in it, and "Your name" starts from it), or that nobody is signed in, with the way to sign in.
 * Signing in opens in another tab, so the draft on this page is kept; the page notices on return.
 */
export function SetupAccount({ user, loading, onSignIn }: {
  user: { email: string; displayName: string; photoURL?: string | null } | null; loading: boolean; onSignIn: () => void;
}) {
  const t = useT();
  if (loading) return null;
  if (!user) {
    return <div className="flex items-center gap-2.5" data-setup-account="signed-out">
      <span className="hidden text-right text-xs leading-tight text-muted-foreground sm:block">
        <span className="block font-medium text-foreground">{t('jamSetup.notSignedIn')}</span>
        <span className="block">{t('jamSetup.notSignedInNote')}</span>
      </span>
      <Button size="sm" variant="outline" onClick={onSignIn} data-setup-account-sign-in="">{t('jamSetup.signIn')}</Button>
    </div>;
  }
  const name = (user.displayName || '').trim() || user.email;
  return <div className="flex min-w-0 items-center gap-2.5" data-setup-account="signed-in" title={user.email}>
    <span className="min-w-0 text-right text-xs leading-tight text-muted-foreground">
      <span className="block max-w-[14rem] truncate font-medium text-foreground" data-setup-account-name="">{t('jamSetup.signedInAs', { name })}</span>
      <span className="hidden sm:block">{t('jamSetup.signedInNote')}</span>
    </span>
    {user.photoURL
      // eslint-disable-next-line @next/next/no-img-element
      ? <img src={user.photoURL} alt="" referrerPolicy="no-referrer" className="size-7 shrink-0 rounded-full" />
      : <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-violet-100 text-xs font-semibold text-violet-800">{name.slice(0, 1).toUpperCase()}</span>}
  </div>;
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
      setSecret(linkSecret(window.location.hash));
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
  return <JamSetupShell wide={state?.status === 'draft' && state.mode !== 'add'} status={state?.status === 'draft' ? t('jamSetup.privateDraft') : undefined}
      aside={<SetupAccount user={user} loading={authLoading} onSignIn={() => goToCentralLogin(() => { void signIn(); })} />}>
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
        : state.status === 'published' ? <PublishedJam jam={state.jam} draft={state.draft} fromApp={!!draftId} copy={state.copy} signedIn={!!draftId || !!state.jam.saved}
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
