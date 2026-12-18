'use client';

import { jamSignal } from '@/lib/jam-signal';
import { JamLogo } from '@/components/jam/jam-logo';
import { JAM_SHEET, JamDesk, JamKicker, JamTag, JamWorkRows, type WorkArtifact, type WorkTopic } from '@/components/jam/jam-work';
import { JamNoteEmbed, JamNotePage, splitNote } from '@/components/jam/jam-note';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Check, ChevronsUpDown, Clock, Cloud, Copy, Eye, Laptop, MessageSquare, NotebookText, PanelRight, Plus, UserPlus, X, Pencil } from 'lucide-react';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { STRIP as BANNER_STRIP } from '@/components/chat/chat-view-banners';
import { IntermediateSteps } from '@/components/chat/intermediate-steps';
import { WorkingBubble } from '@/components/chat/working-bubble';
import { filterThreadSteps, groupMessages, groupKey } from '@/components/chat/chat-message-groups';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Marker, MarkerContent } from '@/components/ui/marker';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from '@/components/ui/sidebar';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { JamHeaderCrowd } from './jam-header-crowd';
import { JamPageActions, JamPageFoot, JamVersionLine } from './jam-page-bar';
import { InlineImagesContext, isImageName, type InlineImages } from '@/components/chat/inline-images';
import { isControlMessage } from '@/lib/control-messages';
import { useFormatters, useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
import { JamNotifyOffer, JamNotifyToggle, useJamNotifications } from '@/components/jam/jam-notifications';
import { GuestThreadError, type GuestIdentity, type GuestThreadAgent, type GuestThreadInfo, type PinnedArtifact } from '@/lib/guest-thread-api';
import { AgentPlacePopover, type AgentPlaceKind } from './agent-place-popover';
import { Clamped } from '@/components/share/clamped';
import { LiveBadge } from '@/components/share/jam-live';
import { MarkdownContent } from '@/components/chat/markdown-content';
import type { ArtifactCommentsSetup } from './artifact-comments';
import { NoteComments } from './note-comments';
import { useNoteLanguage } from './note-language';
import type { CommentsClient } from '@/lib/jam-comments';
import { CopyCreditsLine, VerifyCreditsCard, useJamCredits, type LoadCredits } from './copy-credits';
import {
  jamTopics,
  type JamTopicSummary,
  agentDisplayName,
  agentTypeLabel,
  composeOutgoing,
  copyState,
  isCloudCopy,
  jamRunOf,
  defaultAskAgent,
  guestAvatarSeed,
  humanSeed,
  formatBalance,
  isOptimistic,
  newPendingSend,
  splitSeed,
  mentionsAgent,
  guestOf,
  isOwnerMessage,
  threadPeople,
  toWorkspaceAgents,
  type ThreadPerson,
  type ThreadViewer,
} from '@/lib/guest-thread';
import { GuestComposer } from './guest-composer';
import { AddFromAgentDialog, type AddFromAgent } from './add-from-agent';
import { arrangeQueuedMessages, waitingRequests } from '@/components/chat/use-queued-messages';
import { GuestMessageRow, JamAvatarsContext, PersonAvatar } from './guest-message-row';
import { JamAccountMenu, type JamAccount, type JamAccountCredits } from '@/components/jam/jam-account-menu';
import { GuestNameDialog } from './guest-name-dialog';
import type { DecideRequest } from './share-request-status';
import { ShareArtifactViewer, ShareFileBody, downloadShareFile, fileSelection, selectionKey, shareAttachmentSource, useFreshSelection, type ShareSelection } from './share-resources';
import { ShareBrowserThumb, ShareFileThumb, ShareRoutineThumb } from './share-artifact-thumb';
import { useShareResources } from './use-share-resources';
import { mainArtifact, type ShareFile, type ShareResourceSource, type ShareResources } from '@/lib/share-resources';
import type { AttachmentSource } from '@/components/chat/message-attachments';
import { GuestRequestsBanner, type PendingGuestRequest } from '@/components/share/guest-requests-banner';
import { isReleasedCopy, isShareNotice, requestDecisions, requestStatus, shareRequestOf, type ShareRequestStatus } from '@/lib/share-requests';
import type { SendResult } from './use-guest-thread';

/** How long after asking an agent we keep showing "working…" with no reply. */
const WORKING_WINDOW_MS = 10 * 60 * 1000;

interface GuestThreadViewProps {
  info: GuestThreadInfo;
  messages: WorkspaceMessage[];
  hasOlder: boolean;
  olderState?: 'idle' | 'loading' | 'error';
  onLoadOlder?: () => void;
  /** Who is looking: a guest (default) or the share's owner in the owner page. */
  viewer?: 'guest' | 'owner';
  guest?: GuestIdentity | null;
  nameRequest?: { reason: 'first-post' | 'session-expired' | 'sign-in' } | null;
  /** Guest page: sign in (a signed-in jam asks at the first post). */
  /** The signed-in account of the person looking (their real picture, and the account menu). */
  account?: JamAccount | null;
  /** "Add from my agent": the sentence that lets this person's own agent add topics and files (owner, invited guests). */
  addFromAgent?: AddFromAgent | null;
  /** The owner changes the title, the agent's name or the opening message (opens the dialog). */
  onEditDetails?: () => void;
  onSignOut?: () => void;
  /** Start a sign-in; `signup` sends a new visitor to create an account first. */
  onSignIn?: (mode?: 'signup' | 'signin') => void;
  sendTick: number;
  send: (pending: ReturnType<typeof newPendingSend>) => SendResult;
  retry: (localId: string) => void;
  /** Take back one of the viewer's own requests while it waits in the agent's queue. */
  cancelQueued?: (queueId: string) => Promise<void>;
  join?: (name: string) => Promise<unknown>;
  cancelName?: () => void;
  /** Buttons at the end of the thread header (owner: guest link, "Keep this conversation"; guest: "Continue in my workspace"). */
  /** What the header keeps under More (the owner's publish and My jams, a reader's views and likes). */
  headerActions?: ReactNode;
  /** The one header button that stays in view: claim or move for the owner, fork for a reader. */
  headerPrimary?: ReactNode;
  /** The owner's Share: open the guest link and who may use it. Without it, Share copies the jam's address. */
  onShare?: () => void;
  /** Owner page: guests' requests waiting (a strip under the status banner). */
  requests?: PendingGuestRequest[];
  /** Owner page: decisions recorded here, before the thread's notice arrives. */
  decisions?: Record<string, ShareRequestStatus>;
  /** Owner page: approve or decline a held guest request. */
  onDecide?: DecideRequest;
  /** Where the thread's artifacts, routines and attachment bytes come from (guest link or owner page). */
  resourceSource?: ShareResourceSource | null;
  /** Guest page: the owner removed this guest; they can still read. */
  removed?: boolean;
  /** Owner page: the owner's panel at the top of the sidebar (and its phone sheet). */
  ownerPanel?: ReactNode;
  /** A strip at the top of the conversation (owner page: "not saved yet", phone warning). */
  topBanner?: ReactNode;
  /** Owner page: the artifact the owner opens is open for guests (null = closed). */
  /** `'none'`: "don't show to guests" — nothing is pinned and the jam's main artifact doesn't open by itself. */
  onPinChange?: (ref: PinnedArtifact | null | 'none') => void;
  /** Guest page: where "I closed the owner's artifact" is remembered (sessionStorage). */
  pinStorageKey?: string;
  /** Guest page in the owner's preview: read only, nothing posts. */
  preview?: boolean;
  /** The page's height. It fills the window, except inside another page (the setup page's preview). */
  frameClassName?: string;
  /** Add or remove the jam's agents (owner: theirs; guest: their own, when allowed). */
  agentActions?: AgentActions;
  /** Owner page: `npx -y <launcher>`, to offer the command that starts an offline agent. */
  launcherCommand?: string;
  /** Owner page: opens "Connect agent" (a pairing code for any of the owner's computers). */
  onConnectAgent?: () => void;
  /** Owner page: "Invite people" (opens the link settings at who can open the jam). */
  onInvite?: () => void;
  /** Owner only: opens "Update with my agent" (the sentence that hands the jam to the owner's agent). */
  onUpdateWithAgent?: () => void;
  /** The viewer's credits for a cloud copy (null result: signed out). Without it no credits line shows. */
  loadCredits?: LoadCredits | null;
  /** Guest page of a published jam, for someone who isn't in it: shown where the message box would be ("read-only, fork it"). */
  composerReplacement?: ReactNode;
  /** Comments on the jam's artifacts (absent: the feature isn't offered here). */
  commentsClient?: CommentsClient;
  /** Send the signed-in person's verification email again (the trial credits wait for it). */
  onResendVerification?: () => Promise<{ alreadyVerified: boolean }>;
}

const PANEL_WIDTH_KEY = 'oa-jam-chat-width';

/** Was the owner's open artifact closed by this guest (this tab, this link)? */
function pinClosed(key?: string): boolean {
  if (!key) return false;
  try { return sessionStorage.getItem(key) === '1'; } catch { return false; }
}
function setPinClosed(key: string | undefined, closed: boolean) {
  if (!key) return;
  try { if (closed) sessionStorage.setItem(key, '1'); else sessionStorage.removeItem(key); } catch { /* ignore */ }
}

/** The shelf's entry for a pinned artifact, once the thread's resources have it. */
function selectionForPin(pin: PinnedArtifact | null | undefined, resources: ShareResources): ShareSelection | null {
  if (!pin) return null;
  if (pin.kind === 'file') {
    const file = resources.files.find((f) => f.id === pin.id);
    return file ? fileSelection(file) : null;
  }
  const tab = resources.browsers.find((b) => b.id === pin.id);
  return tab ? { kind: 'browser', id: tab.id, title: tab.title, url: tab.url } : null;
}

/**
 * The shared thread in the workspace's shell: the sidebar on the app
 * background, the conversation in the inset card (header, banners, messages,
 * composer). On a phone: the workspace's mobile top bar, the sidebar in a sheet.
 */
/** Under a dollar left: the account row turns amber before a request is refused. */
const LOW_CREDITS_MICROS = 1_000_000;

export function GuestThreadView({ info, messages, hasOlder, olderState = 'idle', onLoadOlder, viewer = 'guest', guest = null, nameRequest = null, sendTick, send, retry, cancelQueued, join, cancelName, headerActions, headerPrimary, onShare, requests, decisions, onDecide, resourceSource = null, removed = false, ownerPanel, topBanner, onPinChange, pinStorageKey, preview = false, agentActions, launcherCommand, onConnectAgent, onInvite, onUpdateWithAgent, onSignIn, loadCredits, onResendVerification, commentsClient, composerReplacement, account = null, onSignOut, addFromAgent = null, onEditDetails, frameClassName = 'h-dvh' }: GuestThreadViewProps) {
  const t = useT();
  const { formatNumber } = useFormatters();
  const isOwner = viewer === 'owner';
  const threadViewer = useMemo<ThreadViewer>(
    () => ({ guestId: guest?.id ?? null, isOwner, ownerName: info.owner.name }),
    [guest?.id, isOwner, info.owner.name],
  );
  const title = info.thread.title || info.thread.name;
  const agents = useMemo(() => toWorkspaceAgents(info.agents), [info.agents]);
  const agentNames = useMemo(() => agents.map((a) => a.agentName), [agents]);
  const agentLabels = useMemo(() => Object.fromEntries(info.agents.map((a) => [a.name, agentDisplayName(a)])), [info.agents]);
  const people = useMemo(() => threadPeople(messages, info.owner.name, guest, isOwner), [messages, info.owner.name, guest, isOwner]);
  /** Made without a name and not claimed: `info.owner.name` is only the word "Owner". */
  const unnamedOwner = info.owner.named === false;
  // A message sent while an agent is busy waits in the agent's queue: it's left out of the
  // thread (so the running task's steps and reply stay together) and listed above the
  // composer, then shown where the agent starts on it — as in a workspace thread.
  const { threadMessages, queuedMessages, queueAgent } = useMemo(() => {
    const arranged = arrangeQueuedMessages(messages);
    if (arranged === messages) return { threadMessages: messages, queuedMessages: [] as ReturnType<typeof waitingRequests>, queueAgent: null as string | null };
    // A request its sender took back stays out of the thread and leaves the queue.
    const queued = waitingRequests(messages);
    const report = [...messages].reverse().find((m) => m.messageType === 'status' && typeof (m.metadata as Record<string, unknown> | undefined)?.queued_message === 'string');
    return { threadMessages: arranged, queuedMessages: queued, queueAgent: report?.senderType === 'agent' ? report.senderName : null };
  }, [messages]);
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  const [queueError, setQueueError] = useState<string | null>(null);
  const cancelOwnQueued = (queueId: string) => {
    if (!cancelQueued) return;
    setQueueError(null);
    setCancelling((prev) => new Set(prev).add(queueId));
    // It stays "cancelling" until the thread shows it gone; a refusal (the agent just started on it) says so.
    cancelQueued(queueId).catch((error: unknown) => {
      setCancelling((prev) => { const next = new Set(prev); next.delete(queueId); return next; });
      setQueueError(error instanceof GuestThreadError && error.status === 409 ? t('jamShelf.queueCancelStarted') : t('jamShelf.queueCancelFailed'));
    });
  };
  // "@Maya" in a message is a mention of someone in the jam; the reader's own name stands out.
  // Keyed on the sorted names, so rows don't re-render on every message. Empty names and
  // names that are also an agent's stay out (the agent mention wins).
  const peopleKey = [...new Set(people.map((p) => p.name.trim()).filter((n) => n && !agentNames.includes(n)))].sort().join('\n');
  const humanNames = useMemo(() => Object.fromEntries(peopleKey ? peopleKey.split('\n').map((n) => [n, n]) : []), [peopleKey]);
  const selfName = people.find((p) => p.isSelf)?.name;
  // Who the message box offers after "@": everyone in the jam but the viewer.
  const pingable = useMemo(() => people.filter((p) => !p.isSelf).map((p) => ({ name: p.name, avatarSeed: p.avatarSeed })), [people]);
  // What the session covered: each topic is a page on the left, listed in the row over it.
  const writtenTopics = useMemo(() => jamTopics(messages), [messages]);
  // In the reader's language when the notes are in another one (a machine translation, marked as one).
  const { topics, line: noteLanguageLine } = useNoteLanguage(resourceSource, writtenTopics);
  const [topicOpen, setTopicOpen] = useState<string | null>(null);
  // The note at the top of the page of notes, as the reader scrolls it.
  const [noteAt, setNoteAt] = useState<string | null>(null);
  const notePicked = useRef(0);
  const [tab, setTab] = useState<PanelTab>('chat');
  const [toolsEl, setToolsEl] = useState<HTMLElement | null>(null);
  // The open file's comments are listed in the Comments tab; the viewer fills this element.
  const [commentsEl, setCommentsEl] = useState<HTMLElement | null>(null);
  const [commentCount, setCommentCount] = useState(0);
  // Someone reading a public jam sees the work alone until they ask, comment or open the panel.
  const [panelOpen, setPanelOpen] = useState(() => viewer === 'owner' || !info.published || !!guest);
  const showComments = useCallback(() => { setPanelOpen(true); setTab('comments'); }, []);
  const chatRef = useRef<HTMLDivElement>(null);
  // What the guest typed survives the sign-in round trip (a signed-in jam asks at the first post).
  const draftKey = `oa-jam-draft:${info.thread.name}`;
  const [draft, setDraft] = useState(() => {
    if (typeof window === 'undefined') return '';
    try { const saved = sessionStorage.getItem(draftKey) || ''; sessionStorage.removeItem(draftKey); return saved; } catch { return ''; }
  });
  const signInKeepingDraft = onSignIn && ((mode?: 'signup' | 'signin') => {
    try { if (draft.trim()) sessionStorage.setItem(draftKey, draft); } catch { /* the draft is lost, nothing else */ }
    onSignIn(mode);
  });
  // The owner can stop guests asking the agent: their messages are comments then.
  const asksOff = info.approvalMode === 'off';
  const guestAsksOff = asksOff && !isOwner;
  // Ask is on by default: always for the owner (it's their agent), with one agent for guests.
  const askByDefault = (list: GuestThreadAgent[]) => !guestAsksOff && (isOwner ? list.length > 0 : defaultAskAgent(list));
  const [askAgent, setAskAgentState] = useState<string | null>(() => (askByDefault(info.agents) ? info.agents[0].name : null));
  const askTouched = useRef(false);
  const setAskAgent = (name: string | null) => { askTouched.current = true; setAskAgentState(name); };
  useEffect(() => { if (guestAsksOff) setAskAgentState(null); }, [guestAsksOff]);
  // The agent list can arrive (or come back) after the first render: turn the default on then.
  useEffect(() => {
    if (!askTouched.current && !askAgent && askByDefault(info.agents)) setAskAgentState(info.agents[0].name);
  }, [info.agents]); // eslint-disable-line react-hooks/exhaustive-deps

  // The chip can't point at an agent that isn't in the thread. Derived, not cleared: a
  // refresh that briefly lists no agents must not silently turn Ask off for the next message.
  const askTarget = askAgent && info.agents.some((a) => a.name === askAgent) ? askAgent : null;

  // Owner: guests' requests waiting for approval show in the tab title, "(2) Title · Jam",
  // so a jam left open in a background tab still says someone is waiting.
  const waitingCount = onDecide ? requests?.length ?? 0 : 0;
  useEffect(() => {
    document.title = `${waitingCount ? `(${waitingCount}) ` : ''}${title} · ${info.workspace.name}`;
  }, [title, info.workspace.name, waitingCount]);

  const statusAgent = info.agents.find((a) => a.name === askTarget) ?? info.agents[0] ?? null;
  const needsApproval = info.approvalMode === 'owner';
  const guestsCanPost = info.guestsCanPost ?? info.canPost;
  // On a phone the waiting-requests strip carries the agent's state too, so
  // two strips don't stack: an offline agent shows as its lead, all-well hides.
  const waiting = onDecide && requests && requests.length > 0 ? requests : null;
  const offline = !!statusAgent && !statusAgent.online;
  // A cloud copy's answers run on the asker's credits: say so by the composer, with what they have left.
  // Read again after each of the copy's replies (one was just paid for).
  const askingCopy = !!statusAgent && isCloudCopy(statusAgent) && info.canPost && !removed && !preview && !guestAsksOff;
  const copyReplies = useMemo(
    () => (askingCopy ? messages.filter((m) => m.senderType === 'agent' && m.senderName === statusAgent?.name && !!jamRunOf(m)).length : 0),
    [askingCopy, messages, statusAgent?.name],
  );
  // Read for every signed-in person (the account row shows the balance in any jam), and whenever a cloud copy would be asked.
  const credits = useJamCredits(loadCredits, askingCopy || !!account, copyReplies);
  const statusFolds = !!waiting && (!!statusAgent && (offline || statusAgent.acceptsGuests !== false));
  const identity = isOwner
    // A jam nobody put a name on: its owner is "You" to themself, not "Owner · Owner (you)".
    ? (unnamedOwner ? { name: t('guestThread.you'), seed: humanSeed(info.owner.name), role: t('guestThread.ownerBadge') }
      : { name: info.owner.name, seed: humanSeed(info.owner.name), role: t('shareJam.ownerYou') })
    : guest ? { name: guest.name, seed: guestAvatarSeed(guest.id), role: t('guestThread.guestBadge') }
    // Signed in but not in the jam yet (they haven't posted or saved it): still their account row, with its menu and credits.
    : account ? { name: account.name, seed: `account:${account.email}`, role: t('guestThread.guestBadge') } : null;
  // Real profile pictures, by avatar seed: the owner's and each guest's from the server, and the
  // viewer's own from their sign-in (which the server may not have yet).
  const avatars = useMemo(() => {
    const map = new Map<string, string>();
    if (info.avatars?.owner) map.set(humanSeed(info.owner.name), info.avatars.owner);
    for (const [id, url] of Object.entries(info.avatars?.guests ?? {})) map.set(guestAvatarSeed(id), url);
    if (account?.photoURL && identity) map.set(identity.seed, account.photoURL);
    return map;
  }, [info.avatars, info.owner.name, account?.photoURL, identity?.seed]);
  // The same credits in the account row at the foot of the sidebar: one total there, the split in its menu.
  const accountCredits = useMemo(() => {
    if (credits.kind !== 'ready' || !credits.credits.available) return null;
    // An account that isn't charged has no balance to show: say so, so the row never falls back to the email silently.
    if (credits.credits.free) return { amount: '', level: 'free' as const };
    const trial = credits.credits.trialMicros ?? 0, paid = credits.credits.balanceMicros ?? 0, left = trial + paid;
    return {
      amount: formatBalance(left, formatNumber), trial: formatBalance(trial, formatNumber), paid: formatBalance(paid, formatNumber),
      topUpUrl: credits.credits.topUpUrl,
      // Nothing left and an unverified email: the trial credits are one click away, not "out".
      level: left === 0 ? (credits.credits.needsVerification ? 'verify' as const : 'empty' as const) : left < LOW_CREDITS_MICROS ? 'low' as const : 'ok' as const,
    };
  }, [credits, formatNumber]);

  // The thread's artifacts and routines, re-read when an agent posts (it may have made a file).
  const agentPosts = useMemo(() => messages.filter((m) => m.senderType === 'agent').length, [messages]);
  const resources = useShareResources(resourceSource, agentPosts);
  const [selection, setSelection] = useState<ShareSelection | null>(null);
  const openSelection = useFreshSelection(selection, resources);
  const wide = useWideLayout();
  // Desktop notifications when an agent answers or someone posts while the page is in the background.
  const isOwnMessage = useCallback((m: WorkspaceMessage) => (isOwner ? isOwnerMessage(m) : !!guestOf(m)?.id && guestOf(m)?.id === guest?.id), [isOwner, guest?.id]);
  const notifications = useJamNotifications({ messages, isOwn: isOwnMessage, title: info.thread.title || info.workspace.name, disabled: preview });
  const notifyMenu = !preview && wide && notifications.supported;
  // What opens by itself: the artifact the owner put up, or else the jam's main one (its "lead"),
  // so a jam shows what was made in it and not only the conversation.
  const ownerPin = info.pinnedArtifact ?? null;
  const lead = useMemo(() => (info.leadOff ? null : mainArtifact(resources.files)), [info.leadOff, resources.files]);
  const leadKey = lead ? `file:${lead.id}` : '';
  const pin = ownerPin ?? (lead ? { kind: 'file' as const, id: lead.id } : null);
  const pinKey = pin ? `${pin.kind}:${pin.id}` : '';
  const pinnedSelection = selectionForPin(pin, resources);
  // Someone opens or closes an artifact. The owner's choice is what guests see open.
  const openArtifact = (next: ShareSelection) => {
    setTopicOpen(null);
    setSelection(next);
    if (isOwner) onPinChange?.({ kind: next.kind, id: next.id });
    else setPinClosed(pinStorageKey, false);
  };
  const closeArtifact = () => {
    setSelection(null);
    if (isOwner) onPinChange?.(null);
    else setPinClosed(pinStorageKey, true);
  };
  // ── Room on a desktop: the conversation's width beside the topic or artifact ──
  const panelRef = useRef<HTMLElement>(null);
  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    try { const saved = Number(localStorage.getItem(PANEL_WIDTH_KEY)); if (saved >= 340) setPanelWidth(saved); } catch { /* ignore */ }
  }, []);
  const widthRef = useRef<number | null>(null);
  widthRef.current = panelWidth;
  const resizePanel = useCallback((pointerX: number) => {
    const panel = panelRef.current;
    const row = panel?.parentElement;
    if (!panel || !row) return;
    const box = row.getBoundingClientRect();
    // Neither side narrower than it can be used at.
    setPanelWidth(Math.round(Math.min(Math.max(box.right - pointerX, 340), Math.max(340, box.width - 420))));
  }, []);
  const storePanelWidth = useCallback(() => {
    try { if (widthRef.current) localStorage.setItem(PANEL_WIDTH_KEY, String(widthRef.current)); } catch { /* ignore */ }
  }, []);

  const openRef = useRef(openArtifact);
  openRef.current = openArtifact;
  // A file named in a message (`report.md`) opens the jam's copy of it, once there is one.
  // Exact paths win over bare names; the file is looked up when clicked, so a
  // replaced file (same name, new id) opens its newest copy.
  const filesRef = useRef(resources.files);
  filesRef.current = resources.files;
  const fileRefs = useMemo(() => {
    if (!resourceSource || !resources.files.length) return undefined;
    const refs: Record<string, () => void> = {};
    const openNamed = (name: string) => () => {
      const files = filesRef.current;
      const file = files.find((f) => f.path === name) ?? files.find((f) => f.name === name);
      if (file) openRef.current(fileSelection(file));
    };
    for (const file of resources.files) if (file.path) refs[file.path] = openNamed(file.path);
    for (const file of resources.files) if (file.name && !refs[file.name]) refs[file.name] = openNamed(file.name);
    return refs;
  }, [resourceSource, resources.files]);
  // A summary's `![chart](chart.png)` shows the jam's file of that name (read with this viewer's access).
  const imageKey = resources.files.filter((f) => isImageName(f.name)).map((f) => f.name).sort().join('\n');
  const inlineImages = useMemo<InlineImages | null>(() => {
    if (!resourceSource || !imageKey) return null;
    const cache = new Map<string, Promise<Blob>>();
    return {
      names: new Set(imageKey.split('\n')),
      load: (name) => {
        const file = filesRef.current.find((f) => f.name === name);
        if (!file) return Promise.reject(new Error('gone'));
        let pending = cache.get(file.id);
        if (!pending) {
          pending = resourceSource.fetchFile(file.id).then((res) => res.blob());
          cache.set(file.id, pending);
          pending.catch(() => cache.delete(file.id));
        }
        return pending;
      },
    };
  }, [resourceSource, imageKey]);
  // Comments on artifacts: the owner and signed-in guests write; everyone reads. Sending one to the
  // agent posts a normal request here, under the usual rules (who pays, the owner's approval).
  const sendRef = useRef(send);
  sendRef.current = send;
  const commentAgent = info.agents[0] ?? null;
  const canAskAgent = !!commentAgent && (isOwner || info.approvalMode !== 'off');
  const commentsSetup = useMemo<ArtifactCommentsSetup | null>(() => (commentsClient ? {
    client: commentsClient,
    canComment: !preview && !removed && (isOwner || (info.canPost && (!!guest || !!account))),
    onSignUp: !isOwner && !preview && onSignIn ? () => onSignIn('signup') : undefined,
    agent: canAskAgent && commentAgent ? { name: commentAgent.name, label: agentDisplayName(commentAgent) } : null,
    sendToAgent: (text: string) => sendRef.current(newPendingSend(text)) === 'sent',
  } : null), [commentsClient?.key, preview, removed, isOwner, info.canPost, !!guest, !!account, canAskAgent, commentAgent?.name]); // eslint-disable-line react-hooks/exhaustive-deps
  const attachmentSource = useMemo(() => (resourceSource ? shareAttachmentSource(resourceSource, (next) => openRef.current(next)) : undefined), [resourceSource]);
  // The owner's open artifact opens here too (desktop only; on a phone a banner offers it).
  // The owner gets it back on load; a guest also when it changes, unless they closed it.
  // Without an owner's choice the jam's lead opens: when the page loads (unless this person closed
  // it), and again when the agent makes a newer one, so a change they asked for comes up by itself.
  const noteFirst = useRef(false);
  noteFirst.current = topics.length > 0;
  const appliedPin = useRef<string | null>(null);
  const seenLead = useRef<string | null>(null);
  useEffect(() => {
    if (!resourceSource || !wide || appliedPin.current === pinKey) return;
    if (!pinKey) { appliedPin.current = pinKey; return; }
    if (!pinnedSelection) return; // wait for the shelf to know it
    const first = appliedPin.current === null;
    appliedPin.current = pinKey;
    if (!ownerPin) {
      // A jam with notes opens on them: its artifacts are placed in the notes, and open large from there.
      if (noteFirst.current) return;
      const firstSight = seenLead.current === null;
      seenLead.current = leadKey;
      // An owner's page stays as they left it (what they open is what guests are shown),
      // except in a fork: its owner came for the artifact they were just looking at.
      // And on a page made the fast way: its owner came to look at what the agent just made.
      if (isOwner && !info.forkedFrom && !info.page) return;
      if (!firstSight) { setTopicOpen(null); setSelection(pinnedSelection); }   // the agent made a newer one
      else if (isOwner || !pinClosed(pinStorageKey)) setSelection((prev) => prev ?? pinnedSelection);
      return;
    }
    seenLead.current = leadKey;
    if (isOwner) { if (first) setSelection((prev) => prev ?? pinnedSelection); return; }
    if (pinClosed(pinStorageKey)) return;
    setTopicOpen(null);
    setSelection(pinnedSelection);
  }, [pinKey, pinnedSelection?.id, wide, resourceSource]); // eslint-disable-line react-hooks/exhaustive-deps
  // On a phone the artifact would cover the conversation, so a strip offers it.
  // (What the jam made is in the Artifacts row there; the strip is for what the owner chose to show.)
  const showPinBanner = !isOwner && !!ownerPin && !wide && !!pinnedSelection && selectionKey(openSelection) !== pinKey;
  const guestsSeeOpen = isOwner && !!openSelection && selectionKey(openSelection) === pinKey;

  const handleSubmit = () => {
    const content = composeOutgoing(draft, !!askTarget, askTarget);
    if (!content) return;
    const result = send(newPendingSend(content));
    if (result === 'sent') setDraft('');
    // Turning Ask off is for one message: the next one asks the agent again by default.
    if (askByDefault(info.agents)) { askTouched.current = false; setAskAgentState(info.agents[0].name); }
  };

  const handleJoin = async (name: string) => {
    if (!join) return;
    const delivered = await join(name);
    if (delivered) setDraft('');
  };

  // "Invite people": the owner opens the link settings; a guest on a link jam copies its link
  // (an invite-only jam is the owner's to share). Nothing in the read-only preview.
  const inviteCopy = useCopyToClipboard();
  const invite: InviteAction | null = preview ? null
    : isOwner ? (onInvite ? { label: t('jamAgents.invitePeople'), onClick: onInvite } : null)
    : info.access === 'invited' ? null
    : { label: inviteCopy.isCopied ? t('jamAgents.inviteLinkCopied') : t('jamAgents.invitePeople'), hint: t('jamAgents.inviteCopiesLink'),
        onClick: () => { inviteCopy.copyToClipboard(info.publicUrl || info.url || `${window.location.origin}${window.location.pathname}`); jamSignal('guest_link_copied'); } };
  const addAgentLabel = isOwner ? t('jamAgents.addAnAgent') : t('jamAgents.bringYourAgent');
  const [addOpen, setAddOpen] = useState(false);
  const addAction: InviteAction | null = addFromAgent && !preview ? { label: t('jamAdd.button'), onClick: () => setAddOpen(true) } : null;

  // ── The page: what the agent knows and made on the left, the conversation on the right ──
  const artifacts = useMemo<WorkArtifact[]>(() => [
    ...resources.files.map((f) => ({ id: f.id, name: f.name, kind: 'file' as const, title: f.path || f.name })),
    ...resources.browsers.map((b) => ({ id: b.id, name: b.title || b.url, kind: 'browser' as const, title: b.url })),
    ...resources.routines.map((r) => ({ id: r.id, name: r.name, kind: 'routine' as const })),
  ], [resources]);
  const workTopics = useMemo<WorkTopic[]>(() => topics.map((x) => ({ id: x.id, title: x.title })), [topics]);
  const hasWork = !!resourceSource && (topics.length > 0 || artifacts.length > 0);
  // A file that is only a message's attachment still opens on the left.
  const twoSides = wide && (hasWork || (!!resourceSource && !!openSelection));
  // The topic on the left: the one picked, else (with no artifact open) the first one.
  // On a phone the notes are a tab of their own, the first one, and the one a visitor lands on.
  const notesTab = !wide && !!resourceSource && topics.length > 0;
  const landed = useRef(false);
  useEffect(() => {
    if (notesTab && !landed.current) { landed.current = true; setTab((now) => (now === 'chat' ? 'notes' : now)); }
    if (!notesTab) setTab((now) => (now === 'notes' ? 'chat' : now));
  }, [notesTab]);
  const pickedTopic = topicOpen ? topics.find((x) => x.id === topicOpen) ?? null : null;
  const shownTopic = pickedTopic ?? (twoSides && !openSelection ? topics[0] ?? null : null);
  // Picking a note in the row brings its section up on the page of notes.
  // (On a phone the page of notes is a tab that is still coming up: the second try finds it.)
  const openTopic = (id: string) => {
    if (notesTab) setTab('notes');
    setTopicOpen(id);
    setNoteAt(id);
    notePicked.current = Date.now();
    const bring = (smooth: boolean) => document.getElementById(`jam-note-${id}`)?.scrollIntoView?.({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    setTimeout(() => { if (document.getElementById(`jam-note-${id}`)) bring(true); else setTimeout(() => bring(false), 320); }, 30);
  };
  // The note the reader has scrolled to is the one marked in the row (not while a picked note is being brought up).
  const readingNote = (id: string) => { if (Date.now() - notePicked.current > 900) setNoteAt(id); };
  const openChip = (artifact: WorkArtifact) => {
    if (artifact.kind === 'routine') return;
    const next: ShareSelection | null = artifact.kind === 'file'
      ? (() => { const file = resources.files.find((f) => f.id === artifact.id); return file ? fileSelection(file) : null; })()
      : (() => { const tab = resources.browsers.find((x) => x.id === artifact.id); return tab ? { kind: 'browser' as const, id: tab.id, title: tab.title, url: tab.url } : null; })();
    if (next) openArtifact(next);
  };
  // Each artifact's tile shows it small: the picture, a video's first frame, the page, the browser's screen.
  const artifactThumb = resourceSource ? (artifact: WorkArtifact) => {
    if (artifact.kind === 'routine') return <ShareRoutineThumb />;
    if (artifact.kind === 'browser') return <ShareBrowserThumb source={resourceSource} id={artifact.id} title={artifact.name} />;
    const file = resources.files.find((f) => f.id === artifact.id);
    return file ? <ShareFileThumb source={resourceSource} file={file} /> : null;
  } : undefined;
  const canWrite = info.canPost && !removed && !preview && !composerReplacement;
  const askAbout = (topicTitle: string) => {
    setTab('chat');
    setDraft((now) => now.trim() ? now : t('jamPage.askAboutDraft', { topic: topicTitle }));
    setTimeout(() => {
      const box = chatRef.current?.querySelector<HTMLTextAreaElement>('textarea');
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
    }, 0);
  };
  const workLabels = {
    topics: t('jamWork.topics'), topicsHint: t('jamWork.topicsHint', { count: topics.length }),
    artifacts: t('jamWork.artifacts'), artifactsHint: t('jamWork.artifactsHint', { count: artifacts.length }),
    // (Nothing to say when the only thing open is a message's attachment.)
    noArtifacts: hasWork ? t(topics.length ? 'jamWork.noArtifacts' : 'jamWork.noArtifactsNoTopics') : '',
  };
  const thumbTall = !!artifactThumb && artifacts.length > 0;
  const rows = (hasWork || twoSides) && !(notesTab && artifacts.length === 0) && (
    <div data-share-resources="">
      {/* The notes are listed on their own page (its index), beside the conversation or, on a phone, in the Notes tab. */}
      <JamWorkRows topics={[]} artifacts={artifacts} labels={workLabels} onTopic={openTopic} onArtifact={openChip} thumb={artifactThumb}
        activeTopic={shownTopic ? (noteAt && topics.some((x) => x.id === noteAt) ? noteAt : shownTopic.id) : null} activeArtifact={shownTopic ? null : openSelection?.id ?? null}
        // The open file's actions (comments, download, …) are put here by its viewer.
        lead={twoSides && topics.length > 0 ? (
          // The notes lead the row as one more thing to open, drawn as a small written page.
          <button type="button" aria-pressed={!!shownTopic} title={t('jamWork.topicsTitle')} onClick={() => { if (!shownTopic) openTopic(noteAt && topics.some((x) => x.id === noteAt) ? noteAt : topics[0].id); }} data-jam-notes-tab=""
            className={cn('inline-flex shrink-0 border bg-card text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-600/60',
              thumbTall ? 'w-[124px] flex-col items-stretch gap-1 rounded-[5px] p-1 text-[11px]' : 'items-center gap-1.5 rounded-[4px] py-1 pr-2.5 pl-[7px] text-xs',
              shownTopic ? 'border-violet-700 text-foreground shadow-[inset_0_-2px_0_var(--color-violet-700)] dark:border-violet-400 dark:shadow-[inset_0_-2px_0_var(--color-violet-400)]' : 'text-muted-foreground hover:border-violet-700 hover:text-foreground dark:hover:border-violet-400')}>
            {thumbTall ? (
              <span className="grid h-[50px] w-full place-items-center overflow-hidden rounded-[3px] border bg-violet-600/[0.09] dark:bg-violet-400/10" aria-hidden="true">
                <span className="flex h-[38px] w-[30px] flex-col gap-[3px] rounded-[2px] border border-violet-700/30 bg-[var(--jam-paper,var(--card))] px-[5px] pt-[6px] shadow-[0_1px_0_rgba(0,0,0,0.12)] dark:border-violet-300/30">
                  <span className="h-[3px] w-[70%] rounded-full bg-violet-700/80 dark:bg-violet-300/80" />
                  <span className="h-[2px] w-full rounded-full bg-foreground/25" />
                  <span className="h-[2px] w-full rounded-full bg-foreground/25" />
                  <span className="h-[2px] w-[60%] rounded-full bg-foreground/25" />
                </span>
              </span>
            ) : <NotebookText className="size-[13px] shrink-0 text-violet-700 dark:text-violet-300" aria-hidden="true" />}
            <span className={cn('flex items-baseline gap-1.5', thumbTall && 'px-0.5 leading-[1.35]')}>
              <span className="font-medium text-foreground">{t('jamWork.topics')}</span>
              <span className="font-mono text-[11px] text-muted-foreground">{topics.length}</span>
            </span>
          </button>
        ) : undefined}
        trailing={twoSides && !shownTopic && openSelection ? <>
          {/* A file that is only a message's attachment has no chip: its name goes here. */}
          {!artifacts.some((a) => a.id === openSelection.id) && <span className="mr-1 max-w-56 truncate font-mono text-xs text-foreground" data-jam-open-name="">{openSelection.kind === 'file' ? openSelection.name : openSelection.title}</span>}
          <span ref={setToolsEl} className="contents" data-jam-file-tools="" />
        </> : undefined} />
    </div>
  );
  // The notes as one page: every note a section, the jam's artifacts placed where the note names them.
  const fileNames = resources.files.map((f) => f.name);
  const noteBody = (topic: JamTopicSummary) => splitNote(topic.summary, fileNames).map((part, at) => {
    if (part.kind === 'text') return <MarkdownContent key={at} content={part.text} agentNames={agentNames} agentLabels={agentLabels} textOnlyImages fileRefs={fileRefs} />;
    const file = resources.files.find((f) => f.name === part.name);
    if (!file || !resourceSource) return null;
    const selection = fileSelection(file) as Extract<ShareSelection, { kind: 'file' }>;
    return (
      <JamNoteEmbed key={at} name={file.name} caption={part.caption} openLabel={t('jamNote.open')} onOpen={() => openArtifact(selection)}>
        <ShareFileBody source={resourceSource} selection={selection} onDownload={() => { void downloadShareFile(resourceSource, file.id, file.name); }} />
      </JamNoteEmbed>
    );
  });
  const notePage = () => {
    const asked = statusAgent && canWrite && !guestAsksOff ? agentDisplayName(statusAgent) : null;
    return (<>
      {noteLanguageLine}
      <JamNotePage sections={topics.map((topic) => ({
        id: topic.id, title: topic.title,
        byline: topic.addedBy ? <span data-jam-topic-added-by="">{t('jamAdd.addedBy', { name: topic.addedBy })}</span> : undefined,
        body: noteBody(topic),
        actions: asked ? (
          <Button variant="outline" size="sm" className="rounded-full border-violet-600/40 text-violet-800 hover:bg-violet-50 hover:text-violet-900 dark:text-violet-200 dark:hover:bg-violet-400/10" onClick={() => askAbout(topic.title)} data-jam-topic-ask="">
            <MessageSquare data-icon="inline-start" />{t('jamPage.askAbout', { agent: asked })}
          </Button>
        ) : undefined,
      }))} onReading={readingNote} active={noteAt && topics.some((x) => x.id === noteAt) ? noteAt : shownTopic?.id ?? topics[0]?.id ?? null} onPick={openTopic} indexLabel={t('jamNote.contents')} />
    </>);
  };
  const artifactView = (selection: ShareSelection, docked = false) => (
    <ShareArtifactViewer source={resourceSource!} selection={selection} onClose={closeArtifact} comments={commentsSetup} {...(docked ? { toolbar: toolsEl, commentsDock: { host: commentsEl, show: showComments, onCount: setCommentCount } } : {})}
      {...(isOwner && onPinChange ? { guestsSee: guestsSeeOpen, onGuestsSeeChange: (see: boolean) => onPinChange(see ? { kind: selection.kind, id: selection.id } : 'none') } : {})} />
  );
  // Comments are on files: the tab is there when the jam has any, beside the work (not on a phone, where the file is a sheet).
  const commentsTab = twoSides && !!commentsSetup && (resources.files.length > 0 || topics.length > 0);
  useEffect(() => { if (!commentsTab) setTab((now) => (now === 'comments' ? 'chat' : now)); }, [commentsTab]);
  // What the Comments tab is about: the page of notes while it is open, else the open file.
  const commentsFile = shownTopic ? null : openSelection?.kind === 'file' ? openSelection.name : null;
  const commentsNotes = !!shownTopic && !!commentsSetup;
  // The header says when the open file last changed; with none open, the most recently changed one.
  const shownFile = (!pickedTopic && openSelection?.kind === 'file' ? resources.files.find((f) => f.id === openSelection.id) : null)
    ?? resources.files.reduce<ShareFile | null>((best, f) => ((f.updatedAt ?? f.createdAt ?? '') > (best?.updatedAt ?? best?.createdAt ?? '') ? f : best), null);
  const tabs: { value: PanelTab; label: string; count?: number }[] = [
    ...(notesTab ? [{ value: 'notes' as const, label: t('jamWork.topics'), count: topics.length }] : []),
    { value: 'chat', label: t('jamPage.tabConversation') },
    ...(commentsTab ? [{ value: 'comments' as const, label: t('jamComments.title'), count: commentCount }] : []),
    { value: 'agents', label: t('jamPage.tabAgents', { count: info.agents.length }) },
    { value: 'people', label: t('jamPage.tabPeople'), count: people.length },
    ...(isOwner && ownerPanel ? [{ value: 'owner' as const, label: t('jamPage.tabSharing') }] : []),
  ];
  const sidebarProps = {
    ownerName: info.owner.name, unnamedOwner, viewerIsOwner: isOwner, agents: info.agents, people, identity, account, accountCredits, onResendVerification, onSignOut,
    expiresAt: isOwner ? undefined : info.expiresAt, agentActions, invite, addFromAgent: addAction, addAgentLabel,
    notice: isOwner ? t('shareJam.ownerNotice') : removed ? t('guestThread.removedNotice') : info.published && !guest ? t('jamFork.publicNotice') : info.canPost ? t('guestThread.guestNotice') : t('guestThread.readOnlyNotice'),
  };

  return (
    <InlineImagesContext.Provider value={inlineImages}>
    <JamAvatarsContext.Provider value={avatars}>
    {/* The provider is only here for the lists' menu rows (they are the workspace sidebar's). */}
    <SidebarProvider className={cn(frameClassName, 'min-h-0 flex-col bg-background')} style={{ '--sidebar-width': '0px' } as React.CSSProperties} data-jam-type="">
      <header className="flex h-[54px] min-w-0 shrink-0 items-center gap-2.5 border-b px-3 pt-[env(safe-area-inset-top)] sm:gap-3.5 sm:px-4" data-jam-header="">
        <JamLogo size={28} />
        <span className="h-[18px] w-px shrink-0 bg-border" aria-hidden="true" />
        <div className="flex w-0 flex-1 items-center gap-3">
          <h1 className="font-heading min-w-0 truncate text-[14.5px] font-semibold text-foreground" title={title}>{title}</h1>
          {isOwner && onEditDetails && (
            <Button variant="ghost" size="icon-xs" className="-ml-2 shrink-0 text-muted-foreground hover:text-foreground" onClick={onEditDetails}
              aria-label={t('jamDetails.title')} title={t('jamDetails.title')} data-jam-edit-details="header"><Pencil /></Button>
          )}
          <JamVersionLine updatedAt={shownFile?.updatedAt ?? shownFile?.createdAt ?? null} version={shownFile?.version ?? null} />
          {info.published && <JamTag className="hidden border-violet-700/45 text-violet-700 sm:inline-flex dark:border-violet-400/45 dark:text-violet-300" data-jam-public-badge="">{t('jamFork.public')}</JamTag>}
          {info.published && info.live && <LiveBadge live={info.live} />}
          {info.access === 'invited' && <JamTag className="hidden sm:inline-flex" data-invite-only-badge="">{t('guestThread.inviteOnlyBadge')}</JamTag>}
          {isOwner
            ? <JamTag className="hidden md:inline-flex" title={t('shareJam.ownerNotice')} data-jam-owner-badge="">{t('jamPage.ownerBadge')}</JamTag>
            : (info.ownerProfileUrl
              ? <a href={info.ownerProfileUrl} target="_blank" rel="noreferrer" className="hidden shrink-0 truncate text-[13px] text-violet-700 underline-offset-4 hover:underline md:inline dark:text-violet-300" data-jam-owner-profile="">{t('jamFork.byOwner', { owner: info.owner.name })}</a>
              // A jam nobody put a name on leads with its agent and title: no "by Owner".
              : info.owner.named !== false && <span className="hidden shrink-0 truncate text-[13px] text-muted-foreground md:inline" data-jam-owner-byline="">{t('jamFork.byOwner', { owner: info.owner.name })}</span>)}
          {/* Who is here, and a way to bring someone in. (Not in the read-only preview.) */}
          {!preview && <JamHeaderCrowd agents={info.agents} people={people} onOpen={() => { setPanelOpen(true); setTab('people'); }}
            invite={invite ? { label: t('jamAgents.invitePeople'), hint: invite.hint, onClick: invite.onClick } : null}
            addAgent={agentActions?.canAdd ? { label: addAgentLabel, onClick: agentActions.onAdd } : null}
            update={isOwner && onUpdateWithAgent ? { label: t('jamAgentUpdate.open'), hint: t('jamAgentUpdate.openHint'), onClick: onUpdateWithAgent } : null} />}
        </div>
        <JamPageActions comments={commentCount} onComment={commentsTab ? showComments : undefined}
          onShare={preview ? undefined : onShare} url={info.publicUrl || info.url || (typeof window === 'undefined' ? '' : `${window.location.origin}${window.location.pathname}`)}
          onContinue={isOwner && !preview ? onUpdateWithAgent : undefined} primary={headerPrimary} more={notifyMenu ? <>{headerActions}<JamNotifyToggle state={notifications} /></> : headerActions}
          panelOpen={panelOpen} onTogglePanel={twoSides ? () => setPanelOpen((now) => !now) : undefined} />
        {/* Who is signed in, on every tab: their picture and what they have left for cloud copies. The same menu as the People tab's row. */}
        {account && identity && (
          <JamAccountMenu account={account} credits={accountCredits} ownerNote={isOwner} onSignOut={onSignOut}>
            <button type="button" className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-1.5 text-[13px] hover:bg-muted"
              aria-label={t('jamAccount.signedInAs', { name: account.name })} title={t('jamAccount.signedInAs', { name: account.name })} data-jam-header-account="">
              <PersonAvatar seed={identity.seed} name={account.name} className="size-5" />
              {accountCredits && accountCredits.level !== 'free' && accountCredits.level !== 'verify'
                && <span className={cn('hidden tabular-nums text-muted-foreground sm:inline', accountCredits.level === 'low' && 'text-amber-600', accountCredits.level === 'empty' && 'text-destructive')} data-jam-header-credits="">{accountCredits.amount}</span>}
            </button>
          </JamAccountMenu>
        )}
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Desktop: the open topic or artifact, under the two rows that list them. */}
        {twoSides && (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t('jamPage.workLabel')} data-jam-work="">
            {rows}
            {shownTopic ? <JamDesk>{commentsSetup ? <NoteComments setup={commentsSetup} dock={{ host: commentsEl, show: showComments, onCount: setCommentCount }}>{notePage()}</NoteComments> : notePage()}</JamDesk>
              : openSelection ? (
                <div className="flex min-h-0 flex-1 flex-col bg-[var(--jam-desk,var(--muted))] px-3 pt-3 sm:px-[22px] sm:pt-[22px]">
                  {/* The file as a sheet that runs off the bottom of the desk. */}
                  <div className={cn('mx-auto min-h-0 w-full max-w-[960px] flex-1 overflow-hidden rounded-b-none border-b-0', JAM_SHEET)} aria-label={t('artifactPanel.title')} data-share-artifact-panel="">
                    {artifactView(openSelection, true)}
                  </div>
                </div>
              ) : <JamDesk className="grid place-items-center"><p className="text-sm text-muted-foreground" data-jam-work-empty="">{t('jamPage.pickAbove')}</p></JamDesk>}
            <JamPageFoot agent={statusAgent ? agentDisplayName(statusAgent) : null} showAsk={!panelOpen} visitor={!isOwner}
              onAsk={() => { setPanelOpen(true); setTab('chat'); window.setTimeout(() => chatRef.current?.querySelector<HTMLElement>('textarea, [contenteditable=true], input')?.focus(), 60); }} />
          </section>
        )}

        <aside ref={panelRef} aria-label={title} data-jam-panel=""
          className={cn('relative flex min-h-0 min-w-0 flex-col bg-background', twoSides ? 'shrink-0 border-l' : 'flex-1', twoSides && panelWidth === null && 'w-[min(42%,max(540px,32vw))]', twoSides && !panelOpen && 'hidden')}
          style={twoSides && panelWidth !== null ? { width: panelWidth } : undefined}>
          {/* Drag the edge to give the conversation more or less room; double-click goes back to the usual width. */}
          {twoSides && (
            <div role="separator" aria-orientation="vertical" aria-label={t('jamShelf.resizePanel')} tabIndex={0} title={t('jamShelf.resizePanel')}
              className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none outline-none hover:bg-violet-600/20 focus-visible:bg-violet-600/30 data-[dragging=true]:bg-violet-600/30"
              data-dragging={dragging} data-jam-panel-resize=""
              onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); }}
              onPointerMove={(e) => { if (dragging) resizePanel(e.clientX); }}
              onPointerUp={(e) => { if (!dragging) return; e.currentTarget.releasePointerCapture(e.pointerId); setDragging(false); storePanelWidth(); }}
              onDoubleClick={() => { setPanelWidth(null); try { localStorage.removeItem(PANEL_WIDTH_KEY); } catch { /* ignore */ } }}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                const now = panelRef.current?.getBoundingClientRect();
                if (now) { resizePanel(now.left + (e.key === 'ArrowLeft' ? -24 : 24)); storePanelWidth(); }
              }} />
          )}
          <div role="tablist" aria-label={title} className="flex h-[38px] shrink-0 items-stretch gap-0.5 overflow-x-auto border-b px-3 [scrollbar-width:none]" data-jam-tabs="">
            {tabs.map((item) => (
              <button key={item.value} type="button" role="tab" id={`jam-tab-${item.value}`} aria-selected={tab === item.value} aria-controls={`jam-panel-${item.value}`} onClick={() => setTab(item.value)} data-jam-tab={item.value}
                className={cn('-mb-px flex shrink-0 items-center gap-[5px] border-b-2 px-[7px] text-[13px] outline-none focus-visible:text-foreground', tab === item.value ? 'border-foreground font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}>
                {item.label}
                {!!item.count && <span className="rounded-lg bg-muted px-[5px] font-mono text-[11px] font-normal text-muted-foreground">{item.count}</span>}
              </button>
            ))}
          </div>

          <div role="tabpanel" id="jam-panel-chat" aria-labelledby="jam-tab-chat" hidden={tab !== 'chat'} className={cn('min-h-0 flex-1 flex-col', tab === 'chat' ? 'flex' : 'hidden')} ref={chatRef}>
          {topBanner}
          {showPinBanner && pinnedSelection && (
            <Alert role="status" className={cn(BANNER_STRIP, 'bg-primary/5')} data-pin-banner="">
              <PanelRight />
              <AlertDescription className="flex min-w-0 items-center gap-2 text-xs">
                <span className="min-w-0 flex-1 truncate">{t('guestThread.ownerShowing', { owner: info.owner.name, name: pinnedSelection.kind === 'file' ? pinnedSelection.name : pinnedSelection.title })}</span>
                <Button size="xs" variant="outline" onClick={() => openArtifact(pinnedSelection)} data-pin-banner-open="">{t('guestThread.ownerShowingOpen')}</Button>
              </AlertDescription>
            </Alert>
          )}
          {waiting && onDecide && (
            <GuestRequestsBanner
              requests={waiting}
              onDecide={onDecide}
              lead={statusFolds && offline && statusAgent ? `${agentDisplayName(statusAgent)} · ${t('guestThread.offline')}` : null}
            />
          )}
          {/* Phone: the artifacts row sits over the conversation; what it opens comes up in a sheet. */}
          {!twoSides && tab === 'chat' && rows}

          <GuestMessageList
            onEditDetails={isOwner ? onEditDetails : undefined}
            topics={topics}
            onOpenTopic={hasWork ? openTopic : undefined}
            attachmentSource={attachmentSource}
            fileRefs={fileRefs}
            humanNames={humanNames}
            selfName={selfName}
            info={info}
            messages={threadMessages}
            hasOlder={hasOlder}
            olderState={olderState}
            onLoadOlder={onLoadOlder}
            agents={agents}
            agentNames={agentNames}
            agentLabels={agentLabels}
            viewer={threadViewer}
            sendTick={sendTick}
            onRetry={retry}
            decisions={decisions}
            onDecide={onDecide}
          />

          <div className="w-full shrink-0 border-t px-3.5 pt-[9px] pb-[max(0.75rem,env(safe-area-inset-bottom))]" data-jam-composer="">
            {/* Where the agent runs and what a message does, right over the message box. */}
            {statusAgent && <AgentStatusBanner agent={statusAgent} ownerName={info.owner.name} isOwner={isOwner} canPost={info.canPost && !removed} publicReadOnly={!isOwner && !!info.published && !guest} guestsCanPost={guestsCanPost} needsApproval={needsApproval} asksOff={asksOff} free={info.freeQuestions} launcherCommand={isOwner ? launcherCommand : undefined} onConnectAgent={isOwner ? onConnectAgent : undefined} className={cn('mb-[7px]', statusFolds && 'max-sm:hidden')} />}
            {queuedMessages.length > 0 && (
              <section className="mb-2 rounded-xl border bg-muted/30 px-3 py-2" aria-label={t('guestThread.queueTitle', { count: queuedMessages.length })} data-jam-queue="">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Clock className="size-3.5" aria-hidden="true" />
                  {t('guestThread.queueTitle', { count: queuedMessages.length })}
                  {queueAgent && <span className="font-normal">· {t('guestThread.queueHint', { agent: (() => { const found = info.agents.find((x) => x.name === queueAgent); return found ? agentDisplayName(found) : queueAgent; })() })}</span>}
                </p>
                <ul className="mt-1.5 flex flex-col gap-1">
                  {queuedMessages.map(({ queueId, message: m }, position) => {
                    const mine = isOwner ? isOwnerMessage(m) : !!guestOf(m)?.id && guestOf(m)?.id === guest?.id;
                    return (
                      <li key={m.messageId} className="flex min-w-0 items-center gap-2 text-xs" data-jam-queued={m.messageId} data-jam-queue-position={position + 1}>
                        {/* In the order they will be answered. */}
                        <span className="shrink-0 tabular-nums text-muted-foreground">{t('jamShelf.queuePosition', { position: position + 1 })}</span>
                        <span className="shrink-0 font-medium">{mine ? t('guestThread.you') : m.senderName}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={m.content}>{m.content}</span>
                        {mine && cancelQueued && !preview && (
                          <Button variant="ghost" size="xs" className="-my-1 h-6 shrink-0 px-1.5 text-muted-foreground" disabled={cancelling.has(queueId)}
                            onClick={() => cancelOwnQueued(queueId)} data-jam-queue-cancel={queueId}>
                            {t('jamShelf.queueCancel')}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                  {queueError && <li className="text-xs text-destructive" role="alert" data-jam-queue-error="">{queueError}</li>}
                </ul>
                {queueAgent && isCloudCopy(info.agents.find((x) => x.name === queueAgent)) && <p className="mt-1.5 text-xs text-muted-foreground" data-jam-queue-paid="">{t('jamShelf.queuePaid')}</p>}
              </section>
            )}
            {composerReplacement && !preview ? composerReplacement : preview ? (
              <div className="flex flex-col gap-2" data-guest-preview="">
                <Alert role="note" className="border-primary/30 bg-primary/5">
                  <Eye />
                  <AlertDescription className="text-foreground">{t('guestThread.previewBar')}</AlertDescription>
                </Alert>
                <div className="pointer-events-none opacity-50" aria-hidden="true">
                  <GuestComposer agents={info.agents} askAgent={askTarget} onAskAgentChange={() => {}} draft="" onDraftChange={() => {}} onSubmit={() => {}}
                    askBlocked={guestAsksOff && statusAgent ? t('guestThread.askDisabled', { owner: info.owner.name, agent: agentDisplayName(statusAgent) }) : null} />
                </div>
              </div>
            ) : removed ? (
              <Alert role="note" className="bg-muted/40" data-guest-removed-notice="">
                <AlertDescription>{t('guestThread.removedNotice')}</AlertDescription>
              </Alert>
            ) : info.canPost ? (
              <>
              {/* After a first message: the offer to be told when the answer comes (a desktop browser only). */}
              {wide && sendTick > 0 && <JamNotifyOffer state={notifications} agent={statusAgent ? agentDisplayName(statusAgent) : undefined} />}
              {/* Signed out: what asking costs and the way in, as a thin box over the message box. */}
              {askingCopy && loadCredits && statusAgent && credits.kind === 'signed_out' && !((info.freeQuestions?.left ?? 0) > 0) && <CopyCreditsLine agent={agentDisplayName(statusAgent)} state={credits} inAccountRow={!!account && !!accountCredits && accountCredits.level !== 'free'} onSignIn={signInKeepingDraft} onResendVerification={onResendVerification} />}
              <GuestComposer
                people={pingable}
                agents={info.agents}
                askAgent={askTarget}
                onAskAgentChange={setAskAgent}
                draft={draft}
                onDraftChange={setDraft}
                onSubmit={handleSubmit}
                approvalOwner={needsApproval && !isOwner ? info.owner.name : null}
                askBlocked={guestAsksOff && statusAgent ? t('guestThread.askDisabled', { owner: info.owner.name, agent: agentDisplayName(statusAgent) }) : null}
              />
              {askingCopy && loadCredits && statusAgent && credits.kind !== 'signed_out' && <CopyCreditsLine agent={agentDisplayName(statusAgent)} state={credits} inAccountRow={!!account && !!accountCredits && accountCredits.level !== 'free'} onSignIn={signInKeepingDraft} onResendVerification={onResendVerification} />}
              </>
            ) : (
              <Alert role="note" className="bg-muted/40">
                <AlertDescription>{t('guestThread.readOnlyNotice')}</AlertDescription>
              </Alert>
            )}
          </div>
          </div>

          {/* Phone: the page of notes, every note with what it places, as the first tab. */}
          {notesTab && (
            <div role="tabpanel" id="jam-panel-notes" aria-labelledby="jam-tab-notes" hidden={tab !== 'notes'} className={cn('min-h-0 flex-1 flex-col', tab === 'notes' ? 'flex' : 'hidden')} data-jam-notes-panel="">
              {/* The artifacts row leads the page and scrolls away with it: the screen is for reading. */}
              <JamDesk className="p-0 sm:p-0">
                {tab === 'notes' && rows && <div className="bg-background">{rows}</div>}
                <div className="p-3 sm:px-[22px] sm:pt-[22px] sm:pb-9">{notePage()}</div>
              </JamDesk>
            </div>
          )}
          {commentsTab && (
            <div role="tabpanel" id="jam-panel-comments" aria-labelledby="jam-tab-comments" hidden={tab !== 'comments'} className={cn('min-h-0 flex-1 flex-col', tab === 'comments' ? 'flex' : 'hidden')} data-jam-comments="">
              {commentsFile || commentsNotes
                ? <p className="shrink-0 border-b px-4 py-2.5 font-mono text-[11px] tracking-[0.05em] text-muted-foreground uppercase" data-jam-comments-file="">{commentsFile ? t('jamComments.onFile', { file: commentsFile }) : t('jamComments.onNotes')}</p>
                : <p className="px-4 py-6 text-sm text-muted-foreground" data-jam-comments-hint="">{t('jamComments.tabHint')}</p>}
              <div ref={setCommentsEl} className={cn('min-h-0 flex-1 flex-col', commentsFile || commentsNotes ? 'flex' : 'hidden')} />
            </div>
          )}
          {/* The other tabs stay mounted (their state, and an owner's settings, survive a look at the conversation). */}
          <div role="tabpanel" id="jam-panel-agents" aria-labelledby="jam-tab-agents" hidden={tab !== 'agents'} className={cn('min-h-0 flex-1 overflow-y-auto', tab !== 'agents' && 'hidden')}>
            <SharePanelList part="agents" {...sidebarProps} />
          </div>
          <div role="tabpanel" id="jam-panel-people" aria-labelledby="jam-tab-people" hidden={tab !== 'people'} className={cn('min-h-0 flex-1 overflow-y-auto', tab !== 'people' && 'hidden')}>
            <SharePanelList part="people" {...sidebarProps} ownerPanel={isOwner ? undefined : ownerPanel} />
          </div>
          {isOwner && ownerPanel && (
            <div role="tabpanel" id="jam-panel-owner" aria-labelledby="jam-tab-owner" hidden={tab !== 'owner'} className={cn('min-h-0 flex-1 overflow-y-auto p-4', tab !== 'owner' && 'hidden')} data-owner-panel-slot="">
              {ownerPanel}
            </div>
          )}
        </aside>
      </div>

      {/* Phone: an artifact in a sheet over the page. */}
      {resourceSource && !wide && (
        <Sheet open={!!openSelection} onOpenChange={(open) => { if (!open) closeArtifact(); }}>
          <SheetContent side="bottom" showCloseButton={false} className="h-[88dvh] gap-0 rounded-t-xl p-0 pb-[env(safe-area-inset-bottom)] data-[side=bottom]:h-[88dvh]">
            <SheetHeader className="sr-only">
              <SheetTitle>{openSelection ? (openSelection.kind === 'file' ? openSelection.name : openSelection.title) : t('artifactPanel.title')}</SheetTitle>
              <SheetDescription>{t('artifactPanel.title')}</SheetDescription>
            </SheetHeader>
            {openSelection && artifactView(openSelection)}
          </SheetContent>
        </Sheet>
      )}
      {addFromAgent && !preview && <AddFromAgentDialog open={addOpen} onOpenChange={setAddOpen} action={addFromAgent} />}

      {/* A guest's first post, or an owner who isn't signed in asking a cloud copy: the same prompt, with the message kept. */}
      {cancelName && (
        <GuestNameDialog open={!!nameRequest} reason={nameRequest?.reason ?? null} onJoin={handleJoin} onCancel={cancelName} onSignIn={signInKeepingDraft} freeCredits={info.agents.some(isCloudCopy)} />
      )}
    </SidebarProvider>
    </JamAvatarsContext.Provider>
    </InlineImagesContext.Provider>
  );
}

type PanelTab = 'notes' | 'chat' | 'comments' | 'agents' | 'people' | 'owner';

// ── Sidebar ──

/** The workspace sidebar, cut down to this one thread: brand, the thread,
 * its agents and people, and who you are. */
/** What the viewer may do with the jam's agents (add one; remove some). */
/** "Invite people" in the sidebar and the people list. */
interface InviteAction { label: string; hint?: string; onClick: () => void }

export interface AgentActions {
  canAdd: boolean;
  onAdd: () => void;
  canRemove: (agent: GuestThreadAgent) => boolean;
  onRemove: (name: string) => Promise<void>;
}

/** A cloud agent (Acenta, Google, the built-in assistant) runs on OpenAgents' servers, always on. */
export function isCloudAgent(agent: Pick<GuestThreadAgent, 'type'>): boolean {
  return (agent.type || '').startsWith('cloud:');
}

/** Where an agent runs: "Cloud agent", or whose computer (the guest's who brought it, else the owner's). */
function useAgentPlace() {
  const t = useT();
  return (agent: GuestThreadAgent, ownerName: string, viewerIsOwner = false) => {
    const name = agent.broughtBy || ownerName;
    const at = (kind: AgentPlaceKind, cloud: boolean, label: string, title: string) => ({ kind, cloud, label, title, name });
    // A page made the fast way: the name is only a placeholder until an agent is added.
    if (agent.notAdded && !agent.online) return at('owner_computer', false, t('jamPage.noAgentPlace'), t('jamPage.noAgentOwner'));
    if (isCloudCopy(agent)) return at('copy', true, t('jamCopy.label'), t('jamCopy.labelTitle'));
    if (isCloudAgent(agent)) return at('cloud', true, t('jamAgents.runsInCloud'), t('jamAgents.runsInCloudTitle'));
    // The viewer's own agent: the owner's (not brought by a guest), or the one this guest brought.
    if (agent.broughtBy ? agent.mine : viewerIsOwner) return at('yours', false, t('jamAgents.runsOnYourComputer'), t('jamAgents.runsOnYourComputerTitle'));
    return at(agent.broughtBy ? 'guest_computer' : 'owner_computer', false, t('jamAgents.runsOnComputer', { name }), t('jamAgents.runsOnComputerTitle', { name }));
  };
}

/** "Online" / "Offline", or for a cloud copy that can't answer yet its real state
 * (setting up, couldn't be set up, switched off): there is no computer to be offline. */
function useAgentAvailability() {
  const t = useT();
  return (agent: GuestThreadAgent): string => {
    if (isCloudCopy(agent)) {
      const state = copyState(agent);
      if (state === 'setting_up') return t('jamCopy.stateSettingUp');
      if (state === 'failed') return t('jamCopy.stateFailed');
      if (state === 'off') return t('jamCopy.stateOff');
    }
    if (!agent.online && agent.connecting) return t('guestThread.connecting');
    return agent.online ? t('guestThread.online') : t('guestThread.offline');
  };
}

/** One agent in the sidebar: where it runs, who brought it, and a remove that asks once more. */
function AgentRow({ agent, ownerName, viewerIsOwner, rowClass, onRemove }: { agent: GuestThreadAgent; ownerName: string; viewerIsOwner: boolean; rowClass: string; onRemove?: () => Promise<void> }) {
  const t = useT();
  const place = useAgentPlace()(agent, ownerName, viewerIsOwner);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(timer);
  }, [confirming]);
  const remove = async () => {
    if (!onRemove) return;
    if (!confirming) { setConfirming(true); return; }
    setBusy(true); setFailed(false);
    try { await onRemove(); } catch { setFailed(true); } finally { setBusy(false); setConfirming(false); }
  };
  const name = agentDisplayName(agent);
  const availability = useAgentAvailability()(agent);
  return (
    <SidebarMenuItem className="group/agent" data-agent-row={agent.name}>
      <SidebarMenuButton asChild className={cn(rowClass, 'h-auto py-1', onRemove && 'pr-8')}>
        <div title={availability}>
          <AgentAvatar name={agent.name} size={20} showStatus status={agent.online ? 'online' : 'offline'} className="[&_svg]:size-full!" />
          <span className="grid min-w-0 flex-1 leading-tight">
            <span className="truncate">{name}</span>
            {/* One click says where a request goes, what the agent can touch and who pays. */}
            <span className="flex min-w-0" title={place.title} data-agent-place={place.cloud ? 'cloud' : 'computer'}>
              <AgentPlacePopover kind={place.kind} name={place.name} agent={name}>
                {place.cloud ? <Cloud className="size-3 shrink-0" aria-hidden="true" /> : <Laptop className="size-3 shrink-0" aria-hidden="true" />}
                <span className="truncate">
                  {agent.broughtBy && <><span data-agent-brought-by="">{t('jamAgents.broughtBy', { name: agent.broughtBy })}</span>{' · '}</>}
                  {place.label}
                  {!agent.online && <>{' · '}<span data-agent-offline="">{availability}</span></>}
                </span>
              </AgentPlacePopover>
            </span>
            {failed && <span className="truncate text-xs text-destructive" role="alert">{t('jamAgents.removeFailed')}</span>}
          </span>
        </div>
      </SidebarMenuButton>
      {onRemove && (confirming ? (
        <Button size="xs" variant="destructive" className="absolute top-1/2 right-1 h-6 -translate-y-1/2 px-2 text-xs" disabled={busy} onClick={() => void remove()} data-agent-remove-confirm={agent.name}>
          {busy ? <Spinner /> : t('jamAgents.removeConfirm')}
        </Button>
      ) : (
        <WithTooltip label={t('jamAgents.remove', { name })}>
          <SidebarMenuAction showOnHover className="[@media(hover:none)]:opacity-100" aria-label={t('jamAgents.remove', { name })} onClick={() => void remove()} data-agent-remove={agent.name}>
            <X />
          </SidebarMenuAction>
        </WithTooltip>
      ))}
    </SidebarMenuItem>
  );
}

function SharePanelList({ part, ownerName, unnamedOwner = false, viewerIsOwner, agents, people, identity, account, accountCredits, onResendVerification, onSignOut, expiresAt, notice, ownerPanel, agentActions, invite, addAgentLabel, addFromAgent = null }: {
  /** Which tab this is: the jam's agents, or its people (and who you are). */
  part: 'agents' | 'people';
  ownerName: string;
  unnamedOwner?: boolean;
  viewerIsOwner: boolean;
  agents: GuestThreadAgent[];
  people: ThreadPerson[];
  identity: { name: string; seed: string; role: string } | null;
  account?: JamAccount | null;
  accountCredits?: JamAccountCredits | null;
  onResendVerification?: () => Promise<{ alreadyVerified: boolean }>;
  onSignOut?: () => void;
  /** Guests: when the link stops working (null = never). */
  expiresAt?: string | null;
  /** What this viewer can do here. */
  notice: string;
  /** Guest page: "save this jam" and "report", above who you are. */
  ownerPanel?: ReactNode;
  agentActions?: AgentActions;
  invite: InviteAction | null;
  /** "Add from my agent", under the people. */
  addFromAgent?: InviteAction | null;
  addAgentLabel: string;
}) {
  const t = useT();
  const { formatDateTime } = useFormatters();
  const online = agents.filter((a) => a.online).length;
  // Rows aren't links here: no hover highlight.
  const row = 'cursor-default hover:bg-transparent active:bg-transparent';
  return (
    <div className="flex min-h-full w-full flex-col py-2" data-share-sidebar={part}>
      <SidebarContent className="flex-none overflow-visible">
        {part === 'agents' && (
        <SidebarGroup className="px-1.5">
          <SidebarGroupLabel className="px-2">{t('nav.agentsWithCount', { online, total: agents.length })}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {agents.map((agent) => (
                <AgentRow key={agent.name} agent={agent} ownerName={ownerName} viewerIsOwner={viewerIsOwner} rowClass={row}
                  onRemove={agentActions?.canRemove(agent) ? () => agentActions.onRemove(agent.name) : undefined} />
              ))}
              {/* Spelled out, not a bare "+": owners add another of their agents, guests bring their own. */}
              {agentActions?.canAdd && (
                <SidebarMenuItem>
                  <SidebarMenuButton className={cn(row, 'text-muted-foreground hover:text-foreground')} onClick={agentActions.onAdd} data-add-agent-button="">
                    <span className="grid size-5 shrink-0 place-items-center rounded-full border border-dashed"><Plus className="size-3" /></span>
                    <span className="truncate">{addAgentLabel}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {/* With the agents, where the owner looks for it: it brings more of their agent's work into the jam. */}
              {addFromAgent && (
                <SidebarMenuItem>
                  <SidebarMenuButton className={cn(row, 'text-muted-foreground hover:text-foreground')} onClick={addFromAgent.onClick} data-add-from-agent="">
                    <span className="grid size-5 shrink-0 place-items-center rounded-full border border-dashed"><Plus className="size-3" /></span>
                    <span className="truncate">{addFromAgent.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        )}
        {part === 'people' && (
        <SidebarGroup className="px-1.5">
          <SidebarGroupLabel className="px-2">{t('guestThread.membersHeading', { count: people.length })}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {people.map((person) => (
                <SidebarMenuItem key={person.key}>
                  <SidebarMenuButton asChild className={row}>
                    <div>
                      <PersonAvatar seed={person.avatarSeed} name={person.name} />
                      <span className="flex min-w-0 items-center gap-1">
                        {/* An owner without a name is "You" to themself and "Owner" to guests, said once. */}
                        <span className="truncate">{unnamedOwner && person.role === 'owner' && person.isSelf ? t('guestThread.you') : person.name}</span>
                        {person.isSelf && !(unnamedOwner && person.role === 'owner') && <span className="shrink-0 text-xs text-muted-foreground">({t('guestThread.you')})</span>}
                      </span>
                      {person.role !== 'member' && !(unnamedOwner && person.role === 'owner' && !person.isSelf) && (
                        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                          {person.role === 'owner' ? t('guestThread.ownerBadge') : t('guestThread.guestBadge')}
                        </span>
                      )}
                    </div>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
              {invite && (
                <SidebarMenuItem>
                  <SidebarMenuButton className={cn(row, 'text-muted-foreground hover:text-foreground')} onClick={invite.onClick} title={invite.hint} data-invite-people="">
                    <span className="grid size-5 shrink-0 place-items-center rounded-full border border-dashed"><UserPlus className="size-3" /></span>
                    <span className="truncate">{invite.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        )}
      </SidebarContent>

      {part === 'people' && (
      <SidebarFooter className="mt-auto gap-1 px-1.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {/* Owner page: the sharing settings, at hand above who you are. */}
        {ownerPanel && <div className="px-1.5 pb-1" data-owner-panel-slot="">{ownerPanel}</div>}
        <p className="px-2 text-xs text-muted-foreground" data-share-notice="">{notice}</p>
        {expiresAt !== undefined && (
          <p className="px-2 text-xs text-muted-foreground" data-guest-link-expiry="">
            {expiresAt ? t('guestThread.expiresOn', { date: formatDateTime(expiresAt) }) : t('guestThread.noExpiry')}
          </p>
        )}
        {/* A new account with an unverified email has no credits yet: say how to get the trial credits, right above who they are. */}
        {account && accountCredits?.level === 'verify' && <VerifyCreditsCard email={account.email} onResend={onResendVerification} />}
        {identity && (
          <SidebarMenu>
            <SidebarMenuItem>
              {account
                // Signed in: the row opens the account menu (other jams, credits, language, sign out).
                ? <JamAccountMenu account={account} credits={accountCredits} ownerNote={viewerIsOwner} onSignOut={onSignOut}>
                    <SidebarMenuButton size="lg" data-share-identity="" data-share-identity-menu="">
                      <PersonAvatar seed={identity.seed} name={identity.name} className="size-8" />
                      <span className="grid min-w-0 flex-1 text-left leading-tight">
                        <span className="truncate font-medium">{identity.name}</span>
                        {accountCredits
                          // Signed in where a cloud copy answers: what they have left to spend. The email is in the menu.
                          ? <span className="truncate text-xs text-muted-foreground" data-share-identity-credits={accountCredits.level}>
                              {identity.role} · <span className={cn('tabular-nums', accountCredits.level === 'low' && 'text-amber-600', accountCredits.level === 'empty' && 'text-destructive',
                                accountCredits.level === 'verify' && 'text-amber-600')}>
                                {accountCredits.level === 'verify' ? t('jamAccount.verifyForCredits')
                                  : accountCredits.level === 'free' ? t('jamAccount.notCharged') : t('jamAccount.creditsShort', { amount: accountCredits.amount })}</span>
                            </span>
                          : <span className="truncate text-xs text-muted-foreground">{identity.role} · {account.email}</span>}
                      </span>
                      <ChevronsUpDown className="ml-auto size-4 text-muted-foreground" aria-hidden="true" />
                    </SidebarMenuButton>
                  </JamAccountMenu>
                : <SidebarMenuButton asChild size="lg" className={row}>
                    <div data-share-identity="">
                      <PersonAvatar seed={identity.seed} name={identity.name} className="size-8" />
                      <span className="grid min-w-0 flex-1 leading-tight">
                        <span className="truncate font-medium">{identity.name}</span>
                        <span className="truncate text-xs text-muted-foreground">{identity.role}</span>
                      </span>
                    </div>
                  </SidebarMenuButton>}
            </SidebarMenuItem>
          </SidebarMenu>
        )}
      </SidebarFooter>
      )}
    </div>
  );
}


/**
 * Where the agent runs and what this viewer can do, as a workspace thread
 * banner: a quiet strip while all is well, a warning when the agent can't answer.
 */
function AgentStatusBanner({ agent, ownerName, isOwner, canPost, publicReadOnly = false, guestsCanPost, needsApproval, asksOff, free, launcherCommand, onConnectAgent, className }: { onConnectAgent?: () => void; /** Questions this visitor may ask with no account. */ free?: { limit: number; left: number }; /** A published jam, for someone who isn't in it: they read, and fork to ask. */ publicReadOnly?: boolean; agent: GuestThreadAgent; ownerName: string; isOwner: boolean; canPost: boolean; guestsCanPost: boolean; needsApproval: boolean; asksOff: boolean; launcherCommand?: string; className?: string }) {
  const t = useT();
  const params = { agent: agentDisplayName(agent), owner: ownerName };
  // A cloud copy has no computer or launcher: it is ready, being set up, failed or switched off.
  const copy = isCloudCopy(agent) ? copyState(agent) : null;
  // Right after the jam is created the agent hasn't arrived yet: that is "connecting", not a problem.
  const connecting = !copy && !agent.online && !!agent.connecting;
  // A page made the fast way has no agent on it yet: a plain fact, with the way to add one.
  const none = !copy && !agent.online && !!agent.notAdded;
  const warning = copy ? copy !== 'ready' : !connecting && !none && (!agent.online || agent.acceptsGuests === false);
  const status = copy
    ? copy === 'ready' ? t('jamCopy.bannerReady', params)
      : copy === 'setting_up' ? t('jamCopy.bannerSettingUp', params)
      : copy === 'failed' ? t(isOwner ? 'jamCopy.bannerFailedOwner' : 'jamCopy.bannerFailedGuest', params)
      : t(isOwner ? 'jamCopy.bannerOffOwner' : 'jamCopy.bannerOffGuest', params)
    : none ? t(isOwner ? 'jamPage.noAgentOwner' : 'jamPage.noAgentGuest')
    : connecting ? t(isOwner ? 'shareJam.connectingNotice' : 'guestThread.connectingNotice', params)
    : isOwner
    ? !agent.online ? t('shareJam.offlineNotice', params) : agent.acceptsGuests === false ? t(agent.type === 'opencode' ? 'shareJam.noGuestRunsOpenCode' : 'shareJam.noGuestRuns', params) : t('shareJam.runsOn', params)
    : !agent.online ? t('guestThread.offlineNotice', params) : agent.acceptsGuests === false ? t('guestThread.noGuestRuns', params) : t('guestThread.runsOn', params);
  // An owner with no account (a jam made, or forked, without signing in) still has free questions: that is what a message does.
  const notice = none ? null : isOwner && !(free && free.left > 0 && guestsCanPost && !asksOff && !needsApproval)
    ? (!guestsCanPost ? t('shareJam.ownerReadOnlyNotice') : asksOff ? t('shareJam.ownerAgentOffNotice', params) : needsApproval ? t('shareJam.ownerApprovalNotice') : t('shareJam.ownerNotice'))
    : publicReadOnly ? t('jamFork.publicNotice') : !canPost ? null : asksOff ? t('guestThread.agentOffNotice', params) : needsApproval ? t('guestThread.approvalNotice', params)
    : free ? (free.left > 0 ? t(free.left === 1 ? 'jamPage.freeOne' : 'jamPage.freeLeft', { count: free.left }) : t('jamPage.freeSpent')) : t('guestThread.guestNotice');
  // On a phone the rule for guests' requests (it changes what a message does) wins the one line.
  // So do the free questions of someone with no account: how many are left, or that they are used up.
  const freeShown = !!free && !none && !asksOff && !needsApproval && (isOwner ? free.left > 0 && guestsCanPost : !publicReadOnly && canPost);
  const approvalFirst = (needsApproval || asksOff || (isOwner && !guestsCanPost) || freeShown) && !warning && !!notice;
  return (
    <div
      role="status"
      data-agent-status={warning ? 'warning' : connecting ? 'connecting' : none ? 'none' : 'ok'}
      data-copy-state={copy ?? undefined}
      className={cn('flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px]', warning ? 'text-warning' : 'text-muted-foreground', className)}
    >
      {/* On a phone the line stays short: the approval rule when all is well (it changes what a
          request does), else the agent's state; the People tab repeats the notice. */}
      <span className={cn('flex items-center gap-2', approvalFirst && 'max-sm:hidden')}>
        {warning ? <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" /> : connecting ? <Spinner className="size-3.5" />
          : none ? <span className="size-[7px] shrink-0 rounded-full bg-muted-foreground/50" aria-hidden="true" />
          : <span className="size-[7px] shrink-0 rounded-full bg-emerald-600" aria-hidden="true" />}
        {status}
      </span>
      {notice && <span className={approvalFirst ? undefined : 'hidden basis-full sm:inline'}>{notice}</span>}
      {onConnectAgent && !agent.online && !connecting && !isCloudAgent(agent) && (
        <Button variant="link" size="xs" className="h-auto px-0 text-xs font-medium text-current underline underline-offset-2" onClick={onConnectAgent} data-connect-agent-open="">{t(none ? 'jamPage.addAgent' : 'jamConnect.connectAgent')}</Button>
      )}
      {launcherCommand && !agent.online && !connecting && !none && !isCloudAgent(agent) && <StartAgentHelp command={startAgentCommand(launcherCommand, agent.name)} />}
    </div>
  );
}

/** Starts the launcher if it isn't running (`up` is a no-op otherwise), then this agent
 * (`start` is idempotent and reaches a launcher that was already running). */
export function startAgentCommand(launcher: string, agent: string): string {
  return `${launcher} up && ${launcher} start ${agent}`;
}

/** Owner, agent offline: the command that brings it back, to copy into a terminal. */
function StartAgentHelp({ command }: { command: string }) {
  const t = useT();
  const copy = useCopyToClipboard();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="link" size="xs" className="h-auto px-0 text-xs font-medium text-current underline underline-offset-2" data-start-agent-help="">{t('shareJam.howToStart')}</Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(28rem,calc(100vw-2rem))] space-y-2 text-xs" data-start-agent-command="">
        <p className="text-muted-foreground">{t('shareJam.howToStartBody')}</p>
        <div className="flex items-start gap-2">
          <code className="min-w-0 flex-1 break-all rounded-md bg-muted px-2 py-1.5 font-mono text-[11px]">{command}</code>
          <Button size="xs" variant="outline" className="shrink-0" onClick={() => copy.copyToClipboard(command)}>
            {copy.isCopied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{copy.isCopied ? t('common.copied') : t('common.copy')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ── Message list ──

/** A notice's text with its web addresses as links (an out-of-credits notice says where to add credits).
 * Only http(s) addresses; trailing punctuation stays outside the link. */
export function linkifyNotice(text: string): ReactNode {
  const parts = text.split(/(https?:\/\/[^\s<>"']+)/g);
  if (parts.length === 1) return text;
  return parts.map((part, index) => {
    if (index % 2 === 0) return part;
    const trailing = part.match(/[.,;:!?)\]]+$/)?.[0] ?? '';
    const href = trailing ? part.slice(0, -trailing.length) : part;
    return (
      <span key={index}>
        <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium text-foreground underline underline-offset-2 break-all">{href}</a>
        {trailing}
      </span>
    );
  });
}

/** A small system line: jam events ("Raphael approved Maya's request.") and the
 * workspace's notices (why a message didn't reach the agent), not a "System" message row. */
function isJamNotice(message: WorkspaceMessage): boolean {
  return isShareNotice(message) || message.senderType === 'system' || !!message.senderAddress?.startsWith('system:');
}

const NO_TOPIC_LIST: JamTopicSummary[] = [];
/** An opening message with no Markdown in it (no code, emphasis, links, headings, lists or mentions). */
const PLAIN_OPENING = /^[^`*_#\[\]<>|@]*$/;

function GuestMessageList({ info, messages, hasOlder, olderState, onLoadOlder, agents, agentNames, agentLabels, viewer, sendTick, onRetry, decisions, onDecide, attachmentSource, fileRefs, humanNames, selfName, topics = NO_TOPIC_LIST, onOpenTopic, onEditDetails }: {
  /** The session's topics. Each one is a page of its own beside the conversation; only without that are they read here, in the cover. */
  topics?: JamTopicSummary[];
  /** Opens a topic's page: its presence says the topics have pages (absent: their text stays in the cover). */
  onOpenTopic?: (id: string) => void;
  onEditDetails?: () => void;
  info: GuestThreadInfo;
  messages: WorkspaceMessage[];
  hasOlder: boolean;
  olderState: 'idle' | 'loading' | 'error';
  onLoadOlder?: () => void;
  agents: WorkspaceAgent[];
  agentNames: string[];
  agentLabels: Record<string, string>;
  viewer: ThreadViewer;
  sendTick: number;
  onRetry: (localId: string) => void;
  decisions?: Record<string, ShareRequestStatus>;
  onDecide?: DecideRequest;
  attachmentSource?: AttachmentSource;
  fileRefs?: Record<string, () => void>;
  humanNames?: Record<string, string>;
  selfName?: string;
}) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  /** At the very bottom (not just near it): only then does a growing layout pull the view down. */
  const atBottomRef = useRef(true);
  const firstScrollRef = useRef(true);
  /** Set just before an earlier page is requested; restores the reading position after it lands. */
  const anchorRef = useRef<{ height: number; top: number } | null>(null);

  const { seed, groups } = useMemo(() => {
    // An approved request's copy re-posted for the agent shows as "Approved" on the original.
    const visible = messages.filter((m) => !isControlMessage(m) && m.messageType !== 'loading' && !isReleasedCopy(m));
    const split = splitSeed(visible);
    return { seed: split.seed, groups: groupMessages(filterThreadSteps(split.rest)) };
  }, [messages]);

  // The opening message is seeded too, but it opens the jam rather than belonging to the history.
  // Topic summaries are read under Knowledge (one line here points to them); without the shelf they stay in the conversation.
  const tucked = topics.length > 0;
  const history = useMemo(() => seed.filter((m) => m.metadata?.share_seed_kind !== 'intro' && !(tucked && m.metadata?.share_seed_kind === 'topic')), [seed, tucked]);
  // One opening message: a cloud copy introduces itself once it is ready, which replaces the line written at setup.
  const selfIntroduced = useMemo(() => messages.some((m) => (m.metadata?.jam_run as { kind?: string } | undefined)?.kind === 'readiness' && m.messageType === 'chat'), [messages]);
  const opening = useMemo(() => (selfIntroduced ? [] : seed.filter((m) => m.metadata?.share_seed_kind === 'intro')), [seed, selfIntroduced]);
  // The cover always carries the line written at setup: it says what the jam is, in the owner's words.
  const coverOpening = useMemo(() => seed.filter((m) => m.metadata?.share_seed_kind === 'intro'), [seed]);
  const openingText = coverOpening.map((m) => m.content.trim()).join('\n\n');
  const seedAgent = useMemo(() => {
    const names = new Set(seed.filter((m) => m.senderType === 'agent').map((m) => m.senderName));
    return info.agents.find((a) => names.has(a.name)) ?? info.agents[0] ?? null;
  }, [seed, info.agents]);
  // A cloud copy's type says where the copy runs, not what the session it was shared from ran on.
  const seedAgentType = isCloudCopy(seedAgent) ? null : agentTypeLabel(seedAgent?.type) ?? (seedAgent ? agentDisplayName(seedAgent) : null);

  const seen = useMemo(() => requestDecisions(messages), [messages]);
  const statusOf = (message: WorkspaceMessage): ShareRequestStatus | undefined => {
    const req = shareRequestOf(message);
    return req ? requestStatus(req, decisions, seen) : undefined;
  };
  const guestAsksOff = info.approvalMode === 'off';
  const working = useMemo(() => workingAgent(groups, info.agents, (m) => {
    const req = shareRequestOf(m);
    return req ? requestStatus(req, decisions, seen) : undefined;
  }, guestAsksOff), [groups, info.agents, decisions, seen, guestAsksOff]);
  // Who has already written here comes back to the newest message; everyone else lands on the cover.
  const wroteHere = useMemo(() => messages.some((m) => (viewer.isOwner ? isOwnerMessage(m) : !!viewer.guestId && guestOf(m)?.id === viewer.guestId)), [messages, viewer.isOwner, viewer.guestId]);
  const landOnCover = !hasOlder && !!seedAgent && !wroteHere;
  const lastKey = groups.length ? groupKey(groups[groups.length - 1]) : '';
  const firstKey = seed[0]?.messageId ?? (groups.length ? groupKey(groups[0]) : '');

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const anchor = anchorRef.current;
    if (anchor && el.scrollHeight !== anchor.height) {
      // Earlier messages were prepended: keep the same message under the eye.
      el.scrollTop = el.scrollHeight - anchor.height + anchor.top;
      anchorRef.current = null;
      return;
    }
    if (firstScrollRef.current && landOnCover) {
      // Someone new to the jam starts at its cover; the conversation is under it.
      if (!messages.length) return;
      el.scrollTop = 0;
      nearBottomRef.current = false;
      atBottomRef.current = false;
      firstScrollRef.current = false;
      return;
    }
    if (firstScrollRef.current || nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      firstScrollRef.current = false;
    }
  }, [firstKey, lastKey, seed.length, working]);

  // Stay at the newest message while the layout settles: the artifact shelf
  // arriving above shrinks the list, and images and previews grow it. Only when
  // the reader was at the bottom; never while restoring an earlier page.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (atBottomRef.current && !anchorRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);

  const loadOlder = () => {
    const el = containerRef.current;
    if (!onLoadOlder || olderState === 'loading') return;
    if (el) anchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
    onLoadOlder();
  };
  // Runs after the layout effect above: once a load settles there is nothing left to restore.
  useEffect(() => { if (olderState !== 'loading') anchorRef.current = null; }, [olderState]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (el && sendTick > 0) el.scrollTop = el.scrollHeight;
  }, [sendTick]);

  // Each reply says where its agent runs, so nobody has to wonder where their request went.
  const placeOf = useAgentPlace();
  const placeKey = info.agents.map((a) => `${a.name}\u0000${placeOf(a, info.owner.name, !!viewer.isOwner).label}`).join('\u0001');
  const agentPlaces = useMemo(() => Object.fromEntries(placeKey ? placeKey.split('\u0001').map((pair) => pair.split('\u0000') as [string, string]) : []), [placeKey]);

  const row = (message: WorkspaceMessage, live: boolean) => isJamNotice(message) ? (
    // A system line, as the workspace marks thread events.
    <Marker key={message.messageId} className="justify-center py-1" data-share-notice={message.messageId}>
      <MarkerContent className="max-w-2xl text-center text-xs text-balance">{linkifyNotice(message.content)}</MarkerContent>
    </Marker>
  ) : (
    <GuestMessageRow
      key={message.messageId}
      message={message}
      agents={agents}
      agentNames={agentNames}
      agentLabels={agentLabels}
      currentGuestId={viewer.guestId}
      viewer={viewer}
      showTime={live}
      agentPlaces={agentPlaces}
      showAudience={live}
      onRetry={onRetry}
      requestStatus={statusOf(message)}
      onDecide={onDecide}
      ownerName={info.owner.name}
      attachmentSource={attachmentSource}
      fileRefs={fileRefs}
      humanNames={humanNames}
      selfName={selfName}
    />
  );

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
        // Reaching the top loads the next earlier page (not after a failure: the button retries).
        if (el.scrollTop < 80 && hasOlder && olderState === 'idle' && !firstScrollRef.current) loadOlder();
      }}
      className="min-h-0 flex-1 overflow-y-auto px-4 py-3 outline-none lg:px-8"
      aria-live="polite"
      aria-relevant="additions"
    >
      <div className="mx-auto w-full max-w-6xl">
        {hasOlder && (
          <div className="flex flex-col items-center gap-1 py-2" data-guest-load-earlier="">
            <Button variant="ghost" size="sm" className="text-muted-foreground" disabled={olderState === 'loading' || !onLoadOlder} onClick={loadOlder}>
              {olderState === 'loading' && <Spinner data-icon="inline-start" />}
              {olderState === 'loading' ? t('guestThread.loadingEarlier') : t('guestThread.loadEarlier')}
            </Button>
            {olderState === 'error' && <p className="text-xs text-destructive" role="alert">{t('guestThread.loadEarlierFailed')}</p>}
          </div>
        )}
        {/* The cover: whose agent this is, what it says first, what it knows and what it made. */}
        {!hasOlder && seedAgent && (
          <section aria-label={agentDisplayName(seedAgent)} className="mb-2 pt-1" data-jam-cover="">
            <div className="flex items-center gap-3">
              <AgentAvatar name={seedAgent.name} size={40} className="shrink-0 [&_svg]:size-full!" />
              <div className="min-w-0 flex-1 leading-tight">
                {/* A name that works as a handle is shown as one; a free-form label (a guest's agent) as written. */}
                <p className="truncate text-[17px] font-semibold tracking-[-0.01em]">{/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(agentDisplayName(seedAgent)) ? `@${agentDisplayName(seedAgent)}` : agentDisplayName(seedAgent)}</p>
                <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
                  <span className={cn('size-1.5 shrink-0 rounded-full', seedAgent.online ? 'bg-emerald-600' : 'bg-muted-foreground/50')} aria-hidden="true" />
                  <span className="truncate">{info.owner.named === false ? t(viewer.isOwner ? 'jamPage.agentOfYou' : 'jamPage.agentOfUnnamed') : t('jamPage.agentOf', { owner: info.owner.name })} · {placeOf(seedAgent, info.owner.name, !!viewer.isOwner).label}</span>
                </p>
              </div>
              {viewer.isOwner && onEditDetails && (
                <Button variant="ghost" size="xs" className="shrink-0 self-start text-muted-foreground hover:text-foreground" onClick={onEditDetails} data-jam-edit-details="cover">
                  <Pencil data-icon="inline-start" />{t('common.edit')}
                </Button>
              )}
            </div>
            {coverOpening.length > 0 && (
              <blockquote className="mt-3.5 font-serif text-[23px] leading-[1.27] break-words text-foreground [&_.markdown-content]:text-[inherit] [&_.markdown-content]:leading-[inherit] [&_.markdown-content>*:last-child]:mb-0 [&_p]:leading-[inherit]" data-jam-cover-opening="" data-guest-message={coverOpening[0].messageId}>
                {/* A plain sentence reads as the agent's words; anything with formatting or a file's name keeps its links. */}
                {PLAIN_OPENING.test(openingText)
                  ? <p className="whitespace-pre-wrap">“{openingText}”</p>
                  : <MarkdownContent content={openingText} agentNames={agentNames} agentLabels={agentLabels} textOnlyImages fileRefs={fileRefs} />}
              </blockquote>
            )}
            {/* With the work area beside the conversation, the Topics and Artifacts rows already list
                these: the cover doesn't repeat them. Without it, the topics are read here. */}
            {topics.length > 0 && !onOpenTopic && (
              <div className="mt-5" data-jam-topic-blocks="">
                <JamKicker className="flex items-center gap-3 text-violet-700 after:h-px after:flex-1 after:bg-border dark:text-violet-300">{t('jamPage.knows')}</JamKicker>
                <ol className="divide-y">
                  {topics.map((topic) => (
                    <li key={topic.id} id={`jam-topic-${topic.id}`} data-jam-topic-block={topic.id}>
                      <article className="py-3">
                        <h3 className="break-words text-[15px] font-semibold leading-6 tracking-tight">{topic.title}</h3>
                        {topic.addedBy && <p className="text-xs text-muted-foreground" data-jam-topic-added-by="">{t('jamAdd.addedBy', { name: topic.addedBy })}</p>}
                        <Clamped lines={5} className="mt-1 break-words text-sm leading-relaxed text-foreground/80">
                          <MarkdownContent content={topic.summary} agentNames={agentNames} agentLabels={agentLabels} textOnlyImages fileRefs={fileRefs} />
                        </Clamped>
                      </article>
                    </li>
                  ))}
                </ol>
              </div>
            )}
            {(history.length > 0 || groups.length > 0) && (
              <Marker variant="separator" className="pt-5 pb-1">
                <MarkerContent className="font-mono text-[11px] tracking-[0.14em] uppercase">{t('jamPage.tabConversation')}</MarkerContent>
              </Marker>
            )}
          </section>
        )}
        {history.length > 0 && (
          <section aria-label={t('guestThread.seedDividerNoAgent', { owner: info.owner.name })}>
            {/* A system divider, as the workspace marks thread events. */}
            <Marker variant="separator" className="py-2">
              <MarkerContent className="text-xs">
                {seedAgentType
                  ? t('guestThread.seedDivider', { owner: info.owner.name, agent: seedAgentType })
                  : t('guestThread.seedDividerNoAgent', { owner: info.owner.name })}
              </MarkerContent>
            </Marker>
            {history.map((m) => row(m, false))}
          </section>
        )}
        {/* Where the shared history ends and the jam itself (the opening message, guests) begins. */}
        {history.length > 0 && (opening.length > 0 || groups.length > 0) && (
          <Marker variant="separator" className="py-2" data-jam-start="">
            <MarkerContent className="text-xs">{t('guestThread.jamStarts')}</MarkerContent>
          </Marker>
        )}
        {/* Without the cover (earlier messages are still to load, or no agent) the opening message is a message. */}
        {(hasOlder || !seedAgent) && opening.map((m) => row(m, false))}
        {groups.length === 0 && seed.length === 0 && (
          <p className="py-10 text-center text-sm text-muted-foreground">{t('guestThread.emptyThread')}</p>
        )}
        {groups.map((group, index) => group.type === 'chat'
          ? row(group.message, true)
          : <IntermediateSteps key={groupKey(group)} steps={group.messages} agents={agents} isActive={index === groups.length - 1} />)}
        {working && <WorkingBubble agentName={working} agents={agents} />}
      </div>
    </div>
  );
}

/**
 * The agent a guest is waiting on: the newest message asked it (`@agent …`),
 * it is online, and nothing has come back yet. Steps already show their own
 * activity, so this only covers the gap before the first one.
 */
function workingAgent(groups: ReturnType<typeof groupMessages>, agents: GuestThreadAgent[], statusOf: (m: WorkspaceMessage) => ShareRequestStatus | undefined, guestAsksOff = false): string | null {
  // Decision notices don't count as an answer. Any other system notice (why a
  // message didn't reach the agent) means nobody is working on it.
  let index = groups.length - 1;
  while (index >= 0) {
    const g = groups[index];
    if (g.type === 'chat' && isShareNotice(g.message)) index -= 1;
    else break;
  }
  if (index >= 0 && groups[index].type === 'chat' && isJamNotice((groups[index] as { message: WorkspaceMessage }).message)) return null;
  const last = groups[index];
  if (!last || last.type !== 'chat') return null;
  const m = last.message;
  if (m.senderType === 'agent' || m.metadata?.send_status === 'failed') return null;
  // A guest's message is only a comment when the owner doesn't let guests ask.
  if (guestAsksOff && guestOf(m)) return null;
  // A held request runs only once approved.
  const held = statusOf(m);
  if (held && held !== 'approved') return null;
  if (!isOptimistic(m) && m.createdAt && Date.now() - new Date(m.createdAt).getTime() > WORKING_WINDOW_MS) return null;
  const agent = agents.find((a) => mentionsAgent(m.content, a.name));
  return agent && agent.online ? agent.name : null;
}

/** Desktop layout (the artifact beside the conversation) vs. phone (a sheet). */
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
