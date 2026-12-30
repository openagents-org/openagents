'use client';

import { useHiddenThreads } from './hidden-threads';
import { pullMutedThreads, useMutedThreads } from '@/lib/muted-threads';
import { isRoutineSession, isIssueWorkSession } from '@/lib/conversation-list';

import React, { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMe } from '@/hooks/use-me';
import { ApiError, workspaceApi } from './api';
import { StopRequestTracker, confirmsStop } from './stop-requests';
import { useOpenAgentsAuth } from './openagents-auth-context';
import { generateUserId, getStoredIdentity, storeIdentity } from './identity';
import { networkAgentToWorkspaceAgent, networkChannelToSession } from './types';
import { workLooksStale } from './stale-work';
import { desktopHost, requestedDesktopThread } from './desktop-host';
import { requestedResource } from './resource-link';
import { isOpaqueThreadId, requestedThreadId, resolveThreadLink } from './thread-link';
import { toast } from 'sonner';
import { useT } from './i18n';
import { newDesktopAgentReply } from './desktop-agent-reply';
import { useUploadQueue } from '@/hooks/use-upload-queue';
import { dmCounterpart, dmStopTargetAgentName, isMyAddress, myAddress } from './dm';
import { dmUnreadCounts } from './dm-unread';
import { threadOnScreen, threadUnreadState } from './thread-unread';
import { adoptRemoteMarkers, queueRead } from './read-state';
import { unreadCutoffMs } from './unread-window';
import { useDiscoveryPolling } from '@/hooks/use-discovery-polling';
import { LiveStream, type LiveState } from '@/lib/live-stream';
import { LiveStreamContext } from '@/lib/live-stream-context';
import { forgetWorkspaceSnapshot, readWorkspaceSnapshot, snapshotKey, writeWorkspaceSnapshot, type WorkspaceSnapshot } from './workspace-snapshot';
import { groupSignals, withoutLocallyRead, type UnreadSignals } from './signals';
import type { PendingUpload } from '@/hooks/use-upload-queue';
import type { ApprovalRequest, BrowserPersistentContext, BrowserTab, BrowserTabLimits, DMConversation, KanbanTask, Workflow, WorkflowStep, KnowledgeEntry, NotificationItem, OnlineUser, RoutineDraft, RoutineItem, TodoItem, TrashEntry, Workspace, WorkspaceAgent, WorkspaceFile, WorkspaceFileStorage, WorkspaceIdentity, WorkspaceSession } from './types';

/** Background polls refetch lists that rarely change. A new-but-equal array
 *  re-renders every consumer of this (unmemoized) context, hidden views
 *  included, so an unchanged result keeps the array already in state. */
export function keepIfSame<T>(prev: T, next: T): T {
  if (prev === next) return prev;
  try {
    return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
  } catch {
    return next;
  }
}

/** How often the discovery poll re-lists every file. */
const FILES_POLL_INTERVAL_MS = 30_000;
import type { ChannelVisibility } from './types'; // v1.1 M1
import type { ArtifactVisibility } from './types'; // permission model v1.1

function useWorkspaceIdentity() {
  const { user } = useOpenAgentsAuth();
  const [localIdentity, setLocalIdentity] = useState<WorkspaceIdentity>(() => {
    const stored = typeof window !== 'undefined' ? getStoredIdentity() : null;
    const id = stored?.id || (typeof window !== 'undefined' ? generateUserId() : '');
    return { id, name: stored?.name || '', isAuthenticated: false };
  });

  useEffect(() => {
    if (!user && localIdentity.id && localIdentity.name) {
      storeIdentity(localIdentity.id, localIdentity.name);
    }
  }, [user, localIdentity.id, localIdentity.name]);

  const setUserName = useCallback((name: string) => {
    setLocalIdentity((prev) => {
      const id = prev.id || generateUserId();
      storeIdentity(id, name);
      return { id, name, isAuthenticated: false };
    });
  }, []);

  if (user) {
    const name = (user.displayName || user.email || '').trim();
    return {
      currentUser: { id: user.email || name, name, isAuthenticated: true } as WorkspaceIdentity,
      setUserName: () => {},
    };
  }

  return { currentUser: localIdentity, setUserName };
}

/**
 * A folder mutation that the server hasn't confirmed yet.
 *
 * Folders exist only as a path prefix on `filename`, so creating, renaming or
 * deleting one rewrites a batch of file rows server-side and takes a round trip
 * to come back. Projecting the pending op over the last server list is what
 * lets the tree move on click instead of a second later — and projecting it,
 * rather than patching `files` once, is what survives the background poll
 * landing mid-flight with the old tree still in it.
 */
type FolderOp =
  | { kind: 'create'; path: string }
  | { kind: 'rename'; path: string; newPath: string }
  | { kind: 'delete'; path: string };

/** The same op with the handle used to retire it once it lands. */
type PendingFolderOp = FolderOp & { id: number };

export type FolderOpKind = FolderOp['kind'];

/** Marker file the backend writes so an empty folder still has a path prefix. */
const FOLDER_KEEP = '.keep';

const isUnderFolder = (filename: string, path: string) => filename.startsWith(`${path}/`);

/** The file list as it will look once the pending folder ops land. */
function applyFolderOps(files: WorkspaceFile[], ops: PendingFolderOp[]): WorkspaceFile[] {
  if (ops.length === 0) return files;

  return ops.reduce((current, op) => {
    if (op.kind === 'delete') {
      return current.filter((f) => !isUnderFolder(f.filename, op.path));
    }
    if (op.kind === 'rename') {
      return current.map((f) =>
        isUnderFolder(f.filename, op.path)
          ? { ...f, filename: `${op.newPath}${f.filename.slice(op.path.length)}` }
          : f,
      );
    }
    // Create: once the refetch brings the real `.keep` row in, the stand-in
    // would double the folder's contents, so it only fills a gap.
    if (current.some((f) => isUnderFolder(f.filename, op.path))) return current;
    return [
      ...current,
      {
        id: `pending-folder:${op.path}`,
        filename: `${op.path}/${FOLDER_KEEP}`,
        contentType: 'application/x-directory',
        size: 0,
        uploadedBy: '',
        channelName: null,
        status: 'active',
        createdAt: null,
        owner: null,
        ownerLabel: null,
        visibility: null,
        effectiveVisibility: null,
        canManage: false,
      },
    ];
  }, files);
}

/** When a thread last saw activity, tolerating a missing backend timestamp. */
function sessionActivityAt(s: WorkspaceSession): number {
  if (s.lastEventAt) return s.lastEventAt;
  return s.createdAt ? new Date(s.createdAt).getTime() : 0;
}

interface LastMessageInfo {
  content: string;
  senderName: string;
  isStatus?: boolean;
  /** Sender is an agent. Only an agent's message can confirm a stop. */
  isAgent?: boolean;
  /** When the message was sent (unix ms), to tell a stale progress update. */
  at?: number;
}

interface WorkspaceContextValue {
  workspace: Workspace | null;
  token: string;
  agents: WorkspaceAgent[];
  currentUser: WorkspaceIdentity;
  setUserName: (name: string) => void;
  onlineUsers: OnlineUser[];
  sessions: WorkspaceSession[];
  files: WorkspaceFile[];
  fileStorage: WorkspaceFileStorage | null;
  selectedFileId: string | null;
  selectedKnowledgeId: string | null;
  currentFilePath: string;
  currentSessionId: string | null;
  loading: boolean;
  error: string | null;
  lastMessageBySession: Record<string, LastMessageInfo>;
  activeSessionIds: Set<string>;
  stoppingSessionIds: Set<string>;
  completedSessionIds: Set<string>;
  monitorMode: boolean;
  /** The thread opened full screen on the monitor wall, or null. */
  setMonitorOpenSessionId: (sessionId: string | null) => void;
  /** Switch the threads view between the thread list and the monitor grid (kept per browser). */
  setMonitorMode: (on: boolean) => void;
  acknowledgeCompletion: (sessionId: string) => void;
  agentModes: Record<string, string>;
  updateLastMessage: (sessionId: string, senderName: string, content: string, isStatus?: boolean, isAgent?: boolean, at?: number) => void;
  setSessionActive: (sessionId: string, active: boolean) => void;
  /** The server unarchived this thread because a person wrote in it: show it as active. */
  markSessionUnarchived: (sessionId: string) => void;
  updateAgentMode: (agentName: string, mode: string) => void;
  stopAllAgents: (sessionId?: string) => Promise<void>;
  setCurrentSessionId: (id: string | null, options?: { skipFocus?: boolean }) => void;
  /** Read-and-clear: was the most recent setCurrentSessionId asked to skip auto-focus? */
  consumeSkipFocus: () => boolean;
  setSelectedFileId: (id: string | null) => void;
  setSelectedKnowledgeId: (id: string | null) => void;
  setCurrentFilePath: (path: string) => void;
  /** Fork a thread and open the copy; resolves to the new thread's name. */
  forkSession: (sessionId: string, title?: string, maxMessages?: number) => Promise<string>;
  createSession: (opts?: { title?: string; titleManuallySet?: boolean; master?: string; participants?: string[]; humanParticipants?: string[]; resumeFrom?: string; visibility?: ChannelVisibility; directorEmail?: string; groups?: string[] }) => Promise<WorkspaceSession>;
  /** Request that a thread be opened with an agent as soon as it joins — used
   *  by guided onboarding for the user's first agent. */
  requestFirstThread: (agentName: string, onReady?: () => void) => void;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  updateSession: (sessionId: string, updates: { starred?: boolean; pinned?: boolean; isChannel?: boolean; status?: string }) => Promise<void>;
  /** Save a thread's icon; null goes back to the default one. */
  setSessionIcon: (sessionId: string, icon: string | null) => Promise<void>;
  addParticipant: (sessionId: string, agentName: string) => Promise<void>;
  removeParticipant: (sessionId: string, agentName: string) => Promise<void>;
  setSessionMaster: (sessionId: string, agentName: string) => Promise<void>;
  setSessionOrchestration: (sessionId: string, updates: { mode?: string; responseMode?: 'proactive' | 'passive'; instruction?: string | null; workflowId?: string | null }) => Promise<void>;
  renameWorkspace: (name: string) => Promise<void>;
  refreshWorkspace: () => Promise<void>;
  workspaceLoadError: { message: string; status: number | null } | null;
  retryWorkspace: () => void;
  refreshAgents: (opts?: { panels?: boolean }) => Promise<void>;
  refreshFiles: () => Promise<void>;
  /** Queue a batch into `folder` and draw it going up; see {@link PendingUpload}. */
  enqueueUploads: (files: File[], folder: string) => void;
  pendingUploads: PendingUpload[];
  retryUpload: (id: string) => void;
  cancelUpload: (id: string) => void;
  deleteFile: (fileId: string) => Promise<void>;
  createFolder: (path: string) => Promise<void>;
  renameFolder: (path: string, newPath: string) => Promise<void>;
  deleteFolder: (path: string) => Promise<void>;
  /** Folders whose create/rename/delete is still in flight, keyed by the path
   *  the tree is showing for them right now. */
  pendingFolderPaths: Map<string, FolderOpKind>;
  /** What deleting put in the trash — one entry per delete action, newest
   *  first. Lives here rather than in the Trash view because the folder panel
   *  counts it while that view isn't mounted. */
  trashEntries: TrashEntry[];
  refreshTrash: () => Promise<void>;
  /** Put entries back. Resolves with how many files came back and how many had
   *  to be renamed around a name taken since. */
  restoreFromTrash: (trashIds: string[]) => Promise<{ restoredCount: number; renamedCount: number }>;
  /** Destroy entries — bytes included. Not undoable. */
  purgeTrash: (trashIds: string[]) => Promise<void>;
  emptyTrash: () => Promise<void>;
  browserTabs: BrowserTab[];
  /** Per-kind quota from the last tab listing; null until the first load. */
  browserTabLimits: BrowserTabLimits | null;
  selectedBrowserTabId: string | null;
  setSelectedBrowserTabId: (id: string | null) => void;
  /**
   * A permanent tab picked while asleep (no live session). The browser view
   * shows its wake-up state; cleared as soon as a live tab is selected.
   */
  selectedBrowserContextId: string | null;
  setSelectedBrowserContextId: (id: string | null) => void;
  refreshBrowserTabs: () => Promise<void>;
  openBrowserTab: (url?: string, opts?: { persistent?: boolean; name?: string }) => Promise<BrowserTab>;
  closeBrowserTab: (tabId: string) => Promise<void>;
  navigateBrowserTab: (tabId: string, url: string) => Promise<BrowserTab>;
  reconnectBrowserTab: (tabId: string) => Promise<BrowserTab>;
  browserContexts: BrowserPersistentContext[];
  refreshBrowserContexts: () => Promise<void>;
  persistBrowserTab: (tabId: string, name: string) => Promise<BrowserPersistentContext>;
  unpersistBrowserTab: (tabId: string) => Promise<void>;
  deleteBrowserContext: (contextId: string) => Promise<void>;
  openBrowserTabWithContext: (contextId: string, url?: string) => Promise<BrowserTab>;
  dmConversations: DMConversation[];
  refreshDMConversations: () => Promise<void>;
  todos: TodoItem[];
  refreshTodos: () => Promise<void>;
  tasks: KanbanTask[];
  refreshTasks: () => Promise<void>;
  createTask: (input: { issueId?: string; title: string; description?: string; status?: KanbanTask['status']; assignee?: string | null; workflowId?: string | null; knowledgeIds?: string[]; fileIds?: string[] }) => Promise<KanbanTask>;
  updateTask: (id: string, updates: { title?: string; description?: string; status?: KanbanTask['status']; position?: number; assignee?: string | null; workflowId?: string | null; knowledgeIds?: string[]; fileIds?: string[] }) => Promise<void>;
  /** Run a task: kicks off the agent (its stored assignee, or the one passed) and moves it to In Progress. */
  runTask: (id: string, agent?: string) => Promise<KanbanTask>;
  /** Stop a running task: halts the agent and returns the card to Backlog. */
  stopTask: (id: string) => Promise<void>;
  deleteTask: (id: string) => Promise<void>;
  workflows: Workflow[];
  refreshWorkflows: () => Promise<void>;
  createWorkflow: (input: { name: string; description?: string; steps: WorkflowStep[]; maxIterations?: number }) => Promise<Workflow>;
  updateWorkflow: (id: string, updates: { name?: string; description?: string; steps?: WorkflowStep[]; maxIterations?: number }) => Promise<void>;
  deleteWorkflow: (id: string) => Promise<void>;
  routines: RoutineItem[];
  refreshRoutines: () => Promise<void>;
  createRoutine: (params: RoutineDraft) => Promise<void>;
  updateRoutine: (
    routineId: string,
    params: Partial<RoutineDraft> & { status?: 'active' | 'paused' },
  ) => Promise<void>;
  knowledge: KnowledgeEntry[];
  refreshKnowledge: () => Promise<void>;
  createKnowledge: (params: { title: string; content: string; folderPath?: string; description?: string; visibility?: ArtifactVisibility }) => Promise<KnowledgeEntry>;
  updateKnowledge: (entryId: string, params: { title?: string; content?: string; folderPath?: string; description?: string; visibility?: ArtifactVisibility }) => Promise<KnowledgeEntry>;
  deleteKnowledge: (entryId: string) => Promise<void>;
  notifications: NotificationItem[];
  unreadNotificationCount: number;
  /** Threads with activity the user hasn't opened since, or an unread @mention */
  unreadSessionIds: Set<string>;
  unreadThreadCounts: Record<string, number>;
  /** The viewer's DMs (keyed `dm:a,b` as listed) with an unread DM signal or a
   *  last message from the other side newer than the DM's read marker. */
  unreadDmSessionIds: Set<string>;
  unreadDmCounts: Record<string, number>;
  /** Anything unread the Threads view shows (listed threads or DMs) — the
   *  nav item's attention dot. */
  hasUnreadInThreads: boolean;
  /** Threads this person muted: no unread count, sound or notification for them (a mention still shows). */
  mutedThreadIds: ReadonlySet<string>;
  unreadThreadsTotal: number;
  markSessionRead: (sessionId: string) => void;
  refreshNotifications: () => Promise<void>;
  markNotificationRead: (id: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  dismissNotification: (id: string) => Promise<void>;
  notificationSound: boolean;
  setNotificationSound: (enabled: boolean) => void;
  /** Play /notification.wav for new DMs and mentions (default on). */
  signalSound: boolean;
  setSignalSound: (enabled: boolean) => void;
  /** Unread DM / @mention signals (never shown in the inbox), newest poll. */
  signals: NotificationItem[];
  /** False until the first signals poll for this workspace has landed — what
   *  was there on load is baselined, not notified. */
  signalsLoaded: boolean;
  notificationsLoaded: boolean;
  /** The same signals grouped by thread name / `dm:` session id. */
  unreadSignals: UnreadSignals;
  refreshSignals: () => Promise<void>;
  /** Mark a thread's / DM's signals read (optimistic). */
  markChannelSignalsRead: (channel: string) => void;
  /** Approval requests currently waiting on a person (any thread). */
  pendingApprovals: ApprovalRequest[];
  /** agent name → number of its pending requests; drives the amber "waiting" dot. */
  pendingApprovalsByAgent: Record<string, number>;
  refreshApprovals: () => Promise<void>;
  // ── v1.1 M1/M2 ──
  /** Flip a thread between workspace-visible and private. Optimistic; rethrows
   *  (after rolling back) so the caller can toast a 403. */
  setSessionVisibility: (sessionId: string, visibility: ChannelVisibility, directorEmail?: string | null) => Promise<void>;
  /** Open a thread by channel name once discovery knows it (e.g. the one
   *  `POST /agents/{agent}/requests` just created) and switch to it. */
  openSessionByChannel: (channel: string) => Promise<void>;
}

/**
 * How long a Stop waits for the agent to acknowledge before the UI stops
 * believing it. The agent normally answers within a second or two; past this
 * the session is treated as "stop unconfirmed" and the button becomes
 * clickable again rather than staying disabled forever.
 */
const STOP_ACK_TIMEOUT_MS = 12_000;

/** localStorage key (per workspace) for the monitor view choice. */
const MONITOR_MODE_KEY = 'oa.monitorMode';

/** localStorage key for the DM / mention sound (next to `oa_notification_sound`). */
export const SIGNAL_SOUND_KEY = 'oa_signal_sound';

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace must be used within WorkspaceProvider');
  return ctx;
}

