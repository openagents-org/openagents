'use client';

import { JamMark } from '@/components/jam/jam-logo';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Bot, Check, ChevronsUpDown, Clock, Cloud, Copy, Eye, Laptop, Lock, Menu, MessageSquare, PanelLeft, PanelRight, Plus, UserPlus, Users, X, Globe } from 'lucide-react';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { Badge } from '@/components/ui/badge';
import { AgentAvatar } from '@/components/agents/agent-avatar';
import { STRIP as BANNER_STRIP } from '@/components/chat/chat-view-banners';
import { IntermediateSteps } from '@/components/chat/intermediate-steps';
import { ROSTER_TRIGGER, RosterList } from '@/components/chat/thread-roster-list';
import { WorkingBubble } from '@/components/chat/working-bubble';
import { filterThreadSteps, groupMessages, groupKey } from '@/components/chat/chat-message-groups';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Marker, MarkerContent } from '@/components/ui/marker';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from '@/components/ui/sidebar';
import { Spinner } from '@/components/ui/spinner';
import { WithTooltip } from '@/components/ui/with-tooltip';
import { InlineImagesContext, isImageName, type InlineImages } from '@/components/chat/inline-images';
import { isControlMessage } from '@/lib/control-messages';
import { useFormatters, useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { WorkspaceAgent, WorkspaceMessage } from '@/lib/types';
import { GuestThreadError, type GuestIdentity, type GuestThreadAgent, type GuestThreadInfo, type PinnedArtifact } from '@/lib/guest-thread-api';
import { AgentPlacePopover, type AgentPlaceKind } from './agent-place-popover';
import { Clamped } from '@/components/share/clamped';
import { LiveBadge } from '@/components/share/jam-live';
import { MarkdownContent } from '@/components/chat/markdown-content';
import type { ArtifactCommentsSetup } from './artifact-comments';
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
  formatMicros,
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
import { ShareArtifactViewer, ShareResourceShelf, fileSelection, selectionKey, shareAttachmentSource, useFreshSelection, type ShareSelection } from './share-resources';
import { useShareResources } from './use-share-resources';
import { mainArtifact, type ShareResourceSource, type ShareResources } from '@/lib/share-resources';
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
  headerActions?: ReactNode;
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
  /** Add or remove the jam's agents (owner: theirs; guest: their own, when allowed). */
  agentActions?: AgentActions;
  /** Owner page: `npx -y <launcher>`, to offer the command that starts an offline agent. */
  launcherCommand?: string;
  /** Owner page: opens "Connect agent" (a pairing code for any of the owner's computers). */
  onConnectAgent?: () => void;
  /** Owner page: "Invite people" (opens the link settings at who can open the jam). */
  onInvite?: () => void;
  /** The viewer's credits for a cloud copy (null result: signed out). Without it no credits line shows. */
  loadCredits?: LoadCredits | null;
  /** Guest page of a published jam, for someone who isn't in it: shown where the message box would be ("read-only, fork it"). */
  composerReplacement?: ReactNode;
  /** Comments on the jam's artifacts (absent: the feature isn't offered here). */
  commentsClient?: CommentsClient;
  /** Send the signed-in person's verification email again (the trial credits wait for it). */
  onResendVerification?: () => Promise<{ alreadyVerified: boolean }>;
}

const PANEL_WIDTH_KEY = 'oa-jam-artifact-width';
/** Below this window width an open artifact leaves too little for the conversation next to the sidebar. */
const NARROW_WITH_ARTIFACT = 1300;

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

export function GuestThreadView({ info, messages, hasOlder, olderState = 'idle', onLoadOlder, viewer = 'guest', guest = null, nameRequest = null, sendTick, send, retry, cancelQueued, join, cancelName, headerActions, requests, decisions, onDecide, resourceSource = null, removed = false, ownerPanel, topBanner, onPinChange, pinStorageKey, preview = false, agentActions, launcherCommand, onConnectAgent, onInvite, onSignIn, loadCredits, onResendVerification, commentsClient, composerReplacement, account = null, onSignOut, addFromAgent = null }: GuestThreadViewProps) {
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
  const [menuOpen, setMenuOpen] = useState(false);
  // What the session covered sits under the shelf's Knowledge tab; the conversation points there.
  const topics = useMemo(() => jamTopics(messages), [messages]);
  const [shelfShow, setShelfShow] = useState<{ section: string; nonce: number } | null>(null);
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
    ? { name: info.owner.name, seed: humanSeed(info.owner.name), role: t('shareJam.ownerYou') }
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
      amount: formatMicros(left, formatNumber), trial: formatMicros(trial, formatNumber), paid: formatMicros(paid, formatNumber),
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
    setSelection(next);
    if (isOwner) onPinChange?.({ kind: next.kind, id: next.id });
    else setPinClosed(pinStorageKey, false);
  };
  const closeArtifact = () => {
    setSelection(null);
    if (isOwner) onPinChange?.(null);
    else setPinClosed(pinStorageKey, true);
  };
  // ── Room on a desktop: put the sidebar away, and size the artifact panel ──
  const sideKey = `oa-jam-sidebar:${isOwner ? 'owner' : 'guest'}`;
  const [sidebarOpen, setSidebarOpen] = useState(true);
  useEffect(() => { try { if (localStorage.getItem(sideKey) === 'closed') setSidebarOpen(false); } catch { /* ignore */ } }, [sideKey]);
  const autoCollapsed = useRef(false);
  const setSidebarShown = useCallback((open: boolean) => {
    autoCollapsed.current = false;
    setSidebarOpen(open);
    try { localStorage.setItem(sideKey, open ? 'open' : 'closed'); } catch { /* ignore */ }
  }, [sideKey]);
  const panelRef = useRef<HTMLElement>(null);
  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    try { const saved = Number(localStorage.getItem(PANEL_WIDTH_KEY)); if (saved >= 320) setPanelWidth(saved); } catch { /* ignore */ }
  }, []);
  const widthRef = useRef<number | null>(null);
  widthRef.current = panelWidth;
  const resizePanel = useCallback((pointerX: number) => {
    const panel = panelRef.current;
    const row = panel?.parentElement;
    if (!panel || !row) return;
    const box = row.getBoundingClientRect();
    // Neither side narrower than it can be used at.
    setPanelWidth(Math.round(Math.min(Math.max(box.right - pointerX, 320), Math.max(320, box.width - 360))));
  }, []);
  const storePanelWidth = useCallback(() => {
    try { if (widthRef.current) localStorage.setItem(PANEL_WIDTH_KEY, String(widthRef.current)); } catch { /* ignore */ }
  }, []);

  // An artifact opened in a narrow window: put the sidebar away for it, and bring it back when the artifact closes.
  const artifactOpen = !!openSelection && wide;
  useEffect(() => {
    if (artifactOpen && sidebarOpen && window.innerWidth < NARROW_WITH_ARTIFACT) { autoCollapsed.current = true; setSidebarOpen(false); }
    else if (!artifactOpen && autoCollapsed.current) { autoCollapsed.current = false; setSidebarOpen(true); }
  }, [artifactOpen]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const appliedPin = useRef<string | null>(null);
  const seenLead = useRef<string | null>(null);
  useEffect(() => {
    if (!resourceSource || !wide || appliedPin.current === pinKey) return;
    if (!pinKey) { appliedPin.current = pinKey; return; }
    if (!pinnedSelection) return; // wait for the shelf to know it
    const first = appliedPin.current === null;
    appliedPin.current = pinKey;
    if (!ownerPin) {
      const firstSight = seenLead.current === null;
      seenLead.current = leadKey;
      // An owner's page stays as they left it (what they open is what guests are shown),
      // except in a fork: its owner came for the artifact they were just looking at.
      if (isOwner && !info.forkedFrom) return;
      if (!firstSight) setSelection(pinnedSelection);   // the agent made a newer one
      else if (isOwner || !pinClosed(pinStorageKey)) setSelection((prev) => prev ?? pinnedSelection);
      return;
    }
    seenLead.current = leadKey;
    if (isOwner) { if (first) setSelection((prev) => prev ?? pinnedSelection); return; }
    if (pinClosed(pinStorageKey)) return;
    setSelection(pinnedSelection);
  }, [pinKey, pinnedSelection?.id, wide, resourceSource]); // eslint-disable-line react-hooks/exhaustive-deps
  // On a phone the artifact would cover the conversation, so a strip offers it.
  const showPinBanner = (!isOwner || (!ownerPin && !!info.forkedFrom)) && !wide && !!pinnedSelection && selectionKey(openSelection) !== pinKey;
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
        onClick: () => inviteCopy.copyToClipboard(info.publicUrl || info.url || `${window.location.origin}${window.location.pathname}`) };
  const addAgentLabel = isOwner ? t('jamAgents.addAnAgent') : t('jamAgents.bringYourAgent');
  const [addOpen, setAddOpen] = useState(false);
  const addAction: InviteAction | null = addFromAgent && !preview ? { label: t('jamAdd.button'), onClick: () => setAddOpen(true) } : null;

  const sidebar = (<>
    <ShareSidebar
      workspaceName={info.workspace.name}
      ownerName={info.owner.name}
      viewerIsOwner={isOwner}
      subtitle={isOwner ? t('shareJam.yourShare') : t('guestThread.guestWorkspace')}
      title={title}
      agents={info.agents}
      people={people}
      identity={identity}
      account={account}
      accountCredits={accountCredits}
      onResendVerification={onResendVerification}
      onSignOut={onSignOut}
      expiresAt={isOwner ? undefined : info.expiresAt}
      ownerPanel={ownerPanel}
      agentActions={agentActions}
      invite={invite}
      addFromAgent={addAction}
      addAgentLabel={addAgentLabel}
      notice={isOwner ? t('shareJam.ownerNotice') : removed ? t('guestThread.removedNotice') : info.published && !guest ? t('jamFork.publicNotice') : info.canPost ? t('guestThread.guestNotice') : t('guestThread.readOnlyNotice')}
    />
    {addFromAgent && !preview && <AddFromAgentDialog open={addOpen} onOpenChange={setAddOpen} action={addFromAgent} />}
  </>
  );

  return (
    <InlineImagesContext.Provider value={inlineImages}>
    <JamAvatarsContext.Provider value={avatars}>
    <SidebarProvider
      // Desktop: the sidebar can be put away (the header button, or the sidebar shortcut) so the
      // conversation and an open artifact share the width. Remembered per browser and per side.
      open={sidebarOpen}
      onOpenChange={setSidebarShown}
      className="h-dvh min-h-0 bg-background lg:bg-sidebar"
      // A little wider with the owner's sharing block, so its lines read in full.
      style={{ '--sidebar-width': ownerPanel ? '17rem' : '15rem' } as React.CSSProperties}
    >
      {sidebarOpen && (
        <Sidebar collapsible="none" className="hidden h-full shrink-0 lg:flex" aria-label={info.workspace.name} data-jam-sidebar="">
          {sidebar}
        </Sidebar>
      )}

      <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col lg:py-2 lg:pe-2', !sidebarOpen && 'lg:ps-2')}>
        {/* Phone: the workspace's mobile top bar — menu, logo, workspace name. */}
        <div className="flex shrink-0 items-center gap-2 border-b bg-background/95 px-3 pt-[env(safe-area-inset-top)] backdrop-blur-sm lg:hidden" data-share-mobile-bar="">
          <div className="flex h-14 min-w-0 flex-1 items-center gap-2">
            <Button variant="ghost" size="icon-sm" className="shrink-0" onClick={() => setMenuOpen(true)} aria-label={t('guestThread.detailsTitle')}>
              <Menu />
            </Button>
            <Logo size={24} />
            <span className="min-w-0 truncate text-sm font-medium">{info.workspace.name}</span>
          </div>
          {identity && <PersonAvatar seed={identity.seed} name={identity.name} className="size-8" />}
        </div>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background lg:rounded-xl lg:border">
          <header className="flex h-12 min-w-0 shrink-0 items-center gap-1 border-b px-2 sm:gap-1.5 sm:px-4">
            <div className="flex w-0 flex-1 items-center gap-1">
              <WithTooltip label={t(sidebarOpen ? 'jamShelf.hideSidebar' : 'jamShelf.showSidebar')}>
                <Button variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground max-lg:hidden" aria-expanded={sidebarOpen}
                  aria-label={t(sidebarOpen ? 'jamShelf.hideSidebar' : 'jamShelf.showSidebar')} onClick={() => setSidebarShown(!sidebarOpen)} data-jam-sidebar-toggle={sidebarOpen ? 'open' : 'closed'}>
                  <PanelLeft />
                </Button>
              </WithTooltip>
              <h1 className="font-heading min-w-0 truncate px-1 text-base font-medium text-foreground" title={title}>{title}</h1>
              <ThreadCounters agents={info.agents} people={people} ownerName={info.owner.name} viewerIsOwner={isOwner} invite={invite}
                addAgent={agentActions?.canAdd ? { label: addAgentLabel, onClick: agentActions.onAdd } : null} />
              {info.published && (
                <Badge variant="secondary" className="hidden shrink-0 gap-1 sm:inline-flex" data-jam-public-badge="">
                  <Globe aria-hidden="true" />{t('jamFork.public')}
                </Badge>
              )}
              {info.published && info.live && <LiveBadge live={info.live} />}
              {info.published && !isOwner && (info.ownerProfileUrl
                ? <a href={info.ownerProfileUrl} target="_blank" rel="noreferrer" className="hidden shrink-0 truncate text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline md:inline" data-jam-owner-profile="">{t('jamFork.byOwner', { owner: info.owner.name })}</a>
                : <span className="hidden shrink-0 truncate text-sm text-muted-foreground md:inline">{t('jamFork.byOwner', { owner: info.owner.name })}</span>)}
              {info.access === 'invited' && (
                <Badge variant="secondary" className="hidden shrink-0 gap-1 sm:inline-flex" data-invite-only-badge="">
                  <Lock aria-hidden="true" />{t('guestThread.inviteOnlyBadge')}
                </Badge>
              )}
            </div>
            {headerActions && (
              <div role="toolbar" aria-label={title} className="ml-auto flex shrink-0 items-center gap-1">
                {headerActions}
              </div>
            )}
          </header>

          <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {topBanner}
          {showPinBanner && pinnedSelection && (
            <Alert role="status" className={cn(BANNER_STRIP, 'bg-primary/5')} data-pin-banner="">
              <PanelRight />
              <AlertDescription className="flex min-w-0 items-center gap-2 text-xs">
                <span className="min-w-0 flex-1 truncate">{t(ownerPin ? 'guestThread.ownerShowing' : 'guestThread.mainArtifact', { owner: info.owner.name, name: pinnedSelection.kind === 'file' ? pinnedSelection.name : pinnedSelection.title })}</span>
                <Button size="xs" variant={ownerPin ? 'outline' : 'default'} onClick={() => openArtifact(pinnedSelection)} data-pin-banner-open="">{t('guestThread.ownerShowingOpen')}</Button>
              </AlertDescription>
            </Alert>
          )}
          {statusAgent && <AgentStatusBanner agent={statusAgent} ownerName={info.owner.name} isOwner={isOwner} canPost={info.canPost && !removed} publicReadOnly={!isOwner && !!info.published && !guest} guestsCanPost={guestsCanPost} needsApproval={needsApproval} asksOff={asksOff} launcherCommand={isOwner ? launcherCommand : undefined} onConnectAgent={isOwner ? onConnectAgent : undefined} className={statusFolds ? 'max-sm:hidden' : undefined} />}
          {waiting && onDecide && (
            <GuestRequestsBanner
              requests={waiting}
              onDecide={onDecide}
              lead={statusFolds && offline && statusAgent ? `${agentDisplayName(statusAgent)} · ${t('guestThread.offline')}` : null}
            />
          )}

          {resourceSource && (
            <ShareResourceShelf resources={resources} agents={info.agents} source={resourceSource} selected={openSelection} defaultCollapsed={!wide} topics={topics} show={shelfShow}
              onOpen={(next) => (selectionKey(openSelection) === selectionKey(next) ? closeArtifact() : openArtifact(next))} />
          )}

          <GuestMessageList
            topics={topics}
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

          {/* Same reading width as the workspace's composer at its widest. */}
          <div className="mx-auto w-full max-w-6xl shrink-0 px-3 pt-1 pb-[max(0.5rem,env(safe-area-inset-bottom))] lg:px-5 lg:pb-3">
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
              {askingCopy && loadCredits && statusAgent && <CopyCreditsLine agent={agentDisplayName(statusAgent)} state={credits} inAccountRow={!!account && !!accountCredits && accountCredits.level !== 'free'} onSignIn={signInKeepingDraft} onResendVerification={onResendVerification} />}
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
              </>
            ) : (
              <Alert role="note" className="bg-muted/40">
                <AlertDescription>{t('guestThread.readOnlyNotice')}</AlertDescription>
              </Alert>
            )}
          </div>
          </div>
          {/* Desktop: the artifact beside the conversation, as the workspace's preview panel. */}
          {resourceSource && openSelection && wide && (
            <aside className={cn('relative flex min-w-80 shrink-0 flex-col border-l', panelWidth === null && (info.published && !isOwner ? 'w-[min(60%,1100px)]' : 'w-[min(46%,720px)]'))} style={panelWidth === null ? undefined : { width: panelWidth }}
              aria-label={t('artifactPanel.title')} data-share-artifact-panel="" ref={panelRef}>
              {/* Drag the edge to give the artifact more or less room; double-click goes back to the usual width. */}
              <div role="separator" aria-orientation="vertical" aria-label={t('jamShelf.resizePanel')} tabIndex={0} title={t('jamShelf.resizePanel')}
                className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none outline-none hover:bg-primary/20 focus-visible:bg-primary/30 data-[dragging=true]:bg-primary/30"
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
              <ShareArtifactViewer source={resourceSource} selection={openSelection} onClose={closeArtifact} comments={commentsSetup}
                {...(isOwner && onPinChange ? { guestsSee: guestsSeeOpen, onGuestsSeeChange: (see: boolean) => onPinChange(see ? { kind: openSelection.kind, id: openSelection.id } : 'none') } : {})} />
            </aside>
          )}
          </div>
        </main>
      </div>

      {/* Phone: the artifact in a sheet over the conversation. */}
      {resourceSource && !wide && (
        <Sheet open={!!openSelection} onOpenChange={(open) => { if (!open) closeArtifact(); }}>
          <SheetContent side="bottom" showCloseButton={false} className="h-[88dvh] gap-0 rounded-t-xl p-0 pb-[env(safe-area-inset-bottom)] data-[side=bottom]:h-[88dvh]">
            <SheetHeader className="sr-only">
              <SheetTitle>{openSelection ? (openSelection.kind === 'file' ? openSelection.name : openSelection.title) : t('artifactPanel.title')}</SheetTitle>
              <SheetDescription>{t('artifactPanel.title')}</SheetDescription>
            </SheetHeader>
            {openSelection && <ShareArtifactViewer source={resourceSource} selection={openSelection} onClose={closeArtifact} comments={commentsSetup}
                {...(isOwner && onPinChange ? { guestsSee: guestsSeeOpen, onGuestsSeeChange: (see: boolean) => onPinChange(see ? { kind: openSelection.kind, id: openSelection.id } : 'none') } : {})} />}
          </SheetContent>
        </Sheet>
      )}

      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" showCloseButton={false} className="w-70 gap-0 bg-sidebar p-0 pt-[env(safe-area-inset-top)] text-sidebar-foreground">
          <SheetHeader className="sr-only">
            <SheetTitle>{t('guestThread.detailsTitle')}</SheetTitle>
            <SheetDescription>{info.workspace.name} / {title}</SheetDescription>
          </SheetHeader>
          <SheetBody className="flex min-h-0 flex-1 flex-col p-0">{sidebar}</SheetBody>
        </SheetContent>
      </Sheet>

      {!isOwner && cancelName && (
        <GuestNameDialog open={!!nameRequest} reason={nameRequest?.reason ?? null} onJoin={handleJoin} onCancel={cancelName} onSignIn={signInKeepingDraft} freeCredits={info.agents.some(isCloudCopy)} />
      )}
    </SidebarProvider>
    </JamAvatarsContext.Provider>
    </InlineImagesContext.Provider>
  );
}