/** The person is looking at this window (visible and focused). */
function windowAttentive(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();
}

export function WorkspaceProvider({
  workspaceId,
  token,
  bearerToken,
  children,
}: {
  workspaceId: string;
  token: string;
  bearerToken?: string;
  children: React.ReactNode;
}) {
  const t = useT();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [agents, setAgents] = useState<WorkspaceAgent[]>([]);
  const { currentUser: identityUser, setUserName } = useWorkspaceIdentity();
  // Email/password sign-ins carry no Firebase display name, so the identity
  // falls back to the raw email. Prefer the name the workspace roster holds
  // for this person, so presence and "you" labels read "Sam Okafor", not an
  // address. Anonymous / token-only identities are left as they are.
  const [apiReady, setApiReady] = useState(false);
  const me = useMe(apiReady ? workspaceId : null);
  const currentUser = useMemo<WorkspaceIdentity>(() => {
    const rosterName = (me?.displayName || '').trim();
    if (!identityUser.isAuthenticated || !rosterName) return identityUser;
    if (identityUser.name && identityUser.name !== identityUser.id && !identityUser.name.includes('@')) return identityUser;
    return { ...identityUser, name: rosterName };
  }, [identityUser, me?.displayName]);
  const currentUserRef = useRef(currentUser);
  // Threads this person hid on this device: off the list, so off its unread counts too.
  const { hidden: hiddenThreads } = useHiddenThreads(workspace?.workspaceId || '', currentUser.id);
  // Threads this person muted: kept with their account, so the same on every device.
  const { muted: mutedThreadIds } = useMutedThreads(workspace?.workspaceId || '', currentUser.id);
  useEffect(() => {
    const ws = workspace?.workspaceId || '';
    if (!apiReady || !ws) return;
    void pullMutedThreads(ws, currentUser.id);
    // Another device may have changed the list: look again when this one comes back.
    const onVisible = () => { if (document.visibilityState === 'visible') void pullMutedThreads(ws, currentUser.id); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [apiReady, workspace?.workspaceId, currentUser.id]);
  const listedThread = useCallback((s: WorkspaceSession) => s.status === 'active' && !isRoutineSession(s)
    && !isIssueWorkSession(s) && !s.sessionId.startsWith('task:') && !s.sessionId.startsWith('dm:')
    && !hiddenThreads.has(s.sessionId), [hiddenThreads]);
  currentUserRef.current = currentUser;
  const [onlineUsers, setOnlineUsers] = useState<OnlineUser[]>([]);
  const [sessions, setSessions] = useState<WorkspaceSession[]>([]);
  const [currentSessionId, _setCurrentSessionId] = useState<string | null>(null);
  // Monitor view is each person's own choice of how to look at their threads,
  // kept in this browser. It used to be a workspace setting only an admin
  // could change (under Experimental); that setting is still the starting
  // point for someone who has not chosen yet.
  const monitorKey = workspace?.workspaceId ? `${MONITOR_MODE_KEY}:${workspace.workspaceId}` : null;
  const [monitorChoice, setMonitorChoice] = useState<boolean | null>(null);
  useEffect(() => {
    if (!monitorKey) { setMonitorChoice(null); return; }
    let stored: string | null = null;
    try { stored = localStorage.getItem(monitorKey); } catch { /* storage unavailable */ }
    setMonitorChoice(stored === null ? null : stored === '1');
  }, [monitorKey]);
  const monitorMode = monitorChoice ?? !!(workspace?.settings?.monitorMode);
  const setMonitorMode = useCallback((on: boolean) => {
    setMonitorChoice(on);
    if (!monitorKey) return;
    try { localStorage.setItem(monitorKey, on ? '1' : '0'); } catch { /* storage unavailable */ }
  }, [monitorKey]);

  // The thread on screen. On the monitor wall that is the tile opened full
  // screen, or none: the selected thread stays selected behind the wall, and
  // treating it as open kept it read, so its finished replies never showed.
  const [monitorOpenSessionId, setMonitorOpenSessionId] = useState<string | null>(null);
  const viewedSessionId = threadOnScreen(monitorMode, monitorOpenSessionId, currentSessionId);
  const viewedSessionIdRef = useRef(viewedSessionId);
  viewedSessionIdRef.current = viewedSessionId;


  // ── Thread read state ──
  // A thread is unread when it has messages newer than the last time the user
  // had it open. The signed-in person's markers are stored on the server and
  // shared by all their devices; this local copy (keyed per workspace) is the
  // per-device cache, and also the baseline for threads never read anywhere.
  const readKey = `oa-read-${workspaceId}`;
  const [lastReadBySession, setLastReadBySession] = useState<Record<string, number>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      return JSON.parse(localStorage.getItem(`oa-read-${workspaceId}`) || '{}');
    } catch {
      return {};
    }
  });
  const lastReadRef = useRef(lastReadBySession);
  lastReadRef.current = lastReadBySession;

  const persistRead = useCallback((next: Record<string, number>) => {
    // Updated eagerly so back-to-back merges (discovery, then DMs) build on
    // each other instead of the last render's markers.
    lastReadRef.current = next;
    setLastReadBySession(next);
    try {
      localStorage.setItem(readKey, JSON.stringify(next));
    } catch { /* storage full */ }
  }, [readKey]);

  // Reads (never baselines) are reported for the signed-in person, so their
  // other devices clear the same badge. Batched briefly: opening a thread and
  // its first streamed messages become one request. The server keeps the
  // newest marker and clamps future times to its own clock.
  const pendingReadsRef = useRef<Record<string, number>>({});
  const readFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canReportReads = !!identityUser.isAuthenticated;
  const reportRead = useCallback((sessionId: string, at: number) => {
    if (!canReportReads) return;
    pendingReadsRef.current = queueRead(pendingReadsRef.current, sessionId, at);
    if (readFlushTimerRef.current) return;
    readFlushTimerRef.current = setTimeout(() => {
      readFlushTimerRef.current = null;
      const batch = pendingReadsRef.current;
      pendingReadsRef.current = {};
      if (Object.keys(batch).length === 0 || !workspaceApi.isConfigured()) return;
      workspaceApi.markRead(batch).catch(() => {
        // Keep them for the next read rather than dropping them.
        for (const [id, readAt] of Object.entries(batch)) pendingReadsRef.current = queueRead(pendingReadsRef.current, id, readAt);
      });
    }, 1_000);
  }, [canReportReads]);
  useEffect(() => () => {
    // Never send one workspace's pending reads to another.
    if (readFlushTimerRef.current) clearTimeout(readFlushTimerRef.current);
    readFlushTimerRef.current = null;
    pendingReadsRef.current = {};
  }, [workspaceId]);

  const markSessionRead = useCallback((sessionId: string) => {
    const now = Date.now();
    persistRead({ ...lastReadRef.current, [sessionId]: now });
    reportRead(sessionId, now);
  }, [persistRead, reportRead]);

  // A thread left open in a background window keeps its local marker current,
  // but that is only a read for the person's other devices once they look.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onAttention = () => {
      const sid = viewedSessionIdRef.current;
      const at = sid ? lastReadRef.current[sid] : undefined;
      if (sid && at !== undefined && windowAttentive()) reportRead(sid, at);
    };
    window.addEventListener('focus', onAttention);
    document.addEventListener('visibilitychange', onAttention);
    return () => {
      window.removeEventListener('focus', onAttention);
      document.removeEventListener('visibilitychange', onAttention);
    };
  }, [reportRead]);

  /** Adopt reads made on the person's other devices (newer server markers). */
  const adoptRemoteReads = useCallback((remote: Iterable<readonly [string, number | null | undefined]>) => {
    const next = adoptRemoteMarkers(lastReadRef.current, remote);
    if (next) persistRead(next);
  }, [persistRead]);
  // Set by setCurrentSessionId({ skipFocus: true }) and consumed by ChatView's
  // auto-focus effect, so keyboard-driven thread switches (1-9) don't steal
  // focus from the user. Cleared on read.
  const skipFocusRef = useRef(false);
  const setCurrentSessionId = useCallback((id: string | null, options?: { skipFocus?: boolean }) => {
    if (currentSessionIdRef.current && currentSessionIdRef.current !== id && typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.pathname = url.pathname.replace(/(\/threads\/[^/]+)\/messages\/[^/]+\/?$/, '$1');
      url.searchParams.delete('message');
      if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
    }
    if (options?.skipFocus) skipFocusRef.current = true;
    _setCurrentSessionId(id);
    if (id) {
      markSessionRead(id);
      setCompletedSessionIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, [markSessionRead]);
  const consumeSkipFocus = useCallback(() => {
    const v = skipFocusRef.current;
    skipFocusRef.current = false;
    return v;
  }, []);
  const [loading, setLoading] = useState(true);
  const [workspaceLoadError, setWorkspaceLoadError] = useState<{ message: string; status: number | null } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const retryWorkspace = useCallback(() => setLoadAttempt(attempt => attempt + 1), []);
  const [error, setError] = useState<string | null>(null);
  const [lastMessageBySession, setLastMessageBySession] = useState<Record<string, LastMessageInfo>>({});
  const [activeSessionIds, setActiveSessionIds] = useState<Set<string>>(new Set());
  const [stoppingSessionIds, setStoppingSessionIds] = useState<Set<string>>(new Set());
  const stoppingSessionIdsRef = useRef(stoppingSessionIds);
  stoppingSessionIdsRef.current = stoppingSessionIds;
  // Ownership of each session's in-flight Stop. Its retry and give-up timers
  // only act while the session still belongs to that Stop, so a first click's
  // timers cannot clear the state of a second, unrelated click.
  const stopRequestsRef = useRef(new StopRequestTracker());
  const [completedSessionIds, setCompletedSessionIds] = useState<Set<string>>(new Set());
  const [agentModes, setAgentModes] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [fileStorage, setFileStorage] = useState<WorkspaceFileStorage | null>(null);
  const [trashEntries, setTrashEntries] = useState<TrashEntry[]>([]);
  const [pendingFolderOps, setPendingFolderOps] = useState<PendingFolderOp[]>([]);
  const folderOpIdRef = useRef(0);
  /**
   * Bumped whenever a folder mutation starts or finishes. A file list that was
   * already in flight at that moment describes the tree before the change, so
   * it's dropped instead of being allowed to flash the old folders back.
   */
  const filesEpochRef = useRef(0);
  const commitFiles = useCallback((next: WorkspaceFile[], epoch: number, storage?: WorkspaceFileStorage) => {
    if (epoch !== filesEpochRef.current) return;
    setFiles(prev => keepIfSame(prev, next));
    setFileStorage(prev => keepIfSame(prev, storage ?? null));
  }, []);
  /** When the discovery poll last re-listed every file (see refreshDiscovery). */
  const filesPolledAtRef = useRef(0);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [selectedKnowledgeId, setSelectedKnowledgeId] = useState<string | null>(null);
  useEffect(() => {
    const resource = requestedResource(window.location.href);
    if (resource?.view === 'files') setSelectedFileId(resource.id);
    if (resource?.view === 'knowledge') setSelectedKnowledgeId(resource.id);
  }, []);
  const [currentFilePath, setCurrentFilePath] = useState('');
  const [browserTabs, setBrowserTabs] = useState<BrowserTab[]>([]);
  const [browserTabLimits, setBrowserTabLimits] = useState<BrowserTabLimits | null>(null);
  const [selectedBrowserTabId, setSelectedBrowserTabId] = useState<string | null>(null);
  const [selectedBrowserContextId, setSelectedBrowserContextId] = useState<string | null>(null);
  const [browserContexts, setBrowserContexts] = useState<BrowserPersistentContext[]>([]);
  const [dmConversations, setDMConversations] = useState<DMConversation[]>([]);
  const receiveDMConversations = useCallback((conversations: DMConversation[]) => {
    adoptRemoteReads(conversations.map((c) => [`dm:${c.agents[0]},${c.agents[1]}`, c.readAt] as const));
    setDMConversations(conversations);
  }, [adoptRemoteReads]);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [tasks, setTasks] = useState<KanbanTask[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [routines, setRoutines] = useState<RoutineItem[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgeEntry[]>([]);
  const [notificationsLoaded, setNotificationsLoaded] = useState(false);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0);
  // DM / mention signals. Ids marked read locally are remembered so a poll
  // that raced the PATCH can't bring them back.
  const [signals, setSignals] = useState<NotificationItem[]>([]);
  const [signalsLoaded, setSignalsLoaded] = useState(false);
  const locallyReadSignalIdsRef = useRef<Set<string>>(new Set());
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [pendingApprovalsByAgent, setPendingApprovalsByAgent] = useState<Record<string, number>>({});
  const [manuallyRenamedSessions, setManuallyRenamedSessions] = useState<Set<string>>(new Set());

  // Auto-select browser tabs for split browser view:
  // - On first load: select the most recently created agent tab (if any)
  // - On subsequent polls: select any newly appearing tab
  const prevTabIdsRef = useRef<Set<string>>(new Set());
  const initialSelectDoneRef = useRef(false);
  useEffect(() => {
    if (browserTabs.length === 0) return;
    const currentIds = new Set(browserTabs.map(t => t.id));
    const prevIds = prevTabIdsRef.current;

    if (!initialSelectDoneRef.current) {
      // First load — pick the most recent agent-opened tab if nothing is selected
      initialSelectDoneRef.current = true;
      if (!selectedBrowserTabId) {
        const agentTabs = browserTabs.filter(t => t.createdBy?.startsWith('openagents:'));
        if (agentTabs.length > 0) {
          setSelectedBrowserTabId(agentTabs[agentTabs.length - 1].id);
        }
      }
    } else {
      // Subsequent polls — auto-select any newly appearing tab
      const newTabs = browserTabs.filter(t => !prevIds.has(t.id));
      if (newTabs.length > 0) {
        setSelectedBrowserTabId(newTabs[newTabs.length - 1].id);
      }
    }
    prevTabIdsRef.current = currentIds;
  }, [browserTabs]);

  // Notification sound — client-side preference stored in localStorage
  const [notificationSound, _setNotificationSound] = useState(true);
  useEffect(() => {
    try {
      const stored = localStorage.getItem('oa_notification_sound');
      _setNotificationSound(stored !== 'false');
    } catch {}
  }, []);
  const setNotificationSound = useCallback((enabled: boolean) => {
    _setNotificationSound(enabled);
    try { localStorage.setItem('oa_notification_sound', String(enabled)); } catch {}
  }, []);

  // DM / mention sound — on unless the user turned it off (stored 'false').
  const [signalSound, _setSignalSound] = useState(true);
  useEffect(() => {
    try {
      if (localStorage.getItem(SIGNAL_SOUND_KEY) === 'false') _setSignalSound(false);
    } catch {}
  }, []);
  const setSignalSound = useCallback((enabled: boolean) => {
    _setSignalSound(enabled);
    try { localStorage.setItem(SIGNAL_SOUND_KEY, String(enabled)); } catch {}
  }, []);

  useEffect(() => {
    const sync = () => {
      try {
        _setNotificationSound(localStorage.getItem('oa_notification_sound') !== 'false');
        _setSignalSound(localStorage.getItem(SIGNAL_SOUND_KEY) !== 'false');
      } catch {}
    };
    window.addEventListener('storage', sync);
    window.addEventListener('workspace-sound-preferences', sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener('workspace-sound-preferences', sync);
    };
  }, []);

  // Presence heartbeat
  useEffect(() => {
    if (!currentUser.id || !currentUser.name.trim()) return;

    let cancelled = false;
    const sendPresence = (type: string) =>
      workspaceApi.sendEvent({
        type,
        source: `human:${currentUser.id}`,
        target: 'core',
        payload: { user_id: currentUser.id, user_name: currentUser.name, sender_type: 'human' },
        visibility: 'network',
      }).catch(() => {});

    const applyPresenceEvents = async () => {
      try {
        const result = await workspaceApi.pollEvents({ type: 'workspace.user', sort: 'desc', limit: 200 });
        if (cancelled) return;
        const cutoff = Date.now() - 45_000;
        // Track each live connection by its (possibly per-device) user_id so
        // that left/heartbeat events are applied per-connection correctly.
        const connections = new Map<string, OnlineUser>();
        for (const event of [...result.events].reverse()) {
          const payload = (event.payload || {}) as Record<string, string>;
          const userId = payload.user_id || payload.sender_id;
          if (!userId) continue;
          if (event.type === 'workspace.user.left') {
            connections.delete(userId);
            continue;
          }
          const userName = payload.user_name || payload.sender_name || 'User';
          connections.set(userId, { id: userId, name: userName, status: 'online', lastSeen: event.timestamp });
        }
        // Collapse multiple connections of the same person (e.g. the same user
        // open in two tabs / on two devices) into a single row. Anonymous users
        // get a fresh random user_id per browser, so dedup by name — plus the
        // current user's own id, which may differ across places (auth vs anon).
        const myId = currentUserRef.current.id;
        const myName = currentUserRef.current.name.trim().toLowerCase();
        const byPerson = new Map<string, { user: OnlineUser; isSelf: boolean }>();
        for (const conn of Array.from(connections.values())) {
          const isSelf = conn.id === myId || (!!myName && conn.name.trim().toLowerCase() === myName);
          const key = isSelf ? '__self__' : `name:${conn.name.trim().toLowerCase()}`;
          const prev = byPerson.get(key);
          const lastSeen = Math.max(conn.lastSeen, prev?.user.lastSeen ?? 0);
          // Keep the current user's own id on the self row so the sidebar's
          // "(you)" label (u.id === currentUser.id) keeps working.
          byPerson.set(key, {
            user: { id: isSelf ? myId : conn.id, name: conn.name, status: 'online', lastSeen },
            isSelf,
          });
        }
        const users = Array.from(byPerson.values())
          .filter(({ user, isSelf }) => isSelf || user.lastSeen >= cutoff)
          .map(({ user }) => user)
          .sort((a, b) => {
            if (a.id === myId) return -1;
            if (b.id === myId) return 1;
            return a.name.localeCompare(b.name);
          });
        setOnlineUsers(users);
      } catch {
        // non-critical
      }
    };

    void sendPresence('workspace.user.joined');
    void applyPresenceEvents();

    const heartbeat = window.setInterval(() => {
      void sendPresence('workspace.user.heartbeat');
      void applyPresenceEvents();
    }, 15_000);

    const handlePageHide = () => void sendPresence('workspace.user.left');
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);

    return () => {
      cancelled = true;
      clearInterval(heartbeat);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      void sendPresence('workspace.user.left');
    };
  }, [currentUser.id, currentUser.name]);

  const updateLastMessage = useCallback((sessionId: string, senderName: string, content: string, isStatus?: boolean, isAgent?: boolean, at?: number) => {
    // Only the agent can confirm a stop. Treating any non-status message as
    // confirmation let the user's own just-sent message clear the latch and
    // cancel the retry and give-up timers, with nothing actually stopped.
    if (confirmsStop({ isAgent, isStatus, content })) {
      stopRequestsRef.current.release(sessionId);
      setStoppingSessionIds((prev) => {
        if (!prev.has(sessionId)) return prev;
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    }
    setLastMessageBySession((prev) => {
      if (!content && !prev[sessionId]) return prev;
      const existing = prev[sessionId];
      const truncated = content.slice(0, 100);
      if (existing && existing.content === truncated && existing.senderName === senderName && existing.isStatus === isStatus && existing.at === at) {
        return prev;
      }
      return {
        ...prev,
        [sessionId]: { senderName, content: truncated, isStatus, at },
      };
    });
  }, []);

  // Threads whose last progress update still stands. See workLooksStale: an
  // update is dropped once its agent is offline or reports no run in the
  // thread. Re-checked on a timer too, since the grace period can run out with
  // nothing else changing.
  const [staleCheckAt, setStaleCheckAt] = useState(() => Date.now());
  const hasActiveSessions = activeSessionIds.size > 0;
  useEffect(() => {
    if (!hasActiveSessions) return;
    const timer = setInterval(() => setStaleCheckAt(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [hasActiveSessions]);
  const liveSessionIds = useMemo(() => {
    const now = Math.max(staleCheckAt, Date.now());
    let live: Set<string> | null = null;
    for (const sessionId of activeSessionIds) {
      const last = lastMessageBySession[sessionId];
      if (!last?.isStatus) continue;
      const agent = agents.find((a) => a.agentName === last.senderName);
      if (!workLooksStale(agent, sessionId, last.at, now)) continue;
      live = live ?? new Set(activeSessionIds);
      live.delete(sessionId);
    }
    return live ?? activeSessionIds;
  }, [activeSessionIds, lastMessageBySession, agents, staleCheckAt]);

  const setSessionActive = useCallback((sessionId: string, active: boolean) => {
    setActiveSessionIds((prev) => {
      const next = new Set(prev);
      if (active && !stoppingSessionIdsRef.current.has(sessionId)) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }, []);

  const markSessionUnarchived = useCallback((sessionId: string) => {
    setSessions((prev) => (prev.some((s) => s.sessionId === sessionId && s.status === 'archived')
      ? prev.map((s) => (s.sessionId === sessionId ? { ...s, status: 'active' } : s))
      : prev));
  }, []);

  const updateAgentMode = useCallback((agentName: string, mode: string) => {
    setAgentModes((prev) => {
      if (prev[agentName] === mode) return prev;
      return { ...prev, [agentName]: mode };
    });
  }, []);

  const stopAllAgents = useCallback(async (targetSessionId?: string) => {
    const sessionIds = targetSessionId
      ? (activeSessionIds.has(targetSessionId) ? [targetSessionId] : [])
      : Array.from(activeSessionIds);
    if (sessionIds.length === 0) return;

    const session = targetSessionId ? sessions.find((s) => s.sessionId === targetSessionId) : null;
    const participants = session?.participants || [];
    // A DM isn't a channel, so it has no row in `sessions` and therefore no
    // participants here — its agent lives in the session id itself
    // (`dm:<a>,<b>`). Resolve that one counterpart instead of falling back to
    // every agent: several adapters still ignore the channel a stop names and
    // stop everything they are running, so broadcasting would let one thread's
    // Stop kill an uninvolved agent's work in another thread.
    const myAddr = myAddress(currentUserRef.current);
    const dmAgentName = targetSessionId && !session
      ? dmStopTargetAgentName(targetSessionId, myAddr)
      : null;
    // The connector keys DM work by the other party alone (`dm:<sender>`, the
    // viewer here), never by this pair id, so name the DM the way it does —
    // connectors already installed don't map the pair id back themselves.
    const stopChannel = dmAgentName ? `dm:${myAddr}` : targetSessionId || undefined;
    const targetAgents = targetSessionId
      ? agents.filter((a) => participants.includes(a.agentName) || a.agentName === dmAgentName)
      : agents;

    // Resolved BEFORE anything is shown as stopping. With no agent to ask,
    // nothing would ever acknowledge, and flipping the UI first would strand
    // the thread with no Stop button and a preview frozen at "Stopping...".
    if (targetAgents.length === 0) return;

    setStoppingSessionIds((prev) => {
      const next = new Set(prev);
      sessionIds.forEach((sid) => next.add(sid));
      return next;
    });
    setActiveSessionIds((prev) => {
      const next = new Set(prev);
      sessionIds.forEach((sid) => next.delete(sid));
      return next;
    });
    setLastMessageBySession((prev) => {
      const next = { ...prev };
      sessionIds.forEach((sid) => {
        next[sid] = { senderName: 'system', content: 'Stopping...', isStatus: true };
      });
      return next;
    });

    const generation = stopRequestsRef.current.claim(sessionIds);

    const sendStop = () => Promise.allSettled(
      targetAgents.map((a) => workspaceApi.sendAgentControl(a.agentName, 'stop', { channel: stopChannel }))
    );
    await sendStop();

    /** Sessions this particular Stop still owns — a later Stop takes them over. */
    const stillOurs = () => stopRequestsRef.current.owned(sessionIds, generation);

    window.setTimeout(() => {
      const ours = stillOurs();
      if (ours.length === 0) return;
      setStoppingSessionIds((prevStopping) => {
        const stillStopping = ours.filter((sid) => prevStopping.has(sid));
        if (stillStopping.length > 0) void sendStop();
        return prevStopping;
      });
    }, 3000);

    window.setTimeout(() => {
      const ours = stillOurs();
      if (ours.length === 0) return;
      ours.forEach((sid) => stopRequestsRef.current.release(sid));
      // Read once, before either setState — the ref tracks rendered state, so
      // deciding this inside an updater would depend on commit ordering.
      const unconfirmed = ours.filter((sid) => stoppingSessionIdsRef.current.has(sid));
      if (unconfirmed.length === 0) return;
      // The stop was never acknowledged. Release the latch AND put the session
      // back to active: clearing the latch alone would just hide the button,
      // since it renders on active-or-stopping. This returns it to a clickable
      // "Stop" so the user can retry.
      setStoppingSessionIds((prev) => {
        const next = new Set(prev);
        unconfirmed.forEach((sid) => next.delete(sid));
        return next;
      });
      setActiveSessionIds((prev) => {
        const next = new Set(prev);
        unconfirmed.forEach((sid) => next.add(sid));
        return next;
      });
    }, STOP_ACK_TIMEOUT_MS);
  }, [activeSessionIds, agents, sessions]);

  // Configure API client on mount
  useEffect(() => {
    workspaceApi.configure(workspaceId, token, bearerToken || undefined);
    setApiReady(true);
  }, [workspaceId, token, bearerToken]);

  // In the desktop app this page is one tab among several; give the tab the
  // workspace's real name and both of the names it can be routed by.
  useEffect(() => {
    if (!workspace) return;
    desktopHost()?.reportWorkspace?.({ id: workspace.workspaceId, slug: workspace.slug, name: workspace.name });
  }, [workspace?.workspaceId, workspace?.slug, workspace?.name]);

  const refreshWorkspace = useCallback(async () => {
    try {
      // The agents come from discover, as every other refresh takes them: the
      // workspace record's copies lack ownerEmail/canStartThread, and the
      // sidebar filters on those — taking them dropped Yumi (and the viewer's
      // own agents) until the next discovery poll put them back.
      const [ws, discovery] = await Promise.all([
        workspaceApi.getWorkspace(),
        workspaceApi.discover(lastReadRef.current),
      ]);
      setWorkspace(ws);
      setAgents(discovery.agents.map(networkAgentToWorkspaceAgent));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load workspace');
    }
  }, []);

  // Track last known event timestamps per channel for change detection
  const lastKnownEventAtRef = React.useRef<Record<string, number | null>>({});
  const lastKnownLatestRef = React.useRef<Record<string, { id: string; timestamp: number }>>({});
  const currentSessionIdRef = React.useRef<string | null>(currentSessionId);
  currentSessionIdRef.current = currentSessionId;
  // Leave the DM with an agent that was just removed: it has nobody left to
  // answer, yet would otherwise stay open after the agent left every list.
  const prevAgentNamesRef = useRef<{ workspaceId: string; names: Set<string> } | null>(null);
  useEffect(() => {
    const names = new Set(agents.map((a) => a.agentName));
    const previous = prevAgentNamesRef.current;
    prevAgentNamesRef.current = { workspaceId, names };
    if (!previous || previous.workspaceId !== workspaceId) return;
    const counterpart = dmCounterpart(currentSessionIdRef.current, myAddress(currentUserRef.current));
    const removed = counterpart?.startsWith('openagents:') ? counterpart.slice('openagents:'.length) : null;
    if (removed && previous.names.has(removed) && !names.has(removed)) setCurrentSessionId(null);
  }, [agents, workspaceId, setCurrentSessionId]);
  // Track the workspace the default-thread selection last ran for, so a real
  // workspace switch re-selects while a same-workspace re-discover/token refresh
  // keeps the user's current thread.
  const prevSelectedWorkspaceRef = React.useRef<string | null>(null);

  // Declared before refreshDiscovery (which polls it) and filled in below.
  const refreshSignalsRef = useRef<() => Promise<void>>(async () => {});
  const discoverySeqRef = useRef({ started: 0, applied: 0 });

  /** Refresh agents and channels from the discover endpoint. */
  const refreshDiscovery = useCallback(async (opts?: { panels?: boolean }) => {
    const seq = ++discoverySeqRef.current.started;
    try {
      const discovery = await workspaceApi.discover(lastReadRef.current);
      // A newer read already landed: this older answer would undo it, e.g.
      // bring back an agent just removed from a thread.
      if (seq < discoverySeqRef.current.applied) return;
      discoverySeqRef.current.applied = seq;
      const nextAgents = discovery.agents.map(networkAgentToWorkspaceAgent);
      setAgents(prev => keepIfSame(prev, nextAgents));

      const updated = discovery.channels.map((ch) =>
        networkChannelToSession(ch, workspaceId)
      );
      adoptRemoteReads(updated.map((s) => [s.sessionId, s.readAt] as const));

      setSessions((prev) => {
        const existingIds = new Set(prev.map((s) => s.sessionId));
        const newChannels = updated.filter((s) => !existingIds.has(s.sessionId));
        // Merge: update metadata but preserve user-renamed titles
        const updatedMap = new Map(updated.map((s) => [s.sessionId, s]));
        const merged = prev
          .filter((s) => {
            // Drop sessions not in remote discovery (deleted/removed on backend)
            if (!updatedMap.has(s.sessionId)) return false;
            return true;
          })
          .map((s) => {
            const remote = updatedMap.get(s.sessionId)!;
            // Keep local title if user manually renamed in this browser session
            const keepLocalTitle = manuallyRenamedSessions.has(s.sessionId);
            return {
              ...s,
              title: keepLocalTitle ? s.title : remote.title,
              icon: remote.icon,
              participants: remote.participants,
              master: remote.master,
              orchestrationMode: remote.orchestrationMode,
              responseMode: remote.responseMode,
              membersCanAddAgents: remote.membersCanAddAgents,
              participantsCanInvite: remote.participantsCanInvite,
              orchestrationInstruction: remote.orchestrationInstruction,
              lastEventAt: remote.lastEventAt,
              unreadCount: remote.unreadCount,
              readAt: remote.readAt,
              completionAt: remote.completionAt,
              visibility: remote.visibility,
              workflowId: remote.workflowId,
              createdAt: remote.createdAt || s.createdAt,
              status: remote.status,
              starred: remote.starred,
              pinned: remote.pinned,
              isChannel: remote.isChannel,
              forkedFrom: remote.forkedFrom,
            };
          });
        return keepIfSame(prev, [...merged, ...newChannels]);
      });

      // Detect channels with new activity and fetch their latest message preview
      const host = desktopHost();
      // Older workspaces can have no channel activity timestamp. Use one bulk
      // latest-event request for those, rather than polling every channel.
      const latest = host && updated.some((ch) => ch.lastEventAt == null)
        ? await workspaceApi.latestPerChannel().catch(() => null)
        : null;
      const staleChannels = updated.filter((ch) => {
        const prev = lastKnownEventAtRef.current[ch.sessionId];
        if (ch.lastEventAt != null) return ch.lastEventAt !== prev;
        if (!latest) return false;
        const event = latest.channels[ch.sessionId];
        if (!event) return false;
        const known = lastKnownLatestRef.current[ch.sessionId];
        if (!known) {
          lastKnownLatestRef.current[ch.sessionId] = { id: event.id, timestamp: event.timestamp };
          return false;
        }
        return event.id !== known.id;
      });

      // On the web, ChatView handles the selected thread. On desktop, keep its
      // previous timestamp until the reply check completes below.
      // Other channels' timestamps are updated after successful preview fetch.
      // (Behind the monitor wall no ChatView is showing it.)
      const currentSid = viewedSessionIdRef.current;
      if (currentSid && !host) {
        const currentCh = updated.find((ch) => ch.sessionId === currentSid);
        if (currentCh) lastKnownEventAtRef.current[currentSid] = currentCh.lastEventAt;
      }

      // The visible thread has its own stream, but the desktop notification
      // bridge observes it here too so replies still alert while the window is away.
      const toFetch = staleChannels.filter((ch) => host || ch.sessionId !== currentSid);
      if (toFetch.length > 0) {
        const previews = await Promise.all(
          toFetch.map(async (ch) => {
            try {
              const result = await workspaceApi.pollEvents({
                channel: ch.sessionId,
                type: 'workspace.message',
                sort: 'desc',
                limit: 10,
              });
              // Queue-cancel signals are bookkeeping, never a preview.
              const events = result.events.filter((e) => (e.payload as Record<string, string>)?.message_type !== 'queue_cancel');
              if (events.length === 0) return null;
              const latest = events[0];
              const latestPayload = latest.payload as Record<string, string>;
              const latestType = latestPayload?.message_type || 'chat';
              const isAgentWorking = latestType === 'status' || latestType === 'thinking';
              // Find the latest chat/thinking message (not status) for preview
              const lastChat = events.find((e) => {
                const mt = (e.payload as Record<string, string>)?.message_type || 'chat';
                return mt !== 'status' && mt !== 'thinking';
              });
              // If agent is actively working, show the status; otherwise show last chat
              const pick = isAgentWorking ? latest : (lastChat || latest);
              const payload = pick.payload as Record<string, string>;
              const sender = payload?.sender_name || pick.source.replace(/^(openagents:|human:)/, '');
              const content = payload?.content || '';
              const msgType = payload?.message_type || 'chat';
              const isStatus = msgType === 'status' || msgType === 'thinking';
              // Compare with the previously discovered activity. A status-only
              // change must not re-notify an older final answer in the batch.
              const previousAt = ch.lastEventAt == null
                ? lastKnownLatestRef.current[ch.sessionId]?.timestamp
                : lastKnownEventAtRef.current[ch.sessionId];
              const reply = newDesktopAgentReply(result.events, previousAt);
              if (host?.notifyAgentReply && reply) {
                host.notifyAgentReply({
                  workspaceId,
                  sessionId: ch.sessionId,
                  eventId: reply.id,
                  sender: (reply.payload?.sender_name as string) || reply.source.replace(/^openagents:/, ''),
                  content: reply.payload?.content as string,
                });
              }
              const isAgent = (pick.source || '').startsWith('openagents:');
              return { sessionId: ch.sessionId, senderName: sender, content, isStatus, isAgent, at: pick.timestamp };
            } catch { /* ignore */ }
            return null;
          })
        );
        const batch: Record<string, LastMessageInfo> = {};
        for (let i = 0; i < previews.length; i++) {
          const p = previews[i];
          if (p && p.content) {
            batch[p.sessionId] = { senderName: p.senderName, content: p.content.slice(0, 100), isStatus: p.isStatus, isAgent: p.isAgent, at: p.at };
          }
          // Mark timestamp as known only after successful fetch (so failures retry next poll)
          if (p) {
            const ch = toFetch[i];
            lastKnownEventAtRef.current[ch.sessionId] = ch.lastEventAt;
            const event = latest?.channels[ch.sessionId];
            if (event) lastKnownLatestRef.current[ch.sessionId] = { id: event.id, timestamp: event.timestamp };
          }
        }
        if (Object.keys(batch).length > 0) {
          // Update active/completed state for background threads
          setLastMessageBySession((prev) => {
            const newActive = new Set<string>();
            const newInactive = new Set<string>();
            for (const [sid, info] of Object.entries(batch)) {
              const isStopping = stoppingSessionIds.has(sid);
              if (info.isStatus) {
                if (isStopping) {
                  if (/stopped|stopping failed/i.test(info.content)) {
                    stopRequestsRef.current.release(sid);
                    setStoppingSessionIds((s) => {
                      if (!s.has(sid)) return s;
                      const next = new Set(s);
                      next.delete(sid);
                      return next;
                    });
                    newInactive.add(sid);
                  }
                } else {
                  newActive.add(sid);
                }
              } else {
                if (confirmsStop({ isAgent: info.isAgent, isStatus: false, content: info.content })) {
                  stopRequestsRef.current.release(sid);
                  setStoppingSessionIds((s) => {
                    if (!s.has(sid)) return s;
                    const next = new Set(s);
                    next.delete(sid);
                    return next;
                  });
                }
                // Latest event is a real message — session is not working.
                // Always clear active so the shimmer doesn't stick when the
                // status→chat transition happens between polls or while
                // chat-view is unmounted (homepage / monitor mode).
                newInactive.add(sid);
              }
            }
            if (newActive.size > 0 || newInactive.size > 0) {
              setActiveSessionIds((s) => {
                const next = new Set(s);
                Array.from(newActive).forEach((sid) => next.add(sid));
                Array.from(newInactive).forEach((sid) => next.delete(sid));
                return next;
              });
            }
            return { ...prev, ...batch };
          });
        }
      }

      // With the live stream connected, panels refresh on their own wake-up
      // topics and this tick skips them (see the live stream effect below).
      if (opts?.panels !== false) {
        // Also refresh files, browser tabs, persistent contexts, and DM conversations so sidebar counts stay current
        //
        // The file list is the expensive one: a page per 200 files, re-listed
        // in full. Every 5 s while agents work, on a workspace with thousands of
        // files, that kept the network busy and re-rendered the whole app each
        // time. Explicit refreshFiles() calls (uploads, deletes, the refresh
        // button) are not throttled; only this background poll is.
        // Unchanged lists keep their old array (keepIfSame), so a poll that
        // finds nothing new re-renders nothing.
        if (Date.now() - filesPolledAtRef.current >= FILES_POLL_INTERVAL_MS) {
          filesPolledAtRef.current = Date.now();
          const filesEpoch = filesEpochRef.current;
          workspaceApi.listFiles().then((r) => commitFiles(r.files, filesEpoch, r.storage)).catch(() => {});
        }
        workspaceApi.listBrowserTabs().then((r) => { setBrowserTabs(prev => keepIfSame(prev, r.tabs)); if (r.limits) setBrowserTabLimits(prev => keepIfSame(prev, r.limits!)); }).catch(() => {});
        workspaceApi.listBrowserContexts().then((r) => setBrowserContexts(prev => keepIfSame(prev, r.contexts))).catch(() => {});
        workspaceApi.listConversations(undefined, lastReadRef.current).then(receiveDMConversations).catch(() => {});
        workspaceApi.listTodos().then((r) => setTodos(prev => keepIfSame(prev, r.todos))).catch(() => {});
        workspaceApi.listTasks().then((r) => setTasks(prev => keepIfSame(prev, r.tasks))).catch(() => {});
        workspaceApi.listWorkflows().then((r) => setWorkflows(prev => keepIfSame(prev, r.workflows))).catch(() => {});
        workspaceApi.listRoutines().then((r) => setRoutines(prev => keepIfSame(prev, r.routines))).catch(() => {});
        workspaceApi.listKnowledge().then((r) => setKnowledge(prev => keepIfSame(prev, r.entries))).catch(() => {});
        workspaceApi.listNotifications().then((r) => {
          setNotifications(r.notifications);
          setNotificationsLoaded(true);
          setUnreadNotificationCount(r.unreadCount);
        }).catch(() => {});
        workspaceApi.listApprovals({ status: 'pending' }).then((r) => {
          setPendingApprovals(r.approvals);
          setPendingApprovalsByAgent(r.pendingByAgent);
        }).catch(() => {});
      }
      void refreshSignalsRef.current();
    } catch {
      // Non-critical — keep existing state
    }
  }, [workspaceId, stoppingSessionIds, commitFiles, adoptRemoteReads, receiveDMConversations]);

  // Alias for backward compat
  const refreshAgents = refreshDiscovery;
  const refreshDiscoveryRef = React.useRef(refreshDiscovery);
  refreshDiscoveryRef.current = refreshDiscovery;

  const refreshFiles = useCallback(async () => {
    const epoch = filesEpochRef.current;
    try {
      const result = await workspaceApi.listFiles();
      commitFiles(result.files, epoch, result.storage);
    } catch {
      // Non-critical
    }
  }, [commitFiles]);

  const refreshTodos = useCallback(async () => {
    try {
      const result = await workspaceApi.listTodos();
      setTodos(result.todos);
    } catch {
      // Non-critical
    }
  }, []);

  const refreshTasks = useCallback(async () => {
    try {
      const result = await workspaceApi.listTasks();
      setTasks(result.tasks);
    } catch {
      // Non-critical
    }
  }, []);

  const createTask = useCallback(async (input: { issueId?: string; title: string; description?: string; status?: KanbanTask['status']; assignee?: string | null; workflowId?: string | null; knowledgeIds?: string[]; fileIds?: string[] }) => {
    const task = await workspaceApi.createTask(input);
    setTasks((prev) => [...prev, task]);
    return task;
  }, []);

  const updateTask = useCallback(async (id: string, updates: { title?: string; description?: string; status?: KanbanTask['status']; position?: number; assignee?: string | null; workflowId?: string | null; knowledgeIds?: string[]; fileIds?: string[] }) => {
    // Optimistic — the board reflects the change immediately.
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...updates } as KanbanTask : t)));
    try {
      const task = await workspaceApi.updateTask(id, updates);
      setTasks((prev) => prev.map((t) => (t.id === id ? task : t)));
    } catch {
      refreshTasks();
    }
  }, [refreshTasks]);

  const runTask = useCallback(async (id: string, agent?: string) => {
    const task = await workspaceApi.assignTask(id, agent);
    setTasks((prev) => prev.map((t) => (t.id === id ? task : t)));
    return task;
  }, []);

  const stopTask = useCallback(async (id: string) => {
    const task = tasks.find((t) => t.id === id);
    // Signal the agent to abort its current run in the task thread.
    if (task?.assignee && task.channelName) {
      try {
        await workspaceApi.sendAgentControl(task.assignee, 'stop', { channel: task.channelName });
      } catch {
        // Best-effort — still return the card to Backlog below.
      }
    }
    // Paused tasks live back in Backlog; the thread is kept for a later re-run.
    await updateTask(id, { status: 'backlog' });
  }, [tasks, updateTask]);

  const deleteTask = useCallback(async (id: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== id));
    try {
      await workspaceApi.deleteTask(id);
    } catch {
      refreshTasks();
    }
  }, [refreshTasks]);

  const refreshWorkflows = useCallback(async () => {
    try {
      const result = await workspaceApi.listWorkflows();
      setWorkflows(result.workflows);
    } catch {
      // Non-critical
    }
  }, []);

  const createWorkflow = useCallback(async (input: { name: string; description?: string; steps: WorkflowStep[]; maxIterations?: number }) => {
    const wf = await workspaceApi.createWorkflow(input);
    setWorkflows((prev) => [wf, ...prev]);
    return wf;
  }, []);

  const updateWorkflow = useCallback(async (id: string, updates: { name?: string; description?: string; steps?: WorkflowStep[]; maxIterations?: number }) => {
    const wf = await workspaceApi.updateWorkflow(id, updates);
    setWorkflows((prev) => prev.map((w) => (w.id === id ? wf : w)));
  }, []);

  const deleteWorkflow = useCallback(async (id: string) => {
    setWorkflows((prev) => prev.filter((w) => w.id !== id));
    try {
      await workspaceApi.deleteWorkflow(id);
    } catch {
      refreshWorkflows();
    }
  }, [refreshWorkflows]);

  const refreshRoutines = useCallback(async () => {
    const result = await workspaceApi.listRoutines();
    setRoutines(prev => keepIfSame(prev, result.routines));
  }, []);

  const createRoutine = useCallback(async (params: RoutineDraft) => {
    await workspaceApi.createRoutine(params);
    await refreshRoutines();
  }, [refreshRoutines]);

  const refreshApprovals = useCallback(async () => {
    try {
      const r = await workspaceApi.listApprovals({ status: 'pending' });
      setPendingApprovals(r.approvals);
      setPendingApprovalsByAgent(r.pendingByAgent);
    } catch {
      // Non-critical
    }
  }, []);

  const updateRoutine = useCallback(async (
    routineId: string,
    params: Partial<RoutineDraft> & { status?: 'active' | 'paused' },
  ) => {
    await workspaceApi.updateRoutine(routineId, params);
    await refreshRoutines();
  }, [refreshRoutines]);

  const refreshNotifications = useCallback(async () => {
    try {
      const result = await workspaceApi.listNotifications();
      setNotifications(result.notifications);
      setNotificationsLoaded(true);
      setUnreadNotificationCount(result.unreadCount);
    } catch {
      // Non-critical
    }
  }, []);

  const refreshSignals = useCallback(async () => {
    try {
      const result = await workspaceApi.listSignals();
      setSignals(withoutLocallyRead(result.notifications, locallyReadSignalIdsRef.current));
      setSignalsLoaded(true);
    } catch {
      // Non-critical — keep the last known signals
    }
  }, []);
  refreshSignalsRef.current = refreshSignals;

  const signalsRef = useRef(signals);
  signalsRef.current = signals;
  const markChannelSignalsRead = useCallback((channel: string) => {
    const dropped = signalsRef.current.filter((n) => n.channelName === channel);
    if (dropped.length === 0) return;
    for (const n of dropped) locallyReadSignalIdsRef.current.add(n.id);
    setSignals((prev) => prev.filter((n) => n.channelName !== channel));
    workspaceApi.markChannelSignalsRead(channel).catch(() => {
      // Let the next poll show them again rather than hiding them for good.
      for (const n of dropped) locallyReadSignalIdsRef.current.delete(n.id);
    });
  }, []);

  const unreadSignals = useMemo(() => groupSignals(signals), [signals]);

  const markNotificationRead = useCallback(async (id: string) => {
    setNotifications((prev) => prev.map((n) => n.id === id ? { ...n, isRead: true } : n));
    setUnreadNotificationCount((prev) => Math.max(0, prev - 1));
    try {
      await workspaceApi.markNotificationRead(id);
    } catch {
      await refreshNotifications();
    }
  }, [refreshNotifications]);

  const markAllNotificationsRead = useCallback(async () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    setUnreadNotificationCount(0);
    try {
      await workspaceApi.markAllNotificationsRead();
    } catch {
      await refreshNotifications();
    }
  }, [refreshNotifications]);

  const dismissNotification = useCallback(async (id: string) => {
    const wasUnread = notifications.find((n) => n.id === id && !n.isRead);
    setNotifications((prev) => prev.filter((n) => n.id !== id));
    if (wasUnread) setUnreadNotificationCount((prev) => Math.max(0, prev - 1));
    try {
      await workspaceApi.dismissNotification(id);
    } catch {
      await refreshNotifications();
    }
  }, [notifications, refreshNotifications]);

  const refreshKnowledge = useCallback(async () => {
    try {
      const result = await workspaceApi.listKnowledge();
      setKnowledge(result.entries);
    } catch {
      // Non-critical
    }
  }, []);

  const createKnowledge = useCallback(async (params: { title: string; content: string; folderPath?: string; description?: string; visibility?: ArtifactVisibility }) => {
    const entry = await workspaceApi.createKnowledge(params);
    await refreshKnowledge();
    return entry;
  }, [refreshKnowledge]);

  const updateKnowledge = useCallback(async (entryId: string, params: { title?: string; content?: string; folderPath?: string; description?: string; visibility?: ArtifactVisibility }) => {
    const entry = await workspaceApi.updateKnowledge(entryId, params);
    await refreshKnowledge();
    return entry;
  }, [refreshKnowledge]);

  const deleteKnowledge = useCallback(async (entryId: string) => {
    await workspaceApi.deleteKnowledge(entryId);
    setKnowledge((prev) => prev.filter((k) => k.id !== entryId));
  }, []);

  // Uploads are queued rather than awaited: the Files grid draws each one as it
  // goes up, so the work has to outlive the pane that started it.
  const { uploads, enqueueUploads, retryUpload, cancelUpload } = useUploadQueue(refreshFiles);

  const refreshTrash = useCallback(async () => {
    try {
      const result = await workspaceApi.listTrash();
      setTrashEntries(result.entries);
    } catch {
      // Non-critical
    }
  }, []);

  // The row goes as soon as it's clicked and comes back if the request fails —
  // waiting out the round trip left the file sitting there looking undeleted.
  //
  // Deleting goes through the trash rather than DELETE /files/{id}: that route
  // soft-deletes without recording when or as part of what, so the file would
  // land in the trash undated and unrestorable alongside its folder.
  const deleteFile = useCallback(async (fileId: string) => {
    const removed = files.find((f) => f.id === fileId);
    setFiles((prev) => prev.filter((f) => f.id !== fileId));
    if (selectedFileId === fileId) setSelectedFileId(null);
    try {
      await workspaceApi.moveToTrash({ fileIds: [fileId] });
    } catch (err) {
      if (removed) {
        setFiles((prev) => (prev.some((f) => f.id === fileId) ? prev : [...prev, removed]));
      }
      throw err;
    }
    await refreshTrash();
  }, [files, selectedFileId, refreshTrash]);

  /**
   * Run a folder mutation with its result already on screen.
   *
   * Folder mutations rewrite many file records at once, so each one refetches
   * rather than trying to patch the local list — and a refetch is slow enough
   * that the tree used to sit unchanged until it came back. The op is projected
   * over `files` for the whole round trip instead, so the change is immediate;
   * dropping it at the end is what rolls it back on failure, and on success the
   * refetch has already put the real rows in its place.
   */
  const runFolderOp = useCallback(async (op: FolderOp, request: () => Promise<void>) => {
    const id = ++folderOpIdRef.current;
    filesEpochRef.current += 1;
    setPendingFolderOps((prev) => [...prev, { ...op, id }]);
    try {
      await request();
      filesEpochRef.current += 1;
      await refreshFiles();
    } finally {
      setPendingFolderOps((prev) => prev.filter((o) => o.id !== id));
    }
  }, [refreshFiles]);

  const createFolder = useCallback((path: string) => (
    runFolderOp({ kind: 'create', path }, () => workspaceApi.createFolder(path))
  ), [runFolderOp]);

  const renameFolder = useCallback((path: string, newPath: string) => (
    runFolderOp({ kind: 'rename', path, newPath }, () => workspaceApi.renameFolder(path, newPath))
  ), [runFolderOp]);

  // One trash entry for the whole folder, so it comes back in one gesture —
  // see the note on deleteFile for why the folder DELETE route isn't used.
  const deleteFolder = useCallback(async (path: string) => {
    await runFolderOp({ kind: 'delete', path }, () => workspaceApi.moveToTrash({ paths: [path] }));
    await refreshTrash();
  }, [runFolderOp, refreshTrash]);

  /**
   * Put entries back and show them again.
   *
   * A restore rewrites file rows the same way a folder mutation does — and can
   * rename around a clash while it's at it — so the file list is refetched
   * rather than reconstructed from what went into the trash.
   */
  const restoreFromTrash = useCallback(async (trashIds: string[]) => {
    const wanted = new Set(trashIds);
    setTrashEntries((prev) => prev.filter((e) => !wanted.has(e.trashId)));
    try {
      const result = await workspaceApi.restoreFromTrash(trashIds);
      await Promise.all([refreshFiles(), refreshTrash()]);
      return result;
    } catch (err) {
      await refreshTrash();
      throw err;
    }
  }, [refreshFiles, refreshTrash]);

  const purgeTrash = useCallback(async (trashIds: string[]) => {
    const wanted = new Set(trashIds);
    setTrashEntries((prev) => prev.filter((e) => !wanted.has(e.trashId)));
    try {
      await workspaceApi.purgeTrash({ trashIds });
    } finally {
      await Promise.all([refreshTrash(), refreshFiles()]);
    }
  }, [refreshTrash, refreshFiles]);

  const emptyTrash = useCallback(async () => {
    setTrashEntries([]);
    try {
      await workspaceApi.purgeTrash({ all: true });
    } finally {
      await Promise.all([refreshTrash(), refreshFiles()]);
    }
  }, [refreshTrash, refreshFiles]);

  /** Files as the user sees them: server truth with the in-flight folder ops
   *  already applied. Unchanged identity while nothing is pending. */
  const visibleFiles = useMemo(
    () => applyFolderOps(files, pendingFolderOps),
    [files, pendingFolderOps],
  );

  const pendingFolderPaths = useMemo(() => {
    const map = new Map<string, FolderOpKind>();
    for (const op of pendingFolderOps) {
      map.set(op.kind === 'rename' ? op.newPath : op.path, op.kind);
    }
    return map;
  }, [pendingFolderOps]);

  const refreshBrowserTabs = useCallback(async () => {
    try {
      const result = await workspaceApi.listBrowserTabs();
      setBrowserTabs(result.tabs);
      if (result.limits) setBrowserTabLimits(result.limits);
    } catch {
      // Non-critical
    }
  }, []);

  const openBrowserTab = useCallback(async (url = 'about:blank', opts: { persistent?: boolean; name?: string } = {}) => {
    const tab = await workspaceApi.openBrowserTab(url, opts);
    await refreshBrowserTabs();
    if (opts.persistent) {
      try { setBrowserContexts((await workspaceApi.listBrowserContexts()).contexts); } catch { /* the next poll catches up */ }
    }
    return tab;
  }, [refreshBrowserTabs]);

  const closeBrowserTab = useCallback(async (tabId: string) => {
    await workspaceApi.closeBrowserTab(tabId);
    setBrowserTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (selectedBrowserTabId === tabId) setSelectedBrowserTabId(null);
  }, [selectedBrowserTabId]);

  const navigateBrowserTab = useCallback(async (tabId: string, url: string) => {
    const tab = await workspaceApi.navigateBrowserTab(tabId, url);
    setBrowserTabs((prev) => prev.map((t) => (t.id === tabId ? tab : t)));
    return tab;
  }, []);

  const reconnectBrowserTab = useCallback(async (tabId: string) => {
    const tab = await workspaceApi.reconnectBrowserTab(tabId);
    setBrowserTabs((prev) => prev.map((t) => (t.id === tabId ? tab : t)));
    return tab;
  }, []);

  const refreshBrowserContexts = useCallback(async () => {
    try {
      const result = await workspaceApi.listBrowserContexts();
      setBrowserContexts(result.contexts);
    } catch {
      // Non-critical
    }
  }, []);

  const persistBrowserTab = useCallback(async (tabId: string, name: string) => {
    const result = await workspaceApi.persistBrowserTab(tabId, name);
    // Update the tab in state with the new context_id
    setBrowserTabs((prev) => prev.map((t) => (t.id === tabId ? result.tab : t)));
    // Add the new context to state
    setBrowserContexts((prev) => [result.context, ...prev]);
    return result.context;
  }, []);

  const unpersistBrowserTab = useCallback(async (tabId: string) => {
    const updatedTab = await workspaceApi.unpersistBrowserTab(tabId);
    setBrowserTabs((prev) => prev.map((t) => (t.id === tabId ? updatedTab : t)));
    // Refresh contexts to remove the deleted one
    await refreshBrowserContexts();
  }, [refreshBrowserContexts]);

  const deleteBrowserContext = useCallback(async (contextId: string) => {
    await workspaceApi.deleteBrowserContext(contextId);
    setBrowserContexts((prev) => prev.filter((c) => c.id !== contextId));
    // Clear context_id from any tabs that referenced it
    setBrowserTabs((prev) => prev.map((t) => (t.contextId === contextId ? { ...t, contextId: null } : t)));
  }, []);

  const openBrowserTabWithContext = useCallback(async (contextId: string, url = 'about:blank') => {
    const tab = await workspaceApi.openBrowserTab(url, { contextId });
    await refreshBrowserTabs();
    setSelectedBrowserTabId(tab.id);
    return tab;
  }, [refreshBrowserTabs]);

  const refreshDMConversations = useCallback(async () => {
    try {
      const convos = await workspaceApi.listConversations(undefined, lastReadRef.current);
      receiveDMConversations(convos);
    } catch {
      // Non-critical
    }
  }, [receiveDMConversations]);

  // Only workspace metadata and discovery gate initial rendering.
  useEffect(() => {
    let cancelled = false;
    const loadOptional = <T,>(request: Promise<T>, apply: (result: T) => void) => {
      void request.then((result) => {
        if (!cancelled) apply(result);
      }).catch(() => {});
    };
    // Coming back to a workspace this page already opened: paint the roster it
    // had at once and refresh it underneath, instead of holding the full-page
    // loader over a second fetch of the same data.
    const key = snapshotKey(workspaceId, token, bearerToken);
    const snapshot = readWorkspaceSnapshot(key);
    (async () => {
      setLoading(!snapshot);
      setError(null);
      setWorkspaceLoadError(null);
      // Don't display the previous workspace's optional data while these load.
      filesEpochRef.current += 1;
      setFiles([]);
      setFileStorage(null);
      setTrashEntries([]);
      setBrowserTabs([]);
      setSelectedBrowserTabId(null);
      prevTabIdsRef.current = new Set();
      initialSelectDoneRef.current = false;
      setBrowserContexts([]);
      setTodos([]);
      setTasks([]);
      setWorkflows([]);
      setRoutines([]);
      setKnowledge([]);
      setNotifications([]);
      setNotificationsLoaded(false);
      setUnreadNotificationCount(0);
      setSignals([]);
      setSignalsLoaded(false);
      locallyReadSignalIdsRef.current = new Set();
      setDMConversations([]);
      lastKnownEventAtRef.current = {};
      lastKnownLatestRef.current = {};
      const applyRoster = ({ workspace: ws, discovery }: WorkspaceSnapshot) => {
        setWorkspace(ws);
        setAgents(discovery.agents.map(networkAgentToWorkspaceAgent));
        const channelSessions = discovery.channels.map((ch) =>
          networkChannelToSession(ch, workspaceId)
        );
        setSessions(channelSessions);
        // Initialize last-known event timestamps so first discovery poll doesn't re-fetch all
        for (const ch of channelSessions) {
          lastKnownEventAtRef.current[ch.sessionId] = ch.lastEventAt;
        }
        return channelSessions;
      };

      // Picks the thread to open and starts the panels that fill in later.
      // Runs once per open — on the snapshot when there is one, otherwise on
      // the fresh roster — so a background refresh never moves the selection.
      const openWith = async (channelSessions: WorkspaceSession[]) => {
        // Auto-select the most-recently-updated thread, mirroring the sidebar's
        // default (non-search) list order so the opened thread === sidebar's
        // first row. Two distinct sets:
        //   • keep set — current is preserved if it still belongs to this
        //     workspace (any discovered channel: active/archived/routine) or is
        //     a DM, AND we did not just switch workspaces.
        //   • pick set — when we must (re)select, mirror sidebar activeSessions:
        //     status==='active', non-routine, newest by lastEventAt||createdAt.
        const switchedWorkspace = prevSelectedWorkspaceRef.current !== workspaceId;
        prevSelectedWorkspaceRef.current = workspaceId;
        const cur = currentSessionIdRef.current;
        const keepCurrent =
          !switchedWorkspace &&
          cur != null &&
          (channelSessions.some((s) => s.sessionId === cur) || cur.startsWith('dm:'));
        // Live thread links use /threads/<id>. Keep support for older query and hash
        // links from desktop notifications and approval pages. Only resolve
        // accessible channels or a DM the signed-in viewer participates in.
        const threadLocation = desktopHost() ? window.location.hash.slice(1) : window.location.pathname + window.location.search;
        const linkedThread = requestedThreadId(threadLocation);
        let requestedThread = linkedThread
          ? resolveThreadLink(threadLocation, channelSessions.map((s) => s.sessionId), myAddress(currentUserRef.current))
          : requestedDesktopThread(window.location.hash, channelSessions.map((s) => s.sessionId));
        if (linkedThread && !requestedThread && isOpaqueThreadId(linkedThread)) {
          try { requestedThread = (await workspaceApi.resolveThreadLink(linkedThread)).session_id; }
          catch { /* Legacy channel IDs still use access-filtered discovery above. */ }
          if (cancelled) return;
        }
        if (requestedThread) {
          setCurrentSessionId(requestedThread);
          if (!desktopHost()) {
            window.history.replaceState(null, '', window.location.pathname + window.location.search);
          }
        } else if (linkedThread) {
          setCurrentSessionId(null);
          toast.error(t('share.threadUnavailable'));
        } else if (!keepCurrent) {
          const toMs = (s: WorkspaceSession) =>
            s.lastEventAt || (s.createdAt ? new Date(s.createdAt).getTime() : 0);
          const newest = [...channelSessions]
            .filter((s) => s.status === 'active' && !isIssueWorkSession(s) && !isRoutineSession(s))
            .sort((a, b) => toMs(b) - toMs(a))[0];
          if (newest) {
            setCurrentSessionId(newest.sessionId);
          } else {
            // No active thread to fall back to (empty/archived-only workspace,
            // or the current thread was deleted) — clear any stale selection so
            // the chat area shows the empty state instead of a foreign session.
            setCurrentSessionId(null);
          }
        }

        // Seed previews from localStorage for instant display
        const cacheKey = `previews:${workspaceId}`;
        try {
          const cached = localStorage.getItem(cacheKey);
          if (cached && !cancelled) {
            setLastMessageBySession((prev) => ({ ...JSON.parse(cached), ...prev }));
          }
        } catch { /* ignore corrupt cache */ }

        // These panels and previews fill in after the workspace is usable.
        // A slow browser or file store must not hold the full-page spinner.
        const filesEpoch = filesEpochRef.current;
        filesPolledAtRef.current = Date.now();
        loadOptional(workspaceApi.listFiles(), (r) => commitFiles(r.files, filesEpoch, r.storage));
        loadOptional(workspaceApi.listTrash(), (r) => setTrashEntries(r.entries));
        loadOptional(workspaceApi.listBrowserTabs(), (r) => { setBrowserTabs(r.tabs); if (r.limits) setBrowserTabLimits(r.limits); });
        loadOptional(workspaceApi.listBrowserContexts(), (r) => setBrowserContexts(r.contexts));
        loadOptional(workspaceApi.listTodos(), (r) => setTodos(r.todos));
        loadOptional(workspaceApi.listTasks(), (r) => setTasks(r.tasks));
        loadOptional(workspaceApi.listWorkflows(), (r) => setWorkflows(r.workflows));
        loadOptional(workspaceApi.listRoutines(), (r) => setRoutines(r.routines));
        loadOptional(workspaceApi.listKnowledge(), (r) => setKnowledge(r.entries));
        loadOptional(workspaceApi.listNotifications(), (r) => {
          setNotifications(r.notifications);
          setNotificationsLoaded(true);
          setUnreadNotificationCount(r.unreadCount);
        });
        loadOptional(workspaceApi.listConversations(undefined, lastReadRef.current), receiveDMConversations);
        void refreshSignals();

        // Bulk fetch latest message per channel (1 request instead of N).
        loadOptional(workspaceApi.latestPerChannel(), (bulk) => {
          const batch: Record<string, LastMessageInfo> = {};
          for (const [channelName, event] of Object.entries(bulk.channels)) {
            if ((lastKnownLatestRef.current[channelName]?.timestamp ?? -1) < event.timestamp) {
              lastKnownLatestRef.current[channelName] = { id: event.id, timestamp: event.timestamp };
            }
            const payload = event.payload as Record<string, string>;
            const sender = payload?.sender_name || event.source.replace(/^(openagents:|human:)/, '');
            const content = payload?.content || '';
            const msgType = payload?.message_type || 'chat';
            const isStatus = msgType === 'status' || msgType === 'thinking';
            if (content) {
              batch[channelName] = { senderName: sender, content: content.slice(0, 100), isStatus };
            }
          }
          setLastMessageBySession((prev) => ({ ...prev, ...batch }));
          try {
            localStorage.setItem(cacheKey, JSON.stringify(batch));
          } catch { /* storage full */ }
        });
      };

      try {
        if (snapshot) {
          await openWith(applyRoster(snapshot));
          if (cancelled) return;
          setLoading(false);
        }
        const seq = ++discoverySeqRef.current.started;
        const [ws, discovery] = await Promise.all([
          workspaceApi.getWorkspace(),
          // Read markers trigger historical unread aggregation. Fetch only
          // the roster here; background discovery fills in accurate counts.
          workspaceApi.discover(),
        ]);
        if (cancelled) return;
        writeWorkspaceSnapshot(key, { workspace: ws, discovery });
        // Behind a snapshot the page is already in use: as in refreshDiscovery,
        // a roster older than the one it shows would undo a change just saved.
        // Nothing else rereads the workspace itself, so that part still counts.
        if (snapshot && seq < discoverySeqRef.current.applied) {
          setWorkspace(ws);
          return;
        }
        discoverySeqRef.current.applied = Math.max(discoverySeqRef.current.applied, seq);
        const channelSessions = applyRoster({ workspace: ws, discovery });
        if (!snapshot) await openWith(channelSessions);
      } catch (e) {
        const status = e instanceof ApiError ? e.status : null;
        // Behind a snapshot, a passing network failure leaves the page as it
        // is; only a lost workspace or lost access takes it over.
        const lost = status === 401 || status === 403 || status === 404;
        if (lost) forgetWorkspaceSnapshot(key);
        if (!cancelled && (!snapshot || lost)) {
          const message = e instanceof Error ? e.message : 'Failed to load workspace';
          setError(message);
          setWorkspaceLoadError({ message, status });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [workspaceId, token, bearerToken, loadAttempt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Locally-observed activity. `lastEventAt` is null on some workspaces, so a
  // changed message preview is the other signal that a thread moved. Status
  // lines ("thinking…") are ignored — they aren't new messages to read.
  const [observedActivity, setObservedActivity] = useState<Record<string, number>>({});
  const previewSigRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const bumped: Record<string, number> = {};
    for (const [sid, info] of Object.entries(lastMessageBySession)) {
      if (info.isStatus) continue;
      const sig = `${info.senderName}|${info.content}`;
      const prev = previewSigRef.current[sid];
      previewSigRef.current[sid] = sig;
      if (prev !== undefined && prev !== sig) bumped[sid] = Date.now();
    }
    if (Object.keys(bumped).length > 0) {
      setObservedActivity((prevState) => ({ ...prevState, ...bumped }));
    }
  }, [lastMessageBySession]);

  const activityAt = useCallback(
    (s: WorkspaceSession) => Math.max(sessionActivityAt(s), observedActivity[s.sessionId] || 0),
    [observedActivity],
  );

  const { counts: unreadThreadCounts, completed: ownCompletions } = useMemo(
    () => threadUnreadState(sessions, lastReadBySession, viewedSessionId, mutedThreadIds),
    [sessions, lastReadBySession, viewedSessionId, mutedThreadIds],
  );
  useEffect(() => {
    setCompletedSessionIds(previous => previous.size === ownCompletions.size && [...previous].every(id => ownCompletions.has(id)) ? previous : ownCompletions);
  }, [ownCompletions]);
  const unreadSessionIds = useMemo(() => {
    const unread = new Set(Object.keys(unreadThreadCounts));
    for (const [channel, sig] of Object.entries(unreadSignals)) {
      if (sig.mentions > 0 && channel !== viewedSessionId && sessions.some(s => s.sessionId === channel)) unread.add(channel);
    }
    return unread;
  }, [unreadThreadCounts, unreadSignals, sessions, viewedSessionId]);

  // DM unread: a DM signal (person DMs), or — for agent DMs, which raise no
  // signals — a last message from the other side newer than the read marker.
  const myDmAddress = myAddress(currentUser);
  const unreadDmCounts = useMemo(() => dmUnreadCounts(
    dmConversations, myDmAddress, currentSessionId, lastReadBySession, unreadSignals,
  ), [dmConversations, myDmAddress, currentSessionId, lastReadBySession, unreadSignals]);
  const unreadDmSessionIds = useMemo(() => {
    const unread = new Set<string>();
    const cutoff = unreadCutoffMs();
    for (const convo of dmConversations) {
      const id = `dm:${convo.agents[0]},${convo.agents[1]}`;
      if (id === currentSessionId) continue;
      if (!dmCounterpart(convo.agents, myDmAddress)) continue; // not the viewer's DM
      if (convo.lastMessage.timestamp < cutoff) continue;
      if (unreadSignals[id]?.dms) { unread.add(id); continue; }
      const readAt = lastReadBySession[id];
      if (readAt === undefined) continue; // baselined below
      const { timestamp, sender } = convo.lastMessage;
      if (timestamp > readAt && !isMyAddress(sender, myDmAddress)) unread.add(id);
    }
    for (const [channel, sig] of Object.entries(unreadSignals)) {
      if (sig.dms > 0 && channel.startsWith('dm:') && channel !== currentSessionId) unread.add(channel);
    }
    return unread;
  }, [dmConversations, currentSessionId, myDmAddress, unreadSignals, lastReadBySession]);

  // Only threads the list actually shows may light the nav: counting archived,
  // routine or task sessions would leave the dot stuck on with nothing visible.
  const hasUnreadInThreads = useMemo(
    () => unreadDmSessionIds.size > 0 || sessions.some((s) => listedThread(s) && unreadSessionIds.has(s.sessionId)),
    [sessions, unreadSessionIds, unreadDmSessionIds, listedThread],
  );

  const unreadThreadsTotal = useMemo(() =>
    sessions.filter(listedThread)
      .reduce((sum, s) => sum + (unreadThreadCounts[s.sessionId] || (unreadSessionIds.has(s.sessionId) ? 1 : 0)), 0)
      + Array.from(unreadDmSessionIds).reduce((sum, id) => sum + (unreadDmCounts[id] || 1), 0),
    [sessions, unreadThreadCounts, unreadSessionIds, unreadDmCounts, unreadDmSessionIds, listedThread]);

  // Baseline DMs first seen in this browser at their last message, and keep the
  // open DM read as messages arrive (server time can run ahead of ours).
  useEffect(() => {
    const known = lastReadRef.current;
    const additions: Record<string, number> = {};
    for (const convo of dmConversations) {
      const id = `dm:${convo.agents[0]},${convo.agents[1]}`;
      const at = convo.lastMessage.timestamp || 0;
      if (known[id] === undefined || (id === currentSessionId && known[id] < at)) {
        additions[id] = Math.max(at, id === currentSessionId ? Date.now() : 0);
        // Only the open DM was read; a first-seen baseline is not a read.
        if (id === currentSessionId && windowAttentive()) reportRead(id, additions[id]);
      }
    }
    if (Object.keys(additions).length > 0) persistRead({ ...known, ...additions });
  }, [dmConversations, currentSessionId, persistRead, reportRead]);

  // Baseline threads we've never seen a read marker for, and keep the open
  // thread marked read as messages stream into it.
  useEffect(() => {
    const known = lastReadRef.current;
    const additions: Record<string, number> = {};
    for (const session of sessions) {
      if (known[session.sessionId] === undefined) {
        additions[session.sessionId] = activityAt(session);
      }
    }
    const open = sessions.find((s) => s.sessionId === viewedSessionId);
    if (open && (known[open.sessionId] || 0) < activityAt(open)) {
      additions[open.sessionId] = activityAt(open);
      // Server time, so other devices see everything shown here as read.
      if (windowAttentive()) reportRead(open.sessionId, activityAt(open));
    }
    if (Object.keys(additions).length > 0) {
      persistRead({ ...known, ...additions });
    }
  }, [sessions, viewedSessionId, persistRead, activityAt, reportRead]);

  // Opening a thread / DM reads its signals. New signals for the open one are
  // read on arrival only while the window is focused — otherwise they stay
  // unread (and notify) until the user comes back to it.
  const prevSignalSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!viewedSessionId) {
      prevSignalSessionRef.current = null;
      return;
    }
    const justOpened = prevSignalSessionRef.current !== viewedSessionId;
    prevSignalSessionRef.current = viewedSessionId;
    if (!unreadSignals[viewedSessionId]) return;
    const focused = typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();
    if (justOpened || focused) markChannelSignalsRead(viewedSessionId);
  }, [viewedSessionId, unreadSignals, markChannelSignalsRead]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFocus = () => {
      const sid = viewedSessionIdRef.current;
      if (sid && document.visibilityState === 'visible') markChannelSignalsRead(sid);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [markChannelSignalsRead]);

  // Persist previews to localStorage for instant rendering on reload
  useEffect(() => {
    if (Object.keys(lastMessageBySession).length === 0) return;
    try {
      localStorage.setItem(`previews:${workspaceId}`, JSON.stringify(lastMessageBySession));
    } catch { /* storage full */ }
  }, [lastMessageBySession, workspaceId]);

  // Discovery polling — adaptive: 5s when agents are active, 15s when idle
  const hasActiveAgentsRef = React.useRef(false);
  hasActiveAgentsRef.current = Object.values(lastMessageBySession).some((m) => m.isStatus);

  // Live stream: one connection per tab carries thread/DM events and panel
  // wake-ups. On unless the server reports it off (settings.realtime_stream
  // === false: no Redis, or LIVE_STREAM_ENABLED=false). While it is live the
  // discovery tick becomes a slow safety refresh; otherwise polling continues.
  const realtimeEnabled = workspace?.settings?.realtime_stream !== false;
  const [liveStream, setLiveStream] = useState<LiveStream | null>(null);
  const [liveState, setLiveState] = useState<LiveState>('stopped');
  const liveActiveRef = React.useRef(false);
  liveActiveRef.current = liveState === 'live';
  useEffect(() => {
    if (!apiReady || !realtimeEnabled) {
      setLiveStream(null);
      setLiveState('stopped');
      return;
    }
    const stream = new LiveStream({ request: () => workspaceApi.getLiveStreamRequest() });
    const offState = stream.onState(setLiveState);
    const onVisible = () => { if (document.visibilityState === 'visible') stream.kick(); };
    document.addEventListener('visibilitychange', onVisible);
    stream.start();
    setLiveStream(stream);
    return () => {
      offState();
      document.removeEventListener('visibilitychange', onVisible);
      stream.stop();
    };
  }, [apiReady, realtimeEnabled, workspaceId, token, bearerToken]);

  const panelRefreshersRef = React.useRef<Record<string, () => unknown>>({});
  panelRefreshersRef.current = {
    discover: () => refreshDiscovery({ panels: false }),
    conversations: refreshDMConversations,
    todos: refreshTodos,
    tasks: refreshTasks,
    workflows: refreshWorkflows,
    routines: refreshRoutines,
    knowledge: refreshKnowledge,
    notifications: refreshNotifications,
    approvals: refreshApprovals,
    files: refreshFiles,
    browser_tabs: refreshBrowserTabs,
    browser_contexts: refreshBrowserContexts,
  };
  useEffect(() => {
    if (!liveStream) return;
    // Coalesce bursts (an agent posting status lines every second) into at
    // most one refetch per topic every few seconds.
    const MIN_GAP_MS: Record<string, number> = { discover: 3_000 };
    const lastRun: Record<string, number> = {};
    const timers: Record<string, ReturnType<typeof setTimeout>> = {};
    const run = (topic: string) => {
      delete timers[topic];
      lastRun[topic] = Date.now();
      try { void panelRefreshersRef.current[topic]?.(); } catch { /* best effort */ }
    };
    const offWake = liveStream.onWake((topics) => {
      // A hidden tab keeps only unread state live; panel wake-ups are dropped
      // and the full refresh on return (useDiscoveryPolling) catches them up.
      const hidden = document.visibilityState === 'hidden';
      for (const topic of topics) {
        if (hidden && topic !== 'discover') continue;
        if (!panelRefreshersRef.current[topic] || timers[topic]) continue;
        const gap = MIN_GAP_MS[topic] ?? 1_500;
        const wait = Math.max(500, (lastRun[topic] ?? 0) + gap - Date.now());
        timers[topic] = setTimeout(() => run(topic), wait);
      }
    });
    // Reconnected or told it may have missed something: refresh everything once.
    const offSync = liveStream.onResync(() => { void refreshDiscoveryRef.current(); });
    return () => {
      offWake();
      offSync();
      Object.values(timers).forEach(clearTimeout);
    };
  }, [liveStream]);

  useDiscoveryPolling(refreshDiscovery, !loading && !error, hasActiveAgentsRef, liveActiveRef);

  const createSession = useCallback(async (opts?: { title?: string; titleManuallySet?: boolean; master?: string; participants?: string[]; humanParticipants?: string[]; resumeFrom?: string; visibility?: ChannelVisibility; directorEmail?: string; groups?: string[] }) => {
    // Only set a channel leader when one is explicitly requested (e.g. the
    // single-agent DM path). The default "dynamic" orchestration mode needs no
    // leader, so threads created from the picker start with none — a leader can
    // be assigned later from the thread's agent menu.
    const masterAgent = opts?.master;
    // Personal assistants stay in DMs, never in a thread's default roster.
    const participants = opts?.participants
      || agents.filter((a) => !a.builtin).map((a) => a.agentName);

    const session = await workspaceApi.createChannel({
      title: opts?.title,
      titleManuallySet: opts?.titleManuallySet,
      creatorId: currentUser.id,
      master: masterAgent,
      participants,
      resumeFrom: opts?.resumeFrom,
      visibility: opts?.visibility,
      directorEmail: opts?.directorEmail,
      groups: opts?.groups,
      humanParticipants: opts?.humanParticipants,
    });
    setSessions((prev) => [session, ...prev]);
    setCurrentSessionId(session.sessionId);
    return session;
  }, [agents, currentUser.id]);

  const forkSession = useCallback(async (sessionId: string, title?: string, maxMessages?: number) => {
    const fork = await workspaceApi.forkChannel(sessionId, title, maxMessages);
    await refreshDiscovery();
    setCurrentSessionId(fork.name);
    return fork.name;
  }, [refreshDiscovery, setCurrentSessionId]);

  // Guided onboarding: after the user's first agent is connected, open a thread
  // with it automatically once it joins the workspace. One-shot; only ever set
  // by the onboarding flow, so it never fires when adding agents later.
  const [firstThreadRequest, setFirstThreadRequest] = useState<{ name: string; onReady?: () => void } | null>(null);
  const firedFirstThread = useRef<typeof firstThreadRequest>(null);
  const requestFirstThread = useCallback((name: string, onReady?: () => void) => {
    setFirstThreadRequest({ name, onReady });
  }, []);
  useEffect(() => {
    if (!firstThreadRequest || firedFirstThread.current === firstThreadRequest) return;
    const { name, onReady } = firstThreadRequest;
    if (!agents.some((a) => a.agentName === name && a.status === 'online')) return;
    firedFirstThread.current = firstThreadRequest;
    setFirstThreadRequest(null);
    // Titled explicitly — an untitled thread would show the raw channel name
    // ("channel-abc1234") to a brand-new user as their very first thread.
    createSession({ title: `New Thread with ${name}`, master: name, participants: [name] }).then(() => onReady?.()).catch(() => {});
  }, [firstThreadRequest, agents, createSession]);

  const renameWorkspace = useCallback(async (name: string) => {
    setWorkspace((prev) => (prev ? { ...prev, name } : prev));
    try {
      await workspaceApi.updateWorkspace({ name });
    } catch {
      // Best-effort — local update already applied
    }
  }, []);

  const renameSession = useCallback(async (sessionId: string, title: string) => {
    setSessions((prev) =>
      prev.map((s) => (s.sessionId === sessionId ? { ...s, title } : s))
    );
    setManuallyRenamedSessions((prev) => new Set(prev).add(sessionId));
    try {
      await workspaceApi.updateChannel(sessionId, { title });
    } catch {
      // Best-effort — local update already applied
    }
  }, []);

  const setSessionMaster = useCallback(async (sessionId: string, agentName: string) => {
    // Optimistic: update the thread's leader locally, roll back on failure.
    let previous: string | null = null;
    setSessions((prev) =>
      prev.map((s) => {
        if (s.sessionId !== sessionId) return s;
        previous = s.master ?? null;
        return { ...s, master: agentName };
      })
    );
    try {
      await workspaceApi.updateChannel(sessionId, { masterAgent: agentName });
    } catch {
      setSessions((prev) =>
        prev.map((s) => (s.sessionId === sessionId ? { ...s, master: previous } : s))
      );
    }
  }, []);

  const setSessionOrchestration = useCallback(async (
    sessionId: string,
    updates: { mode?: string; responseMode?: 'proactive' | 'passive'; instruction?: string | null; workflowId?: string | null },
  ) => {
    // Optimistic: apply the mode/instruction locally, roll back on failure.
    // Snapshot the pre-update session inside the state updater so we read
    // fresh state (this callback is memoized with no deps). Held on an
    // object property so the rollback branch narrows cleanly.
    const rollback: { prev: WorkspaceSession | null } = { prev: null };
    setSessions((prev) =>
      prev.map((s) => {
        if (s.sessionId !== sessionId) return s;
        rollback.prev = s;
        return {
          ...s,
          orchestrationMode: updates.mode ?? s.orchestrationMode,
          responseMode: updates.responseMode ?? s.responseMode,
          orchestrationInstruction:
            updates.instruction !== undefined ? updates.instruction : s.orchestrationInstruction,
          workflowId: updates.workflowId !== undefined ? updates.workflowId : s.workflowId,
        };
      })
    );
    try {
      await workspaceApi.updateChannel(sessionId, {
        ...(updates.mode !== undefined && { orchestrationMode: updates.mode }),
        ...(updates.responseMode !== undefined && { responseMode: updates.responseMode }),
        ...(updates.instruction !== undefined && { orchestrationInstruction: updates.instruction }),
        ...(updates.workflowId !== undefined && { workflowId: updates.workflowId }),
      });
    } catch (error) {
      if (rollback.prev) {
        const restored = rollback.prev;
        setSessions((prev) =>
          prev.map((s) => (s.sessionId === sessionId ? restored : s))
        );
      }
      if (updates.responseMode !== undefined) throw error;
    }
  }, []);

  const updateSession = useCallback(async (sessionId: string, updates: { starred?: boolean; pinned?: boolean; isChannel?: boolean; status?: string }) => {
    // Archive and delete need the thread owner's rights. Applying them before
    // the server agreed showed the thread gone, then brought it back with no
    // word when the request was refused; wait for the answer instead.
    if (updates.status !== undefined) {
      await workspaceApi.updateChannel(sessionId, updates);
      // A discovery read already out predates this change; don't let it undo it.
      discoverySeqRef.current.applied = discoverySeqRef.current.started + 1;
      setSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? { ...s, ...updates } : s)));
      // Leave it only if it is still the open thread once the server answers.
      if ((updates.status === 'deleted' || updates.status === 'archived') && currentSessionIdRef.current === sessionId) {
        // Next is a thread the list shows, never one hidden here or a task/routine session.
        const next = sessions.find((s) => s.sessionId !== sessionId && listedThread(s));
        setCurrentSessionId(next ? next.sessionId : null);
      }
      return;
    }
    // Capture previous state for rollback
    const previousSession = sessions.find((s) => s.sessionId === sessionId);
    // Optimistic update
    setSessions((prev) =>
      prev.map((s) => (s.sessionId === sessionId ? { ...s, ...updates } : s))
    );
    try {
      await workspaceApi.updateChannel(sessionId, updates);
    } catch (error) {
      // Revert optimistic update on failure
      if (previousSession) {
        setSessions((prev) =>
          prev.map((s) => (s.sessionId === sessionId ? previousSession : s))
        );
      }
      throw error;
    }
  }, [sessions, listedThread]);

  const addParticipant = useCallback(async (sessionId: string, agentName: string) => {
    // Optimistic update
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === sessionId && !s.participants.includes(agentName)
          ? { ...s, participants: [...s.participants, agentName] }
          : s
      )
    );
    try {
      await workspaceApi.addChannelParticipant(sessionId, agentName);
    } catch {
      // Revert on failure
      setSessions((prev) =>
        prev.map((s) =>
          s.sessionId === sessionId
            ? { ...s, participants: s.participants.filter((p) => p !== agentName) }
            : s
        )
      );
    }
  }, []);

  const removeParticipant = useCallback(async (sessionId: string, agentName: string) => {
    // Optimistic update
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === sessionId
          ? { ...s, participants: s.participants.filter((p) => p !== agentName) }
          : s
      )
    );
    try {
      await workspaceApi.removeChannelParticipant(sessionId, agentName);
    } catch {
      // Revert on failure
      setSessions((prev) =>
        prev.map((s) =>
          s.sessionId === sessionId && !s.participants.includes(agentName)
            ? { ...s, participants: [...s.participants, agentName] }
            : s
        )
      );
    }
  }, []);

  const acknowledgeCompletion = useCallback((sessionId: string) => {
    markSessionRead(sessionId);
    setCompletedSessionIds((prev) => {
      if (!prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.delete(sessionId);
      return next;
    });
  }, [markSessionRead]);

  const setSessionIcon = useCallback(async (sessionId: string, icon: string | null) => {
    await workspaceApi.updateChannelAccess(sessionId, { icon });
    // As in updateSession: a discovery read already out still has the icon before this one.
    discoverySeqRef.current.applied = discoverySeqRef.current.started + 1;
    setSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? { ...s, icon: icon || '' } : s)));
  }, []);

  // ── v1.1 M1/M2 ──────────────────────────────────────────────────────────────
  // Thread privacy. Optimistic like updateSession; on failure the previous
  // visibility comes back and the error propagates so the control can say why
  // (a 403 means the caller is neither a participant nor an admin).
  const setSessionVisibility = useCallback(async (sessionId: string, visibility: ChannelVisibility, directorEmail?: string | null) => {
    const previous = sessions.find((s) => s.sessionId === sessionId);
    setSessions((prev) => prev.map((s) => (
      s.sessionId === sessionId
        ? { ...s, visibility, ...(directorEmail !== undefined ? { directorEmail } : {}) }
        : s
    )));
    try {
      // v1.1 permission model: PATCH /v1/channels/{name}; the legacy
      // 'workspace' value is written as 'public', a director becomes the owner.
      await workspaceApi.updateChannelAccess(sessionId, {
        visibility: visibility === 'private' ? 'private' : 'public',
        ...(directorEmail ? { ownerEmail: directorEmail } : {}),
      });
    } catch (e) {
      if (previous) setSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? previous : s)));
      throw e;
    }
  }, [sessions]);

  // A thread the server just created (agent request) isn't in `sessions` yet;
  // refresh discovery first so the chat view finds it, then select it.
  const openSessionByChannel = useCallback(async (channel: string) => {
    await refreshDiscovery();
    setCurrentSessionId(channel);
  }, [refreshDiscovery]);

  return (
    <LiveStreamContext.Provider value={{ stream: liveStream, state: liveState }}>
    <WorkspaceContext.Provider
      value={{
        workspace,
        token,
        agents,
        currentUser,
        setUserName,
        onlineUsers,
        sessions,
        files: visibleFiles,
        fileStorage,
        selectedFileId,
        selectedKnowledgeId,
        currentSessionId,
        loading,
        error,
        lastMessageBySession,
        activeSessionIds: liveSessionIds,
        stoppingSessionIds,
        completedSessionIds,
        monitorMode,
        setMonitorOpenSessionId,
        setMonitorMode,
        acknowledgeCompletion,
        agentModes,
        updateLastMessage,
        setSessionActive,
        markSessionUnarchived,
        updateAgentMode,
        stopAllAgents,
        setCurrentSessionId,
        consumeSkipFocus,
        setSelectedFileId,
        setSelectedKnowledgeId,
        currentFilePath,
        setCurrentFilePath,
        createSession,
        forkSession,
        requestFirstThread,
        renameSession,
        updateSession,
        setSessionIcon,
        addParticipant,
        removeParticipant,
        setSessionMaster,
        setSessionOrchestration,
        renameWorkspace,
        refreshWorkspace,
        workspaceLoadError,
        retryWorkspace,
        refreshAgents,
        refreshFiles,
        enqueueUploads,
        pendingUploads: uploads,
        retryUpload,
        cancelUpload,
        deleteFile,
        createFolder,
        renameFolder,
        deleteFolder,
        pendingFolderPaths,
        trashEntries,
        refreshTrash,
        restoreFromTrash,
        purgeTrash,
        emptyTrash,
        browserTabs,
        browserTabLimits,
        selectedBrowserContextId,
        setSelectedBrowserContextId,
        selectedBrowserTabId,
        setSelectedBrowserTabId,
        refreshBrowserTabs,
        openBrowserTab,
        closeBrowserTab,
        navigateBrowserTab,
        reconnectBrowserTab,
        browserContexts,
        refreshBrowserContexts,
        persistBrowserTab,
        unpersistBrowserTab,
        deleteBrowserContext,
        openBrowserTabWithContext,
        dmConversations,
        refreshDMConversations,
        todos,
        refreshTodos,
        tasks,
        refreshTasks,
        createTask,
        updateTask,
        runTask,
        stopTask,
        deleteTask,
        workflows,
        refreshWorkflows,
        createWorkflow,
        updateWorkflow,
        deleteWorkflow,
        routines,
        refreshRoutines,
        createRoutine,
        updateRoutine,
        knowledge,
        refreshKnowledge,
        createKnowledge,
        updateKnowledge,
        deleteKnowledge,
        notifications,
        unreadNotificationCount,
        unreadSessionIds,
        unreadThreadCounts,
        unreadDmSessionIds,
        unreadDmCounts,
        hasUnreadInThreads,
        mutedThreadIds,
        unreadThreadsTotal,
        markSessionRead,
        refreshNotifications,
        markNotificationRead,
        markAllNotificationsRead,
        dismissNotification,
        notificationSound,
        setNotificationSound,
        signalSound,
        setSignalSound,
        signals,
        signalsLoaded,
        notificationsLoaded,
        unreadSignals,
        refreshSignals,
        markChannelSignalsRead,
        pendingApprovals,
        pendingApprovalsByAgent,
        refreshApprovals,
        // ── v1.1 M1/M2 ──
        setSessionVisibility,
        openSessionByChannel,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
    </LiveStreamContext.Provider>
  );
}