/** A jam's pages carry the Jam mark (the OpenAgents ring with a violet segment). */
function Logo({ size }: { size: number }) {
  return <JamMark size={size} />;
}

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

function ShareSidebar({ workspaceName, ownerName, viewerIsOwner, subtitle, title, agents, people, identity, account, accountCredits, onResendVerification, onSignOut, expiresAt, notice, ownerPanel, agentActions, invite, addAgentLabel, addFromAgent = null }: {
  workspaceName: string;
  ownerName: string;
  viewerIsOwner: boolean;
  subtitle: string;
  title: string;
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
  /** Owner page: the owner's panel, above the thread. */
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
    <div className="flex h-full min-h-0 w-full flex-col" data-share-sidebar="">
      <SidebarHeader className="px-1.5 pt-3 pb-0">
        <div className="flex h-8 w-full items-center gap-2 p-1.5">
          <Logo size={20} />
          <span className="min-w-0 flex-1 truncate text-base font-semibold" title={workspaceName}>{workspaceName}</span>
        </div>
        <p className="truncate px-2 text-xs text-muted-foreground">{subtitle}</p>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup className="px-1.5">
          <SidebarGroupLabel className="px-2">{t('guestThread.threads')}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              <SidebarMenuItem>
                <SidebarMenuButton asChild isActive className="cursor-default">
                  <div aria-current="page">
                    <MessageSquare />
                    <span className="truncate">{title}</span>
                  </div>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <div className="px-3"><Separator /></div>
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
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <div className="px-3"><Separator /></div>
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
                        <span className="truncate">{person.name}</span>
                        {person.isSelf && <span className="shrink-0 text-xs text-muted-foreground">({t('guestThread.you')})</span>}
                      </span>
                      {person.role !== 'member' && (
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
      </SidebarContent>

      <SidebarFooter className="gap-1 px-1.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {/* Owner page: the sharing settings, at hand above who you are. */}
        {ownerPanel && <div className="px-1.5 pb-1" data-owner-panel-slot="">{ownerPanel}</div>}
        <p className="px-2 text-xs text-muted-foreground lg:hidden" data-share-notice="">{notice}</p>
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
    </div>
  );
}

// ── Header ──

/** The workspace thread header's people / agents counters, each opening its list. */
function ThreadCounters({ agents, people, ownerName, viewerIsOwner, invite, addAgent }: { agents: GuestThreadAgent[]; people: ThreadPerson[]; ownerName: string; viewerIsOwner: boolean; invite: InviteAction | null; addAgent: { label: string; onClick: () => void } | null }) {
  const t = useT();
  const availabilityOf = useAgentAvailability();
  const placeOf = useAgentPlace();
  // Phones: the menu lists people and agents; the title gets the room.
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 max-sm:hidden" data-thread-counters="">
      <Popover>
        <WithTooltip label={t('header.viewPeople', { count: people.length })}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" className={ROSTER_TRIGGER} aria-label={t('header.viewPeople', { count: people.length })}>
              <Users aria-hidden="true" />
              <span>{people.length}</span>
            </Button>
          </PopoverTrigger>
        </WithTooltip>
        <PopoverContent align="start" aria-label={t('header.threadPeople')}>
          <RosterList
            title={t('header.threadPeople')}
            empty={t('header.noThreadPeople')}
            items={people.map((person) => ({
              key: person.key,
              media: <PersonAvatar seed={person.avatarSeed} name={person.name} />,
              title: person.isSelf ? `${person.name} (${t('guestThread.you')})` : person.name,
              description: person.role === 'owner' ? t('guestThread.ownerBadge') : person.role === 'guest' ? t('guestThread.guestBadge') : undefined,
            }))}
            add={invite ? { label: invite.label, icon: <UserPlus />, onClick: invite.onClick } : null}
          />
        </PopoverContent>
      </Popover>
      <Popover>
        <WithTooltip label={t('header.viewAgents', { count: agents.length })}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" className={ROSTER_TRIGGER} aria-label={t('header.viewAgents', { count: agents.length })}>
              <Bot aria-hidden="true" />
              <span>{agents.length}</span>
            </Button>
          </PopoverTrigger>
        </WithTooltip>
        <PopoverContent align="start" aria-label={t('header.threadAgents')}>
          <RosterList
            title={t('header.threadAgents')}
            empty={t('header.noThreadAgents')}
            items={agents.map((agent) => ({
              key: agent.name,
              media: <AgentAvatar name={agent.name} size={28} showStatus status={agent.online ? 'online' : 'offline'} />,
              title: agentDisplayName(agent),
              // The name is the handle; the runtime ("Claude Code") is the secondary label.
              description: [agent.broughtBy ? t('jamAgents.broughtBy', { name: agent.broughtBy }) : null, placeOf(agent, ownerName, viewerIsOwner).label, isCloudAgent(agent) ? null : agentTypeLabel(agent.type), availabilityOf(agent)].filter(Boolean).join(' · '),
            }))}
            add={addAgent ? { label: addAgent.label, icon: <Plus />, onClick: addAgent.onClick } : null}
          />
        </PopoverContent>
      </Popover>
    </span>
  );
}

/**
 * Where the agent runs and what this viewer can do, as a workspace thread
 * banner: a quiet strip while all is well, a warning when the agent can't answer.
 */
function AgentStatusBanner({ agent, ownerName, isOwner, canPost, publicReadOnly = false, guestsCanPost, needsApproval, asksOff, launcherCommand, onConnectAgent, className }: { onConnectAgent?: () => void; /** A published jam, for someone who isn't in it: they read, and fork to ask. */ publicReadOnly?: boolean; agent: GuestThreadAgent; ownerName: string; isOwner: boolean; canPost: boolean; guestsCanPost: boolean; needsApproval: boolean; asksOff: boolean; launcherCommand?: string; className?: string }) {
  const t = useT();
  const params = { agent: agentDisplayName(agent), owner: ownerName };
  // A cloud copy has no computer or launcher: it is ready, being set up, failed or switched off.
  const copy = isCloudCopy(agent) ? copyState(agent) : null;
  // Right after the jam is created the agent hasn't arrived yet: that is "connecting", not a problem.
  const connecting = !copy && !agent.online && !!agent.connecting;
  const warning = copy ? copy !== 'ready' : !connecting && (!agent.online || agent.acceptsGuests === false);
  const status = copy
    ? copy === 'ready' ? t('jamCopy.bannerReady', params)
      : copy === 'setting_up' ? t('jamCopy.bannerSettingUp', params)
      : copy === 'failed' ? t(isOwner ? 'jamCopy.bannerFailedOwner' : 'jamCopy.bannerFailedGuest', params)
      : t(isOwner ? 'jamCopy.bannerOffOwner' : 'jamCopy.bannerOffGuest', params)
    : connecting ? t(isOwner ? 'shareJam.connectingNotice' : 'guestThread.connectingNotice', params)
    : isOwner
    ? !agent.online ? t('shareJam.offlineNotice', params) : agent.acceptsGuests === false ? t(agent.type === 'opencode' ? 'shareJam.noGuestRunsOpenCode' : 'shareJam.noGuestRuns', params) : t('shareJam.runsOn', params)
    : !agent.online ? t('guestThread.offlineNotice', params) : agent.acceptsGuests === false ? t('guestThread.noGuestRuns', params) : t('guestThread.runsOn', params);
  const notice = isOwner
    ? (!guestsCanPost ? t('shareJam.ownerReadOnlyNotice') : asksOff ? t('shareJam.ownerAgentOffNotice', params) : needsApproval ? t('shareJam.ownerApprovalNotice') : t('shareJam.ownerNotice'))
    : publicReadOnly ? t('jamFork.publicNotice') : !canPost ? null : asksOff ? t('guestThread.agentOffNotice', params) : needsApproval ? t('guestThread.approvalNotice', params) : t('guestThread.guestNotice');
  // On a phone the rule for guests' requests (it changes what a message does) wins the one line.
  const approvalFirst = (needsApproval || asksOff || (isOwner && !guestsCanPost)) && !warning && !!notice;
  return (
    <Alert
      role="status"
      data-agent-status={warning ? 'warning' : connecting ? 'connecting' : 'ok'}
      data-copy-state={copy ?? undefined}
      className={cn(BANNER_STRIP, warning ? 'border-warning/30 bg-warning/10 text-warning' : 'bg-muted/30 text-muted-foreground', className)}
    >
      {warning ? <AlertTriangle /> : connecting ? <Spinner /> : copy ? <Cloud /> : <Laptop />}
      <AlertDescription className={cn('flex flex-wrap items-center gap-x-1.5 text-xs', warning ? 'text-warning' : 'text-muted-foreground')}>
        {/* On a phone the strip stays one line: the approval rule when all is
            well (it changes what a request does), else the agent's state; the
            sidebar sheet repeats the notice. */}
        <span className={cn('font-medium', !warning && 'text-foreground/80', approvalFirst && 'max-sm:hidden')}>{status}</span>
        {notice && <><span aria-hidden="true" className="hidden sm:inline">·</span><span className={approvalFirst ? undefined : 'hidden sm:inline'}>{notice}</span></>}
        {onConnectAgent && !agent.online && !connecting && !isCloudAgent(agent) && (
          <Button variant="link" size="xs" className="h-auto px-0 text-xs font-medium text-current underline underline-offset-2" onClick={onConnectAgent} data-connect-agent-open="">{t('jamConnect.connectAgent')}</Button>
        )}
        {launcherCommand && !agent.online && !connecting && !isCloudAgent(agent) && <StartAgentHelp command={startAgentCommand(launcherCommand, agent.name)} />}
      </AlertDescription>
    </Alert>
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

function GuestMessageList({ info, messages, hasOlder, olderState, onLoadOlder, agents, agentNames, agentLabels, viewer, sendTick, onRetry, decisions, onDecide, attachmentSource, fileRefs, humanNames, selfName, topics = NO_TOPIC_LIST }: {
  /** The session's topics, when they are shown under the shelf's Knowledge tab instead of in the conversation. */
  topics?: JamTopicSummary[];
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
        {/* What the owner's session covered opens the conversation: each topic's title and its content. */}
        {topics.length > 0 && (
          <section aria-label={t('jamShelf.topicsFrom', { owner: info.owner.name })} className="mb-4 mt-2 overflow-hidden rounded-2xl border bg-card" data-jam-topic-blocks="">
            <header className="flex items-center gap-2 border-b bg-muted/40 px-4 py-2.5 text-xs">
              <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <h2 className="min-w-0 flex-1 truncate font-medium">{t('jamShelf.topicsFrom', { owner: info.owner.name })}</h2>
              <span className="shrink-0 tabular-nums text-muted-foreground">{t('jamSetup.summaryTopics', { count: topics.length })}</span>
            </header>
            <ol className="divide-y">
              {topics.map((topic, index) => (
                <li key={topic.id} id={`jam-topic-${topic.id}`} className="grid scroll-mt-4 grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 px-4 py-3.5" data-jam-topic-block={topic.id}>
                  <span className="mt-px grid size-6 place-items-center rounded-full bg-muted text-xs font-medium tabular-nums text-muted-foreground" aria-hidden="true">{index + 1}</span>
                  <article className="min-w-0 max-w-3xl">
                    <h3 className="break-words text-[15px] font-semibold leading-6 tracking-tight">{topic.title}</h3>
                    {topic.addedBy && <p className="text-xs text-muted-foreground" data-jam-topic-added-by="">{t('jamAdd.addedBy', { name: topic.addedBy })}</p>}
                    <Clamped lines={5} className="mt-1 break-words text-sm leading-relaxed text-foreground/80">
                      <MarkdownContent content={topic.summary} agentNames={agentNames} agentLabels={agentLabels} textOnlyImages fileRefs={fileRefs} />
                    </Clamped>
                  </article>
                </li>
              ))}
            </ol>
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
        {opening.map((m) => row(m, false))}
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
