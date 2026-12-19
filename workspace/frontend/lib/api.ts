import { normalizePolicyRequirements } from './approvals';
import { FileFetchError } from './file-load-failure';
import { currentCatalogEntry } from './agent-catalog-renames';
import { getApiBaseUrl, getProjectPreviewUrl } from '@/lib/api-base';
import type { ProjectPreview, ProjectUpload } from './web-projects';
import type { LivePreview, LivePreviewStatus } from './live-previews';
import type { ArtifactReference, ThreadArtifactSetting } from './thread-artifacts';
import type { GuestLink, ThreadGuestRecord } from './guest-links';
import type { ShareRequest as GuestRequestRecord } from './jam-api';
import type { VoiceResult, VoiceScreen } from './voice/types';
import type {
  AgentCatalogDetail,
  PublicShareKind,
  PublicShareState,
  AgentCatalogEntry,
  ApiResponse,
  BrowserPersistentContext,
  BrowserTab,
  BrowserTabLimits,
  CloudAgentConfig,
  CloudAgentProvider,
  HostedAgent,
  HostedAgentProvider,
  ExternalAgent,
  ExternalAgentApp,
  ExternalAgentSetup,
  AcentaAccount,
  AcentaUsage,
  DMConversation,
  EventPollResponse,
  KanbanTask,
  WorkspaceIssue,
  IssueBoard,
  IssueDetail,
  IssueComment,
  IssueStatus,
  TaskRunInfo,
  Workflow,
  WorkflowStep,
  KnowledgeEntry,
  ArtifactVisibility,
  MessagePollResponse,
  ModelAccessEntry,
  ModelProbeResult,
  NetworkDiscovery,
  NetworkProfile,
  NodeCommand,
  NotificationItem,
  ONMEvent,
  IntegrationBinding,
  PairingCode,
  RoutineDraft,
  RoutineItem,
  RoutineRun,
  ShareSummary,
  TimerItem,
  TodoItem,
  TeamInvite,
  TeamMember,
  TrashEntry,
  Workspace,
  WorkspaceAgent,
  WorkspaceCollaborator,
  WorkspaceCustomSkill,
  WorkspaceSkillVersion,
  RegistryLeaderboardEntry,
  RegistrySkill,
  WorkspaceFile,
  WorkspaceFileStorage,
  WorkspaceMe,
  WorkspaceNode,
  WorkspaceRole,
  WorkspaceSession,
  ApprovalRequest,
  ApprovalPolicy,
  ApprovalPolicyRule,
  // ── v1.1 M1/M2 ──
  AgentDirectoryEntry,
  AgentGrant,
  AgentGrantResult,
  AgentProfileUpdate,
  ChannelParticipants,
  ChannelVisibility,
  InviteTargetKind,
  ParticipantAddResult,
  SharePreview,
  // ── v1.1 permission model ──
  AccessExplanation,
  ChannelAccessUpdate,
  GrantCreateInput,
  GrantPreview,
  GroupDeleteImpact,
  GroupMember,
  GroupPrincipalKind,
  GranteeKind,
  PrivateThreadMeta,
  ResourceGrant,
  ResourceKind,
  SecurityGroup,
} from './types';
import { eventToMessage } from './types';

const API_URL = getApiBaseUrl();
/** Deadline for the static catalogs the Connect Agent view loads (and retries). */
const CATALOG_TIMEOUT_MS = 15_000;

/** Map a snake_case custom-skill entry from the backend to camelCase. */
function mapCustomSkill(raw: Record<string, unknown>): WorkspaceCustomSkill {
  return {
    id: raw.id as string,
    name: (raw.name || raw.id) as string,
    description: (raw.description as string) || '',
    category: 'custom',
    tags: (raw.tags as string[]) || [],
    author: (raw.author as string) || 'Workspace user',
    sourceType: 'workspace_file',
    fileId: (raw.file_id || raw.fileId) as string,
    filename: (raw.filename as string) || '',
    contentType: (raw.content_type || raw.contentType) as string | undefined,
    packageType: (raw.package_type || raw.packageType || 'md') as 'md' | 'zip',
    createdAt: (raw.created_at || raw.createdAt) as string | undefined,
    workspaceSkillId: (raw.workspace_skill_id || raw.workspaceSkillId) as string | undefined,
    version: raw.version as string | undefined,
    versionId: (raw.version_id || raw.versionId) as string | undefined,
    registrySkillId: (raw.registry_skill_id || raw.registrySkillId) as string | undefined,
    forkedFromVersionId: (raw.forked_from_version_id || raw.forkedFromVersionId) as string | undefined,
    unavailable: Boolean(raw.unavailable),
    publicVisibility: (raw.public_visibility || raw.publicVisibility) as 'public' | 'unlisted' | undefined,
  };
}

/**
 * The name in a Content-Disposition header: the UTF-8 `filename*` the files
 * endpoint sends, else the plain `filename`. Null when the header is absent or
 * — cross-origin, unexposed — unreadable.
 */
export function dispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded.trim()); } catch { /* fall back to the plain name */ }
  }
  return /filename\s*=\s*"([^"]*)"/i.exec(header)?.[1] || /filename\s*=\s*([^;]+)/i.exec(header)?.[1]?.trim() || null;
}

/** Map snake_case file response from backend to camelCase WorkspaceFile. */
function mapFileResponse(raw: Record<string, unknown>): WorkspaceFile {
  return {
    id: raw.id as string,
    filename: raw.filename as string,
    contentType: (raw.content_type || raw.contentType || 'application/octet-stream') as string,
    size: raw.size as number,
    uploadedBy: (raw.uploaded_by || raw.uploadedBy || 'unknown') as string,
    channelName: (raw.channel_name ?? raw.channelName ?? null) as string | null,
    status: (raw.status || 'active') as string,
    createdAt: (raw.created_at || raw.createdAt || null) as string | null,
    ...mapArtifactAccess(raw),
  };
}

/** Permission model v1.1 — owner / visibility / can_manage fields shared by
 * file and knowledge responses. Tolerates backends that do not send them. */
function mapArtifactAccess(raw: Record<string, unknown>): Pick<WorkspaceFile, 'owner' | 'ownerLabel' | 'visibility' | 'effectiveVisibility' | 'canManage'> {
  const vis = (v: unknown): ArtifactVisibility | null =>
    v === 'private' || v === 'public' ? v : v === 'workspace' ? 'public' : null;
  return {
    owner: (raw.owner ?? null) as string | null,
    ownerLabel: (raw.owner_label ?? raw.ownerLabel ?? null) as string | null,
    visibility: vis(raw.visibility),
    effectiveVisibility: vis(raw.effective_visibility ?? raw.effectiveVisibility) ?? vis(raw.visibility),
    canManage: Boolean(raw.can_manage ?? raw.canManage ?? false),
  };
}

/** Map a snake_case trash entry from the backend to camelCase. */
function mapTrashEntry(raw: Record<string, unknown>): TrashEntry {
  return {
    trashId: raw.trash_id as string,
    kind: raw.kind === 'folder' ? 'folder' : 'file',
    path: (raw.path || '') as string,
    name: (raw.name || '') as string,
    deletedAt: (raw.deleted_at ?? null) as string | null,
    fileCount: (raw.file_count as number) ?? 0,
    size: (raw.size as number) ?? 0,
    files: ((raw.files as Record<string, unknown>[]) || []).map((f) => ({
      id: f.id as string,
      filename: f.filename as string,
      name: (f.name || f.filename) as string,
      size: (f.size as number) ?? 0,
      contentType: (f.content_type || 'application/octet-stream') as string,
      kind: (f.kind || 'other') as string,
    })),
  };
}

/** Map a snake_case knowledge entry from the backend to camelCase. */
function mapKnowledgeEntry(raw: Record<string, unknown>): KnowledgeEntry {
  return {
    id: raw.id as string,
    slug: raw.slug as string,
    folderPath: (raw.folder_path || "") as string,
    path: (raw.path || "") as string,
    title: raw.title as string,
    description: (raw.description ?? null) as string | null,
    contentSize: (raw.content_size ?? null) as number | null,
    createdBy: (raw.created_by || '') as string,
    updatedBy: (raw.updated_by ?? null) as string | null,
    status: (raw.status || 'active') as string,
    createdAt: (raw.created_at || null) as string | null,
    updatedAt: (raw.updated_at || null) as string | null,
    ...mapArtifactAccess(raw),
  };
}

/** A non-2xx API response. `message` keeps the historical
 *  "API <status>: <body>" text; `status` / `serverMessage` let callers react. */
export class ApiError extends Error {
  readonly status: number;
  readonly serverMessage: string;
  constructor(status: number, body: string) {
    super(`API ${status}: ${body}`);
    this.name = 'ApiError';
    this.status = status;
    let msg = '';
    try { msg = (JSON.parse(body) as { message?: string })?.message || ''; } catch { /* not JSON */ }
    this.serverMessage = msg;
  }
}

function toRoutineItem(raw: Record<string, unknown>): RoutineItem {
  return {
    id: raw.id as string,
    name: raw.name as string,
    message: raw.message as string,
    context: (raw.context || null) as string | null,
    sourceChannelName: (raw.source_channel_name || null) as string | null,
    latestRun: (raw.latest_run || null) as RoutineRun | null,
    scheduleHour: (raw.schedule_hour || 0) as number,
    scheduleMinute: (raw.schedule_minute || 0) as number,
    scheduleDays: (raw.schedule_days || null) as number[] | null,
    scheduleIntervalMinutes: (raw.schedule_interval_minutes || null) as number | null,
    timezone: (raw.timezone || 'UTC') as string,
    nextFiresAt: (raw.next_fires_at || '') as string,
    lastFiredAt: (raw.last_fired_at || null) as string | null,
    status: (raw.status || 'active') as RoutineItem['status'],
    createdBy: (raw.created_by || '') as string,
    channelName: (raw.channel_name || '') as string,
    createdAt: (raw.created_at || null) as string | null,
  };
}

class WorkspaceApi {
  private token: string = '';
  private bearerToken: string = '';
  private workspaceId: string = '';
  // Mints a fresh identity token after the server rejected ours (401). Set by
  // the auth context: Firebase sign-ins mint a new ID token, workspace-issued
  // sessions renew. Null where the page cannot refresh (the desktop host, which
  // pushes renewals itself).
  private bearerRefresher: (() => Promise<string | null>) | null = null;
  private refreshInFlight: Promise<string | null> | null = null;
  // Public registry metadata is shared across workspaces. Reuse hover preloads
  // and reopenings briefly, but always retry failed requests.
  private agentDetailCache = new Map<string, { expiresAt: number; promise: Promise<AgentCatalogDetail> }>();

  configure(workspaceId: string, token: string, bearerToken?: string) {
    this.workspaceId = workspaceId;
    this.token = token;
    this.bearerToken = bearerToken || '';
  }

  /**
   * The workspace token this client was configured with, when it is for
   * `workspaceId` — lets a page opened from the workspace reuse the token the
   * workspace already resolved instead of looking it up over the network.
   */
  tokenFor(workspaceId: string): string | null {
    return this.workspaceId === workspaceId && this.token ? this.token : null;
  }

  setBearerToken(bearerToken: string) {
    this.bearerToken = bearerToken;
  }

  setBearerRefresher(refresher: (() => Promise<string | null>) | null) {
    this.bearerRefresher = refresher;
  }

  /** Remove `refresher` if it is still the one installed (another sign-in may have replaced it). */
  clearBearerRefresher(refresher: () => Promise<string | null>) {
    if (this.bearerRefresher === refresher) this.bearerRefresher = null;
  }

  /** One refresh at a time, shared by every request that hit a 401 together. */
  private refreshBearer(): Promise<string | null> {
    if (!this.bearerRefresher) return Promise.resolve(null);
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.bearerRefresher()
        .catch(() => null)
        .finally(() => { this.refreshInFlight = null; });
    }
    return this.refreshInFlight;
  }

  getSSEUrl(channelName: string): string {
    const params = new URLSearchParams({
      network: this.workspaceId,
      channel: channelName,
    });
    if (this.token) params.set('token', this.token);
    // EventSource cannot send headers. Carry the signed-in person's bearer so
    // the stream is filtered for them (DMs and private threads); without it
    // the server only sees the workspace token. Rebuilt on every (re)connect,
    // so a refreshed ID token is picked up.
    if (this.bearerToken) params.set('access_token', this.bearerToken);
    return `${API_URL}/v1/events/stream?${params}`;
  }

  /**
   * The workspace-level live stream (GET /v1/events/live, beta). Read with
   * fetch rather than EventSource so credentials travel in headers and a 404
   * ("not enabled for this workspace") is distinguishable from a network drop.
   * Rebuilt on every (re)connect, so a refreshed ID token is picked up.
   */
  getLiveStreamRequest(): { url: string; headers: Record<string, string> } {
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (this.token) headers['X-Workspace-Token'] = this.token;
    if (this.bearerToken) headers['Authorization'] = `Bearer ${this.bearerToken}`;
    const params = new URLSearchParams({ network: this.workspaceId });
    return { url: `${API_URL}/v1/events/live?${params}`, headers };
  }

  /** Whether configure() has run with a non-empty workspace id. */
  isConfigured(): boolean {
    return this.workspaceId !== '';
  }

  /** The workspace requests go to; '' before configure(). */
  currentWorkspaceId(): string {
    return this.workspaceId;
  }

  /**
   * Guard against firing requests before configure() has populated
   * workspaceId. configure() runs in a useEffect that fires *after* the
   * first render, so any event sent during initial mount would otherwise
   * POST `network: ""` and get a 400 ("Missing required field: network")
   * from the backend. Throw a clear error instead of a confusing 400.
   */
  private requireWorkspace(): string {
    if (this.workspaceId === '') {
      throw new Error('WorkspaceApi not configured yet (workspaceId is empty)');
    }
    return this.workspaceId;
  }

  private async request<T>(path: string, options: RequestInit = {}, retried = false): Promise<T> {
    const authHeaders: Record<string, string> = {};
    if (this.token) {
      authHeaders['X-Workspace-Token'] = this.token;
    }
    const sentBearer = this.bearerToken;
    if (sentBearer) {
      authHeaders['Authorization'] = `Bearer ${sentBearer}`;
    }

    const url = `${API_URL}${path}`;
    const res = await fetch(url, {
      ...options,
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...options.headers,
      },
    });

    // An identity the server could not verify (usually expired) is rejected
    // outright since Workspace v1.1 — the workspace token no longer covers
    // for it. Refresh it once and retry; a second 401 is a real denial.
    if (res.status === 401 && sentBearer && !retried) {
      const fresh = await this.refreshBearer();
      if (fresh && fresh !== sentBearer) {
        this.bearerToken = fresh;
        return this.request<T>(path, options, true);
      }
    }

    if (!res.ok) {
      const body = await res.text();
      throw new ApiError(res.status, body);
    }

    const json: ApiResponse<T> = await res.json();
    return json.data;
  }

  // ---------------------------------------------------------------------------
  // Workspace CRUD (REST endpoints — not event-based)
  // ---------------------------------------------------------------------------

  async getWorkspace(): Promise<Workspace> {
    return this.request<Workspace>(`/v1/workspaces/${this.workspaceId}`, { signal: AbortSignal.timeout(15_000) });
  }

  async updateWorkspace(updates: { name?: string; settings?: Record<string, unknown>; browserfabric_api_key?: string; require_login?: boolean }): Promise<Workspace> {
    return this.request<Workspace>(`/v1/workspaces/${this.workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  }

  // ---------------------------------------------------------------------------
  // Team — human members (enforced-login v1.0)
  // ---------------------------------------------------------------------------

  /** Who am I in this workspace? Drives client-side gating of admin UI. */
  async getMe(): Promise<WorkspaceMe> {
    return this.request<WorkspaceMe>(`/v1/workspaces/${this.requireWorkspace()}/me`);
  }

  async getTeam(): Promise<TeamMember[]> {
    return this.request<TeamMember[]>(`/v1/workspaces/${this.requireWorkspace()}/team`);
  }

  async addTeamMember(email: string, role: WorkspaceRole): Promise<{ email: string; role: string }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/team`, {
      method: 'POST',
      body: JSON.stringify({ email, role }),
    });
  }

  async updateTeamMember(email: string, role: WorkspaceRole): Promise<{ email: string; role: string }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/team/${encodeURIComponent(email)}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    });
  }

  async removeTeamMember(email: string): Promise<{ email: string; removed: boolean }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/team/${encodeURIComponent(email)}`, {
      method: 'DELETE',
    });
  }

  // ---------------------------------------------------------------------------
  // Invites — tokenized invitation links (owner/admin). The invitee-side
  // accept flow lives in lib/invite-api.ts (public endpoints, no workspace
  // credentials involved).
  // ---------------------------------------------------------------------------

  /** Create an invite. With `email` it is single-use, bound to that address,
   * and the backend emails them the link (best-effort — check `emailSent`).
   * Without, it's an open shareable link. */
  async createInvite(role: WorkspaceRole, email?: string): Promise<TeamInvite & { emailSent: boolean }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/invites`, {
      method: 'POST',
      body: JSON.stringify(email ? { email, role } : { role }),
    });
  }

  async listInvites(): Promise<TeamInvite[]> {
    return this.request<TeamInvite[]>(`/v1/workspaces/${this.requireWorkspace()}/invites`);
  }

  async revokeInvite(inviteId: string): Promise<{ inviteId: string; revoked: boolean }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/invites/${inviteId}`, {
      method: 'DELETE',
    });
  }

  // ---------------------------------------------------------------------------
  // Nodes — devices running the launcher daemon (connect-a-node)
  // ---------------------------------------------------------------------------

  /** List the workspace's connected nodes with live status. */
  async listNodes(): Promise<WorkspaceNode[]> {
    return this.request<WorkspaceNode[]>(`/v1/nodes?network=${this.requireWorkspace()}`);
  }

  /** Mint a short-lived, single-use pairing code (owner/admin only). */
  async createPairingCode(): Promise<PairingCode> {
    return this.request<PairingCode>(`/v1/workspaces/${this.requireWorkspace()}/pairing-codes`, {
      method: 'POST',
    });
  }

  /**
   * Whether a pairing code was used yet (only its creator may ask). A device
   * that was already paired keeps its node id when it redeems a new code, so
   * this — not a new entry in the node list — is how such a pairing shows.
   */
  async getPairingCodeStatus(code: string): Promise<{ redeemed: boolean; redeemedAt?: string | null; nodeId: string | null; expired: boolean }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/pairing-codes/${encodeURIComponent(code)}`);
  }

  /** Queue a remote agent-management command for a node (owner/admin only). */
  async enqueueNodeCommand(
    nodeId: string,
    action: 'login_start' | 'login_status' | 'login_input' | 'login_cancel' | 'credential_key' | 'create_agent' | 'configure_agent' | 'start_agent' | 'stop_agent' | 'remove_agent' | 'detect_runtimes' | 'list_dir' | 'probe_agent' | 'list_models' | 'list_local_sessions' | 'import_local_session',
    args: Record<string, unknown> = {},
  ): Promise<NodeCommand> {
    return this.request<NodeCommand>(`/v1/nodes/${nodeId}/commands`, {
      method: 'POST',
      body: JSON.stringify({ action, args }),
    });
  }

  /** One remote command's status (its result data only for the device's owner). */
  async getNodeCommand(nodeId: string, commandId: string): Promise<NodeCommand> {
    return this.request<NodeCommand>(`/v1/nodes/${nodeId}/commands/${encodeURIComponent(commandId)}`);
  }

  /** Recent remote commands for a node (to show pending/done status). */
  async listNodeCommands(nodeId: string, limit?: number): Promise<NodeCommand[]> {
    return this.request<NodeCommand[]>(`/v1/nodes/${nodeId}/commands${limit ? `?limit=${limit}` : ''}`);
  }

  /** Remove/forget a node from the workspace (owner/admin only). */
  async deleteNode(nodeId: string): Promise<{ nodeId: string; removed: boolean }> {
    return this.request(`/v1/nodes/${nodeId}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------------------
  // Chat-platform integrations (Slack / Telegram bridges) — owner/admin only
  // ---------------------------------------------------------------------------

  async listIntegrations(): Promise<{
    integrations: IntegrationBinding[];
    /** True when this deployment has the official OpenAgents Slack app,
     * enabling one-click "Add to Slack" instead of bring-your-own-app. */
    slackAppConfigured: boolean;
  }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/integrations`);
  }

  /** Authorize URL for the official Slack app's Add-to-Slack flow. */
  async getSlackInstallUrl(): Promise<string> {
    const data = await this.request<{ url: string }>(
      `/v1/workspaces/${this.requireWorkspace()}/integrations/slack/install-url`,
    );
    return data.url;
  }

  async createIntegration(params: {
    platform: 'telegram' | 'slack' | 'lark';
    /** Telegram bot token / Slack xoxb token / Lark App Secret. */
    botToken: string;
    signingSecret?: string;
    defaultAgent?: string;
    name?: string;
    /** Lark/Feishu custom-app fields. */
    appId?: string;
    verificationToken?: string;
    encryptKey?: string;
  }): Promise<IntegrationBinding> {
    const data = await this.request<{ integration: IntegrationBinding }>(
      `/v1/workspaces/${this.requireWorkspace()}/integrations`,
      {
        method: 'POST',
        body: JSON.stringify({
          platform: params.platform,
          bot_token: params.botToken,
          signing_secret: params.signingSecret,
          default_agent: params.defaultAgent,
          name: params.name,
          app_id: params.appId,
          verification_token: params.verificationToken,
          encrypt_key: params.encryptKey,
        }),
      },
    );
    return data.integration;
  }

  async updateIntegration(
    bindingId: string,
    updates: { defaultAgent?: string; name?: string; status?: 'active' | 'disabled' },
  ): Promise<IntegrationBinding> {
    const data = await this.request<{ integration: IntegrationBinding }>(
      `/v1/workspaces/${this.requireWorkspace()}/integrations/${bindingId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          default_agent: updates.defaultAgent,
          name: updates.name,
          status: updates.status,
        }),
      },
    );
    return data.integration;
  }

  async deleteIntegration(bindingId: string): Promise<{ id: string; removed: boolean }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/integrations/${bindingId}`, {
      method: 'DELETE',
    });
  }

  async updateMember(agentName: string, updates: { description?: string; role?: string; enabled_skills?: Record<string, boolean>; display_name?: string; model?: string }): Promise<unknown> {
    return this.request(`/v1/workspaces/${this.workspaceId}/members/${agentName}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  }

  /** Remove an agent (member) from the workspace — works whether it's online or offline. */
  async removeMember(agentName: string): Promise<{ agent_name: string; removed: boolean }> {
    return this.request(`/v1/workspaces/${this.workspaceId}/members/${encodeURIComponent(agentName)}`, {
      method: 'DELETE',
    });
  }

  /** Draft a one-line role description for an agent via the router LLM.
   * Returns the suggestion — the caller reviews and saves via updateMember. */
  async generateMemberDescription(agentName: string): Promise<string> {
    const raw = await this.request<{ agentName: string; description: string }>(
      `/v1/workspaces/${this.workspaceId}/members/${agentName}/generate-description`,
      { method: 'POST' },
    );
    return raw.description || '';
  }

  async getSkillCatalog(): Promise<import('./types').SkillCatalogEntry[]> {
    return this.request<import('./types').SkillCatalogEntry[]>('/v1/workspaces/skill-catalog');
  }

  async installSkill(agentName: string, skillId: string, versionId?: string): Promise<unknown> {
    return this.request(`/v1/workspaces/${this.workspaceId}/members/${agentName}/skills/install`, {
      method: 'POST',
      body: JSON.stringify({ skill_id: skillId, version_id: versionId }),
    });
  }

  async uninstallSkill(agentName: string, skillId: string): Promise<unknown> {
    return this.request(`/v1/workspaces/${this.workspaceId}/members/${agentName}/skills/uninstall`, {
      method: 'POST',
      body: JSON.stringify({ skill_id: skillId }),
    });
  }

  // ── Custom (user-uploaded) skills ──

  /** List this workspace's custom skills. */
  async getCustomSkills(): Promise<WorkspaceCustomSkill[]> {
    const raw = await this.request<{ skills: Record<string, unknown>[] }>(
      `/v1/workspaces/${this.workspaceId}/skills/custom`,
    );
    return (raw.skills || []).map(mapCustomSkill);
  }

  /** Register an already-uploaded file (by file_id) as a custom skill. */
  async registerCustomSkill(meta: {
    fileId: string;
    id?: string;
    name?: string;
    description?: string;
    filename?: string;
  }): Promise<WorkspaceCustomSkill> {
    const raw = await this.request<Record<string, unknown>>(
      `/v1/workspaces/${this.workspaceId}/skills/custom`,
      {
        method: 'POST',
        body: JSON.stringify({
          file_id: meta.fileId,
          id: meta.id,
          name: meta.name,
          description: meta.description,
          filename: meta.filename,
        }),
      },
    );
    return mapCustomSkill(raw);
  }

  /** Upload a .md/.zip file and register it as a custom skill in one call. */
  async uploadCustomSkill(
    file: File,
    meta: { id?: string; name?: string; description?: string },
  ): Promise<WorkspaceCustomSkill> {
    const uploaded = await this.uploadFile(file);
    return this.registerCustomSkill({
      fileId: uploaded.id,
      id: meta.id,
      name: meta.name,
      description: meta.description,
      filename: file.name,
    });
  }

  /** Rolling install+fork ranking. Public, like the rest of registry reads. */
  async getRegistryLeaderboard(
    board: 'community' | 'official',
    window: 7 | 30,
  ): Promise<RegistryLeaderboardEntry[]> {
    const params = new URLSearchParams({ board, window: String(window), limit: '10' });
    const raw = await this.request<{ entries: RegistryLeaderboardEntry[] }>(
      `/v1/registry/leaderboard?${params}`,
    );
    return raw.entries || [];
  }

  /** A private skill's version timeline, newest first. */
  async getCustomSkillVersions(workspaceSkillId: string): Promise<WorkspaceSkillVersion[]> {
    const raw = await this.request<{ versions: Record<string, unknown>[] }>(
      `/v1/workspaces/${this.requireWorkspace()}/skills/custom/${workspaceSkillId}/versions`,
    );
    return (raw.versions || []).map(v => ({
      versionId: v.version_id as string,
      version: v.version as string,
      versionSeq: v.version_seq as number,
      packageType: v.package_type as 'md' | 'zip',
      changelog: (v.changelog as string) || '',
      fileId: v.file_id as string,
      createdBy: v.created_by as string | undefined,
      createdAt: v.created_at as string | undefined,
    }));
  }

  /** Upload a file and pin it as the skill's next immutable private version. */
  async createCustomSkillVersion(
    workspaceSkillId: string,
    file: File,
    changelog: string,
  ): Promise<WorkspaceSkillVersion> {
    const uploaded = await this.uploadFile(file);
    const raw = await this.request<Record<string, unknown>>(
      `/v1/workspaces/${this.requireWorkspace()}/skills/custom/${workspaceSkillId}/versions`,
      { method: 'POST', body: JSON.stringify({ file_id: uploaded.id, changelog }) },
    );
    return {
      versionId: raw.version_id as string,
      version: raw.version as string,
      versionSeq: 0,
      packageType: 'md',
      changelog: (raw.changelog as string) || '',
      fileId: uploaded.id,
    };
  }

  /** Take a published skill off the registry, or list it again. */
  async setRegistrySkillVisibility(skillId: string, visibility: 'public' | 'unlisted'): Promise<unknown> {
    return this.request(`/v1/registry/skills/${skillId}/visibility`, {
      method: 'POST',
      body: JSON.stringify({ visibility }),
    });
  }

  /** Withdraw one published version; it stays visible in the public history. */
  async yankRegistryVersion(skillId: string, versionId: string): Promise<unknown> {
    return this.request(`/v1/registry/skills/${skillId}/versions/${versionId}/yank`, { method: 'POST' });
  }

  /** Search public skills. The endpoint is intentionally usable without login. */
  async getRegistrySkills(query = '', category?: string): Promise<RegistrySkill[]> {
    const params = new URLSearchParams();
    if (query.trim()) params.set('q', query.trim());
    if (category && category !== 'all' && category !== 'custom') params.set('category', category);
    params.set('limit', '100');
    const raw = await this.request<{ skills: RegistrySkill[] }>(`/v1/registry/skills?${params}`);
    return raw.skills || [];
  }

  async getRegistrySkill(namespace: string, slug: string): Promise<RegistrySkill> {
    return this.request<RegistrySkill>(
      `/v1/registry/skills/${encodeURIComponent(namespace)}/${encodeURIComponent(slug)}`,
    );
  }

  async publishWorkspaceSkill(
    workspaceSkillId: string,
    options: { license: string; version?: string; changelog?: string },
  ): Promise<RegistrySkill> {
    return this.request<RegistrySkill>(
      `/v1/workspaces/${this.requireWorkspace()}/skills/${workspaceSkillId}/publish`,
      {
        method: 'POST',
        body: JSON.stringify({
          license_spdx: options.license,
          version: options.version,
          changelog: options.changelog || 'Initial public release',
        }),
      },
    );
  }

  async forkRegistrySkill(skillId: string, versionId?: string): Promise<WorkspaceCustomSkill> {
    const raw = await this.request<Record<string, unknown>>(`/v1/registry/skills/${skillId}/fork`, {
      method: 'POST',
      body: JSON.stringify({ workspace_id: this.requireWorkspace(), version_id: versionId }),
    });
    // The fork response is intentionally compact. Refreshing getCustomSkills()
    // supplies the full file and version metadata to the UI.
    return mapCustomSkill({
      ...raw,
      id: raw.slug,
      workspace_skill_id: raw.id,
      package_type: 'md',
      source_type: 'workspace_file',
    });
  }

  async updateChannel(channelName: string, updates: { title?: string; status?: string; starred?: boolean; pinned?: boolean; isChannel?: boolean; masterAgent?: string; responseMode?: 'proactive' | 'passive'; orchestrationMode?: string; orchestrationInstruction?: string | null; workflowId?: string | null }): Promise<unknown> {
    // Map camelCase fields → snake_case for the backend.
    const { masterAgent, responseMode, orchestrationMode, orchestrationInstruction, workflowId, isChannel, ...rest } = updates;
    const body: Record<string, unknown> = { ...rest };
    if (isChannel !== undefined) body.is_channel = isChannel;
    if (masterAgent !== undefined) body.master_agent = masterAgent;
    if (orchestrationMode !== undefined) body.orchestration_mode = orchestrationMode;
    if (responseMode !== undefined) body.response_mode = responseMode;
    if (orchestrationInstruction !== undefined) body.orchestration_instruction = orchestrationInstruction;
    if (workflowId !== undefined) body.workflow_id = workflowId ?? '';
    return this.request(`/v1/workspaces/${this.workspaceId}/channels/${channelName}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  // ---------------------------------------------------------------------------
  // Network discovery
  // ---------------------------------------------------------------------------

  /** Discover agents, channels, and resources in the network. */
  async discover(readAt?: Record<string, number>): Promise<NetworkDiscovery> {
    const params = new URLSearchParams({ network: this.workspaceId });
    if (readAt) params.set('read_at', JSON.stringify(Object.fromEntries(Object.entries(readAt).filter(([id]) => !id.startsWith('dm:')).slice(-100))));
    return this.request<NetworkDiscovery>(`/v1/discover?${params}`, { signal: AbortSignal.timeout(15_000) });
  }

  /** Get network profile metadata. */
  async networkProfile(): Promise<NetworkProfile> {
    return this.request<NetworkProfile>(`/v1/profile?network=${this.workspaceId}`);
  }

  // ---------------------------------------------------------------------------
  // Channels (sessions) — via ONM events
  // ---------------------------------------------------------------------------

  /** Create a new channel (thread) by emitting a network.channel.create event. */
  async createChannel(opts: {
    title?: string;
    /** The title was typed by the person, so first-message auto-titling must not replace it. */
    titleManuallySet?: boolean;
    creatorId?: string;
    master?: string;
    participants?: string[];
    humanParticipants?: string[];
    resumeFrom?: string;
    /** v1.1 M1: 'private' = only invited people see the thread (default: workspace). */
    visibility?: ChannelVisibility;
    /** v1.1 M1: the person directing the thread (normally its creator). */
    directorEmail?: string;
    /** v1.1 permission model: security groups granted on the new thread. */
    groups?: string[];
  } = {}): Promise<WorkspaceSession> {
    const event = await this.sendEvent({
      type: 'network.channel.create',
      source: opts.creatorId ? `human:${opts.creatorId}` : 'human:user',
      target: 'core',
      payload: {
        ...(opts.creatorId && { sender_id: opts.creatorId }),
        ...(opts.title && { title: opts.title }),
        ...(opts.title && opts.titleManuallySet && { title_manually_set: true }),
        ...(opts.master && { master: opts.master }),
        ...(opts.participants && { participants: opts.participants }),
        ...(opts.humanParticipants?.length && { human_participants: opts.humanParticipants }),
        ...(opts.resumeFrom && { resume_from: opts.resumeFrom }),
        ...(opts.visibility && { visibility: opts.visibility }),
        ...(opts.directorEmail && { director_email: opts.directorEmail }),
        ...(opts.groups && opts.groups.length ? { groups: opts.groups } : {}),
      },
    });

    // Build a WorkspaceSession from the event response
    const channelName = (event.metadata?.channel_name as string) || '';
    return {
      sessionId: channelName,
      workspaceId: this.workspaceId,
      createdBy: event.source,
      title: opts.title
        || (opts.participants && opts.participants.length
          ? `New Thread with ${opts.participants[0]}${opts.participants.length > 1 ? ` +${opts.participants.length - 1}` : ''}`
          : 'New Thread'),
      status: 'active',
      starred: false,
      participants: opts.participants || [],
      master: opts.master || null,
      orchestrationMode: 'dynamic',
      orchestrationInstruction: null,
      workflowId: null,
      createdAt: new Date(event.timestamp).toISOString(),
      lastEventAt: null,
      visibility: (event.metadata?.visibility as ChannelVisibility) || opts.visibility || 'workspace',
      ownerEmail: (event.metadata?.owner_email as string) || null,
      directorEmail: opts.directorEmail || null,
    };
  }

  /** Add an agent to an existing channel. */
  async addChannelParticipant(channelName: string, agentName: string): Promise<void> {
    await this.sendEvent({
      type: 'network.channel.join',
      source: 'human:user',
      target: `channel/${channelName}`,
      payload: { channel: channelName, agent_name: agentName },
    });
  }

  /** Remove an agent from an existing channel. */
  async removeChannelParticipant(channelName: string, agentName: string): Promise<void> {
    await this.sendEvent({
      type: 'network.channel.leave',
      source: 'human:user',
      target: `channel/${channelName}`,
      payload: { channel: channelName, agent_name: agentName },
    });
  }

  // ---------------------------------------------------------------------------
  // Voice commands (monitor view) — optional; off unless the server has a speech server set up
  // ---------------------------------------------------------------------------

  async getVoiceConfig(): Promise<{ enabled: boolean }> {
    return this.request<{ enabled: boolean }>(`/v1/voice/config?network=${encodeURIComponent(this.requireWorkspace())}`);
  }

  /** One spoken phrase plus what is on screen → what was heard and one action to carry out. */
  async voiceCommand(audio: Blob, context: VoiceScreen, signal?: AbortSignal): Promise<VoiceResult> {
    const form = new FormData();
    form.append('file', audio, 'command.wav');
    form.append('context', JSON.stringify(context));
    form.append('network', this.requireWorkspace());
    const headers: Record<string, string> = {};
    if (this.token) headers['X-Workspace-Token'] = this.token;
    if (this.bearerToken) headers['Authorization'] = `Bearer ${this.bearerToken}`;
    const res = await fetch(`${API_URL}/v1/voice/command`, { method: 'POST', body: form, headers, cache: 'no-store', signal });
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return (await res.json()).data as VoiceResult;
  }

  // ---------------------------------------------------------------------------
  // Messages — via ONM events
  // ---------------------------------------------------------------------------

  /** Send a chat message by emitting a workspace.message.posted event. */
  async sendMessage(
    channelName: string,
    content: string,
    senderName = 'user',
    mentions?: string[],
    attachments?: { fileId: string; filename: string; contentType: string; url: string }[],
    senderId?: string,
    /** Emails of people @mentioned — the backend notifies each of them. */
    mentionedHumans?: string[],
    replyTo?: string,
    /** Extra event metadata, e.g. `yumi_setup` for a setup choice tapped in a Yumi message. */
    metadata?: Record<string, unknown>,
    /** The same key on a retry stores the message once, however many attempts reach the server. */
    idempotencyKey?: string,
  ): Promise<ONMEvent> {
    return this.sendEvent({
      idempotencyKey,
      type: 'workspace.message.posted',
      source: `human:${senderId || senderName}`,
      target: `channel/${channelName}`,
      payload: {
        content,
        sender_type: 'human',
        ...(senderId ? { sender_id: senderId } : {}),
        ...(senderId?.includes('@') ? { sender_email: senderId } : {}),
        sender_name: senderName,
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(mentions && mentions.length > 0 ? { mentions } : {}),
        ...(mentionedHumans && mentionedHumans.length > 0 ? { mentioned_humans: mentionedHumans } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      },
      ...(metadata ? { metadata } : {}),
      visibility: 'channel',
    });
  }

  /**
   * Send a direct message (DM) to one agent or human.
   *
   * DMs are events with visibility 'direct' targeted at the recipient's
   * address (openagents:<name> / human:<id>) instead of a channel. The
   * explicit target_agents metadata is REQUIRED for agent recipients: the
   * backend router only computes routing for channel targets, and adapters
   * treat an un-targeted human message as broadcast — without the list every
   * agent in the workspace would pick the DM up. The sender address is the
   * viewer's own DM address (`human:<email>` for signed-in people, legacy
   * `human:user` otherwise — see lib/dm.ts); the backend re-derives it from
   * the session for signed-in people so the pair stays private to the two.
   */
  async sendDirectMessage(
    counterpart: string,
    content: string,
    senderName = 'user',
    senderId?: string,
    source = 'human:user',
    replyTo?: string,
    metadata?: Record<string, unknown>,
    attachments?: { fileId: string; filename: string; contentType: string; url: string }[],
    /** See sendMessage. */
    idempotencyKey?: string,
  ): Promise<ONMEvent> {
    const isAgent = counterpart.startsWith('openagents:');
    return this.sendEvent({
      idempotencyKey,
      type: 'workspace.message.posted',
      source,
      target: counterpart,
      payload: {
        content,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        sender_type: 'human',
        ...(senderId ? { sender_id: senderId } : {}),
        ...(senderId?.includes('@') ? { sender_email: senderId } : {}),
        sender_name: senderName,
      },
      metadata: {
        ...metadata,
        target_agents: isAgent
          ? [counterpart.replace(/^openagents:/, '')]
          : ['__no_response__'],
      },
      visibility: 'direct',
    });
  }

  /**
   * Poll messages for a channel (session) via the event API.
   * Returns WorkspaceMessage[] for component compatibility.
   */
  async pollMessages(channelName: string, after?: string): Promise<MessagePollResponse> {
    const result = await this.pollEvents({
      channel: channelName,
      type: 'workspace.message',
      after,
      limit: 200,
    });

    return {
      messages: result.events.map(eventToMessage),
      hasMore: result.has_more,
    };
  }

  // ---------------------------------------------------------------------------
  // Composing signal — notify backend that a user is typing
  // ---------------------------------------------------------------------------

  async sendComposing(channelName: string): Promise<void> {
    try {
      await this.request<unknown>('/v1/composing', {
        method: 'POST',
        body: JSON.stringify({ network: this.workspaceId, channel: channelName }),
      });
    } catch {
      // Fire-and-forget
    }
  }

  // ---------------------------------------------------------------------------
  // Agent control — mode changes etc.
  // ---------------------------------------------------------------------------

  /** Send a control event to an agent (e.g. mode change). */
  async sendAgentControl(
    agentName: string,
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<ONMEvent> {
    return this.sendEvent({
      type: 'workspace.agent.control',
      source: 'human:user',
      target: `openagents:${agentName}`,
      payload: { action, ...params },
      visibility: 'direct',
    });
  }

  // ---------------------------------------------------------------------------
  // Files
  // ---------------------------------------------------------------------------

  /**
   * Upload a file to workspace shared storage.
   *
   * XHR rather than fetch for one reason: `upload.onprogress`. A fetch request
   * body is opaque once it's handed over, so there is no way to tell a 40MB
   * upload apart from a stalled one — and the grid draws a progress bar over
   * the file while it goes up.
   */
  uploadFile(
    file: File,
    channelName?: string,
    options?: {
      /** Fraction uploaded, 0–1. Never fires if the browser can't measure it. */
      onProgress?: (fraction: number) => void;
      signal?: AbortSignal;
      /** Explicit destination; empty string means workspace root. */
      folder?: string;
    },
  ): Promise<WorkspaceFile> {
    const formData = new FormData();
    const explicitFolder = options?.folder !== undefined;
    if (explicitFolder) {
      formData.append('files', file, file.name.split('/').pop() || file.name);
      formData.append('path', options.folder!);
      formData.append('on_conflict', 'rename');
    } else {
      formData.append('file', file);
    }
    formData.append('network', this.workspaceId);
    if (channelName) formData.append('channel_name', channelName);

    return new Promise<WorkspaceFile>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_URL}/v1/files${explicitFolder ? '/upload' : ''}`);
      if (this.token) xhr.setRequestHeader('X-Workspace-Token', this.token);
      if (this.bearerToken) xhr.setRequestHeader('Authorization', `Bearer ${this.bearerToken}`);

      if (options?.onProgress) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && e.total > 0) options.onProgress!(e.loaded / e.total);
        };
      }

      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(`Upload failed: ${xhr.responseText || xhr.statusText}`));
          return;
        }
        try {
          const data = JSON.parse(xhr.responseText).data;
          const uploaded = explicitFolder ? data.files?.[0] : data;
          if (!uploaded) {
            reject(new Error(data.skipped?.[0]?.detail || data.skipped?.[0]?.reason || 'Upload failed'));
            return;
          }
          resolve(mapFileResponse(uploaded));
        } catch {
          reject(new Error('Upload failed: malformed response'));
        }
      };
      xhr.onerror = () => reject(new Error('Upload failed: network error'));
      xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));

      if (options?.signal) {
        if (options.signal.aborted) {
          reject(new DOMException('Upload cancelled', 'AbortError'));
          return;
        }
        options.signal.addEventListener('abort', () => xhr.abort(), { once: true });
      }

      xhr.send(formData);
    });
  }

  /**
   * List every file in the workspace.
   *
   * The endpoint pages at 50 by default and caps at 200, but the Files view
   * derives the whole folder tree from this list — a partial page silently
   * drops folders and makes their counts shrink as new files arrive, so we
   * walk the pages until we have them all.
   */
  async listFiles(): Promise<{ files: WorkspaceFile[]; total: number; storage?: WorkspaceFileStorage }> {
    const PAGE_SIZE = 200; // the endpoint's hard ceiling
    const MAX_PAGES = 25;  // 5k files: a backstop, not an expected limit
    const files: WorkspaceFile[] = [];
    let total = 0;
    let storage: WorkspaceFileStorage | undefined;

    for (let page = 0; page < MAX_PAGES; page++) {
      const raw = await this.request<{
        files: Record<string, unknown>[];
        total: number;
        storage?: { used_bytes: number; active_bytes: number; trash_bytes: number; limit_bytes: number | null };
      }>(
        `/v1/files?network=${this.workspaceId}&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`
      );
      total = raw.total;
      if (page === 0 && raw.storage) {
        storage = {
          usedBytes: raw.storage.used_bytes,
          activeBytes: raw.storage.active_bytes,
          trashBytes: raw.storage.trash_bytes,
          limitBytes: raw.storage.limit_bytes,
        };
      }
      files.push(...raw.files.map(mapFileResponse));
      if (raw.files.length < PAGE_SIZE || files.length >= total) break;
    }

    return { files, total, storage };
  }

  /** Download bytes as the signed-in viewer, including for headerless image elements. */
  async fetchFile(fileId: string, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string,string> = {};
    if (this.token) headers['X-Workspace-Token'] = this.token;
    if (this.bearerToken) headers.Authorization = `Bearer ${this.bearerToken}`;
    const response = await fetch(`${API_URL}/v1/files/${encodeURIComponent(fileId)}`, { headers, signal, cache: 'no-store' });
    if (!response.ok) throw new FileFetchError(response.status);
    return response;
  }

  /**
   * Save a file. Downloads must carry the viewer's bearer credentials, never a
   * bare navigation. Without a known name, the server's Content-Disposition
   * names it.
   */
  async downloadFile(fileId: string, filename?: string): Promise<void> {
    const response = await this.fetchFile(fileId);
    const name = filename || dispositionFilename(response.headers.get('content-disposition'));
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name?.split('/').pop() || 'download';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  /** Get the download URL for a file. */
  getFileUrl(fileId: string): string {
    const params = new URLSearchParams();
    if (this.token) params.set('token', this.token);
    const qs = params.toString();
    return `${API_URL}/v1/files/${fileId}${qs ? `?${qs}` : ''}`;
  }

  /** Delete a file. */
  async deleteFile(fileId: string): Promise<void> {
    await this.request<unknown>(`/v1/files/${fileId}`, { method: 'DELETE' });
  }

  /**
   * Folders are a path prefix on `filename`, not rows of their own, so these
   * rewrite or soft-delete every record under the prefix server-side.
   */
  async createFolder(path: string): Promise<void> {
    await this.request<unknown>('/v1/files/folders', {
      method: 'POST',
      body: JSON.stringify({ network: this.workspaceId, path }),
    });
  }

  async renameFolder(path: string, newPath: string): Promise<void> {
    await this.request<unknown>('/v1/files/folders', {
      method: 'PATCH',
      body: JSON.stringify({ network: this.workspaceId, path, new_path: newPath }),
    });
  }

  async deleteFolder(path: string): Promise<void> {
    const params = new URLSearchParams({ network: this.workspaceId, path });
    await this.request<unknown>(`/v1/files/folders?${params}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------------------
  // Trash
  //
  // Deleting is soft: files and folders land here first and can be put back.
  // The unit is the delete action, not the file — a deleted folder is one entry
  // holding its files — so restore and purge take `trashId`s, never file ids.
  // ---------------------------------------------------------------------------

  /**
   * Move files and/or folders to the trash.
   *
   * Preferred over `deleteFile`/`deleteFolder`: those routes predate the trash
   * and record no timestamp or grouping, so what they delete comes back as one
   * loose row per file, undated and unrestorable as a unit.
   */
  async moveToTrash(target: { fileIds?: string[]; paths?: string[] }): Promise<void> {
    await this.request<unknown>('/v1/files/trash', {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        file_ids: target.fileIds ?? [],
        paths: target.paths ?? [],
      }),
    });
  }

  /** What's in the trash, newest first. Paged for the same reason as listFiles. */
  async listTrash(): Promise<{
    entries: TrashEntry[];
    total: number;
    fileTotal: number;
    sizeTotal: number;
  }> {
    const PAGE_SIZE = 500; // the endpoint's hard ceiling
    const MAX_PAGES = 10;
    const entries: TrashEntry[] = [];
    let total = 0;
    let fileTotal = 0;
    let sizeTotal = 0;

    for (let page = 0; page < MAX_PAGES; page++) {
      const raw = await this.request<{
        entries: Record<string, unknown>[];
        total: number;
        file_total: number;
        size_total: number;
      }>(
        `/v1/files/trash?network=${this.workspaceId}&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`
      );
      total = raw.total;
      fileTotal = raw.file_total;
      sizeTotal = raw.size_total;
      entries.push(...raw.entries.map(mapTrashEntry));
      if (raw.entries.length < PAGE_SIZE || entries.length >= total) break;
    }

    return { entries, total, fileTotal, sizeTotal };
  }

  /**
   * Put trash entries back where they were.
   *
   * A name taken in the meantime doesn't fail the restore — the file lands
   * beside its replacement as "report (2).pdf" — so `renamedCount` is what the
   * caller needs to say so rather than claiming an exact restore.
   */
  async restoreFromTrash(trashIds: string[]): Promise<{ restoredCount: number; renamedCount: number }> {
    const data = await this.request<{
      entries: { renamed_count?: number }[];
      restored_count: number;
    }>('/v1/files/trash/restore', {
      method: 'POST',
      body: JSON.stringify({ network: this.workspaceId, trash_ids: trashIds }),
    });
    return {
      restoredCount: data.restored_count ?? 0,
      renamedCount: (data.entries ?? []).reduce((n, e) => n + (e.renamed_count ?? 0), 0),
    };
  }

  /** Destroy trash entries — records and stored bytes. `all` is Empty Trash. */
  async purgeTrash(target: { trashIds?: string[]; all?: boolean }): Promise<void> {
    await this.request<unknown>('/v1/files/trash/purge', {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        trash_ids: target.trashIds ?? [],
        all: target.all ?? false,
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // Knowledge Base
  // ---------------------------------------------------------------------------

  async listKnowledgeFolders(): Promise<string[]> {
    const result = await this.request<{ folders: string[] }>(`/v1/knowledge-folders?network=${this.workspaceId}`);
    return result.folders;
  }

  async createKnowledgeFolder(path: string): Promise<void> {
    await this.request('/v1/knowledge-folders', { method: 'POST', body: JSON.stringify({ network: this.workspaceId, path }) });
  }

  async listKnowledge(): Promise<{ entries: KnowledgeEntry[]; total: number }> {
    const entries: KnowledgeEntry[] = [];
    let total = 0;
    do {
      const raw = await this.request<{ entries: Record<string, unknown>[]; total: number }>(
        `/v1/knowledge?network=${this.workspaceId}&limit=100&offset=${entries.length}`);
      entries.push(...(raw.entries || []).map(mapKnowledgeEntry));
      total = raw.total || 0;
      if (!raw.entries?.length) break;
    } while (entries.length < total);
    return { entries, total };
  }

  async getKnowledgeEntry(entryId: string): Promise<KnowledgeEntry & { content: string }> {
    const raw = await this.request<Record<string, unknown>>(`/v1/knowledge/${entryId}`);
    return { ...mapKnowledgeEntry(raw), content: (raw.content || '') as string };
  }

  async createKnowledge(params: { title: string; content: string; folderPath?: string; description?: string; visibility?: ArtifactVisibility }): Promise<KnowledgeEntry> {
    const raw = await this.request<Record<string, unknown>>('/v1/knowledge', {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        title: params.title,
        content: params.content,
        folder_path: params.folderPath || "",
        description: params.description || null,
        ...(params.visibility ? { visibility: params.visibility } : {}),
        source: 'human:user',
      }),
    });
    return mapKnowledgeEntry(raw);
  }

  async updateKnowledge(entryId: string, params: { title?: string; content?: string; folderPath?: string; description?: string; visibility?: ArtifactVisibility }): Promise<KnowledgeEntry> {
    const raw = await this.request<Record<string, unknown>>(`/v1/knowledge/${entryId}`, {
      method: 'PUT',
      body: JSON.stringify({
        network: this.workspaceId,
        ...params.title !== undefined && { title: params.title },
        ...params.content !== undefined && { content: params.content },
        ...params.folderPath !== undefined && { folder_path: params.folderPath },
        ...params.description !== undefined && { description: params.description },
        ...params.visibility !== undefined && { visibility: params.visibility },
        source: 'human:user',
      }),
    });
    return mapKnowledgeEntry(raw);
  }

  async deleteKnowledge(entryId: string): Promise<void> {
    await this.request<unknown>(`/v1/knowledge/${entryId}?network=${this.workspaceId}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------------------
  // Browser
  // ---------------------------------------------------------------------------

  /** Map raw backend tab object to BrowserTab. */
  private mapTab(t: Record<string, unknown>): BrowserTab {
    return {
      id: t.id as string,
      url: t.url as string,
      title: (t.title as string) || null,
      status: t.status as string,
      createdBy: (t.created_by as string) || 'unknown',
      sharedWith: (t.shared_with as string[]) || [],
      artifactChannels: (t.artifact_channels as string[]) || [],
      liveUrl: (t.live_url as string) || null,
      sessionId: (t.session_id as string) || null,
      contextId: (t.context_id as string) || null,
      contextName: (t.context_name as string) || null,
      kind: t.context_id ? 'permanent' : 'temporary',
      activity: (t.activity as BrowserTab['activity']) || null,
      createdAt: (t.created_at as string) || null,
      lastActiveAt: (t.last_active_at as string) || null,
      asleep: Boolean(t.asleep),
      connectionStatus: t.connection_status as BrowserTab['connectionStatus'],
    };
  }

  private mapTabLimits(l: Record<string, unknown> | undefined): BrowserTabLimits | null {
    if (!l) return null;
    const pair = (v: unknown) => {
      const o = (v || {}) as { used?: number; max?: number };
      return { used: o.used ?? 0, max: o.max ?? 0 };
    };
    const permanent = pair(l.permanent);
    const temporary = pair(l.temporary);
    const idleMinutes = (l.idle_minutes as number) || (l.temporary_idle_minutes as number) || 15;
    const concurrent = l.concurrent
      ? pair(l.concurrent)
      : { used: permanent.used + temporary.used, max: Math.max(permanent.max, temporary.max) };
    return { concurrent, idleMinutes, permanent, temporary, temporaryIdleMinutes: idleMinutes };
  }

  /** Map raw backend context object to BrowserPersistentContext. */
  private mapContext(c: Record<string, unknown>): BrowserPersistentContext {
    return {
      id: c.id as string,
      name: c.name as string,
      domain: (c.domain as string) || null,
      status: (c.status as string) || 'active',
      createdBy: (c.created_by as string) || 'unknown',
      sharedWith: (c.shared_with as string[]) || [],
      createdAt: (c.created_at as string) || null,
      lastUsedAt: (c.last_used_at as string) || null,
    };
  }

  /** List active browser tabs, with the per-kind quota the workspace's key allows. */
  async listBrowserTabs(status: 'active' | 'closed' = 'active'): Promise<{ tabs: BrowserTab[]; total: number; limits: BrowserTabLimits | null }> {
    const result = await this.request<{ tabs: unknown[]; total: number; limits?: Record<string, unknown> }>(
      `/v1/browser/tabs?network=${this.workspaceId}${status === 'closed' ? '&status=closed' : ''}`
    );
    return {
      tabs: (result.tabs as Record<string, unknown>[]).map((t) => this.mapTab(t)),
      total: result.total,
      limits: this.mapTabLimits(result.limits),
    };
  }

  /**
   * Open a new browser tab.
   * - `contextId`: wake a saved (permanent) tab with its login state.
   * - `persistent`: open a brand-new *permanent* tab (a context is created for
   *   it right away, named `name` or after the site).
   * Neither → a temporary tab.
   */
  async openBrowserTab(
    url = 'about:blank',
    opts: { contextId?: string; persistent?: boolean; name?: string } | string = {},
  ): Promise<BrowserTab> {
    const o = typeof opts === 'string' ? { contextId: opts } : opts;
    const body: Record<string, unknown> = { url, network: this.workspaceId, source: 'human:user' };
    if (o.contextId) body.context_id = o.contextId;
    if (o.persistent && !o.contextId) {
      body.persistent = true;
      if (o.name?.trim()) body.name = o.name.trim();
    }
    const result = await this.request<Record<string, unknown>>('/v1/browser/tabs', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return this.mapTab(result);
  }

  /** Read saved browser metadata without reopening a closed session. */
  async getBrowserTab(tabId: string): Promise<BrowserTab> {
    const result = await this.request<Record<string, unknown>>(
      `/v1/browser/tabs/${tabId}?include_closed=true`,
    );
    return this.mapTab(result);
  }

  /** Probe a browser session without waking or replacing it. */
  async validateBrowserTab(tabId: string): Promise<BrowserTab> {
    const result = await this.request<Record<string, unknown>>(
      `/v1/browser/tabs/${tabId}?validate=true`,
    );
    return this.mapTab(result);
  }

  /** Wake the existing saved session and refresh its live-view URL. */
  async reactivateBrowserTab(tabId: string): Promise<BrowserTab> {
    const result = await this.request<Record<string, unknown>>(
      `/v1/browser/tabs/${tabId}/reactivate`, { method: 'POST' },
    );
    return this.mapTab(result);
  }

  /** Explicit replacement, guarded against replacing a newer session. */
  async replaceBrowserTab(tabId: string, expectedSessionId: string | null): Promise<BrowserTab> {
    const query = new URLSearchParams({ confirm_replace: 'true' });
    if (expectedSessionId) query.set('expected_session_id', expectedSessionId);
    const result = await this.request<Record<string, unknown>>(
      `/v1/browser/tabs/${tabId}/reconnect?${query}`, { method: 'POST' },
    );
    return this.mapTab(result);
  }

  /** Reconnect an expired browser tab (creates a new session). */
  async reconnectBrowserTab(tabId: string, reopen = false): Promise<BrowserTab> {
    const result = await this.request<Record<string, unknown>>(
      `/v1/browser/tabs/${tabId}/reconnect${reopen ? "?reopen=true" : ""}`,
      { method: 'POST' },
    );
    return this.mapTab(result);
  }

  async controlBrowserTab(tabId: string, token: string, action: 'claim' | 'renew' | 'release'): Promise<void> {
    await this.request(`/v1/browser/tabs/${tabId}/control`, {
      method: 'POST', body: JSON.stringify({ token, action }),
    });
  }

  async sendBrowserInput(tabId: string, input: {
    token: string; kind: 'click' | 'text' | 'key' | 'scroll';
    x?: number; y?: number; text?: string; key?: string; delta_x?: number; delta_y?: number;
  }): Promise<void> {
    await this.request(`/v1/browser/tabs/${tabId}/input`, { method: 'POST', body: JSON.stringify(input) });
  }

  /** Navigate a browser tab to a new URL (attributed to the human at the keyboard). */
  async navigateBrowserTab(tabId: string, url: string): Promise<BrowserTab> {
    const result = await this.request<Record<string, unknown>>(
      `/v1/browser/tabs/${tabId}/navigate`,
      { method: 'POST', body: JSON.stringify({ url, source: 'human:user' }) },
    );
    return this.mapTab(result);
  }

  /** Close a browser tab. */
  async closeBrowserTab(tabId: string): Promise<void> {
    await this.request<unknown>(`/v1/browser/tabs/${tabId}`, { method: 'DELETE' });
  }

  /** Fetch a browser frame with the current viewer's credentials. */
  async fetchBrowserScreenshot(tabId: string, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.token) headers['X-Workspace-Token'] = this.token;
    if (this.bearerToken) headers.Authorization = `Bearer ${this.bearerToken}`;
    // passive: thumbnails must not keep the tab awake or wake a sleeping tab.
    const response = await fetch(`${this.getBrowserScreenshotUrl(tabId)}&passive=1`, { headers, signal, cache: 'no-store' });
    if (!response.ok) throw new Error(`Browser screenshot failed (${response.status})`);
    return response;
  }

  /** Browser previews default to SD; agent screenshots keep their original resolution. */
  getBrowserScreenshotUrl(tabId: string, quality: 'sd' | 'original' = 'sd'): string {
    return `${API_URL}/v1/browser/tabs/${tabId}/screenshot?quality=${quality}`;
  }

  /** Remove persistent state from a browser tab (revert to temporal). */
  async unpersistBrowserTab(tabId: string): Promise<BrowserTab> {
    const result = await this.request<Record<string, unknown>>(
      `/v1/browser/tabs/${tabId}/unpersist`,
      { method: 'POST' },
    );
    return this.mapTab(result);
  }

  /** Mark a browser tab as persistent (saves cookies/storage for reuse). */
  async persistBrowserTab(tabId: string, name: string): Promise<{ tab: BrowserTab; context: BrowserPersistentContext }> {
    const result = await this.request<{ tab: Record<string, unknown>; context: Record<string, unknown> }>(
      `/v1/browser/tabs/${tabId}/persist`,
      { method: 'POST', body: JSON.stringify({ name }) },
    );
    return { tab: this.mapTab(result.tab), context: this.mapContext(result.context) };
  }

  /** List persistent browser contexts (saved sessions). */
  async listBrowserContexts(): Promise<{ contexts: BrowserPersistentContext[]; total: number }> {
    const result = await this.request<{ contexts: unknown[]; total: number }>(
      `/v1/browser/contexts?network=${this.workspaceId}`,
    );
    return {
      contexts: (result.contexts as Record<string, unknown>[]).map((c) => this.mapContext(c)),
      total: result.total,
    };
  }

  /** Delete a persistent browser context (removes saved cookies/storage permanently). */
  async deleteBrowserContext(contextId: string): Promise<void> {
    await this.request<unknown>(`/v1/browser/contexts/${contextId}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------------------
  // Agent management (stubs — not yet event-native)
  // ---------------------------------------------------------------------------

  async listAgents(): Promise<WorkspaceAgent[]> {
    const discovery = await this.discover();
    return discovery.agents.map((a) => ({
      agentName: a.address.replace(/^openagents:/, ''),
      displayName: a.display_name || null,
      role: a.role,
      agentType: a.agent_type || null,
      serverHost: a.server_host || null,
      nodeId: a.node_id || null,
      workingDir: a.working_dir || null,
      description: a.description || null,
      enabledSkills: a.enabled_skills || null,
      model: a.model || null,
      status: a.status,
      lastHeartbeatAt: null,
      joinedAt: null,
      builtin: a.builtin ?? false,
    }));
  }

  /** Fetch the catalog of supported agent client types. */
  async getAgentCatalog(): Promise<AgentCatalogEntry[]> {
    // Bounded, so a slow backend fails the attempt (and the caller retries)
    // instead of leaving the add-agent gallery waiting indefinitely.
    const entries = await this.request<AgentCatalogEntry[]>('/v1/agent-catalog', { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    return Array.isArray(entries) ? entries.map(currentCatalogEntry) : entries;
  }

  /** Fetch full detail for one agent type (install/uninstall + supported models). */
  async getAgentCatalogDetail(agentType: string): Promise<AgentCatalogDetail> {
    const cached = this.agentDetailCache.get(agentType);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const promise = this.request<AgentCatalogDetail>(`/v1/agent-catalog/${encodeURIComponent(agentType)}`, {
      signal: AbortSignal.timeout(8_000),
    }).then(currentCatalogEntry);
    this.agentDetailCache.set(agentType, { expiresAt: Date.now() + 60_000, promise });
    try { return await promise; }
    catch (error) {
      if (this.agentDetailCache.get(agentType)?.promise === promise) this.agentDetailCache.delete(agentType);
      throw error;
    }
  }

  /**
   * Interactive credential check for the add-agent form. Without `model`,
   * lists the models the key can use; with `model`, runs a live one-shot
   * completion so the form can show "verified" before the agent is added.
   */
  async modelProbe(params: { provider: string; apiKey: string; baseUrl?: string; model?: string }): Promise<ModelProbeResult> {
    return this.request<ModelProbeResult>('/v1/model-probe', {
      method: 'POST',
      body: JSON.stringify({
        network: this.requireWorkspace(),
        provider: params.provider,
        api_key: params.apiKey,
        ...(params.baseUrl ? { base_url: params.baseUrl } : {}),
        ...(params.model ? { model: params.model } : {}),
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // Model access — saved inference credentials (settings page)
  // ---------------------------------------------------------------------------

  async listModelAccess(): Promise<ModelAccessEntry[]> {
    return this.request<ModelAccessEntry[]>(`/v1/model-access?network=${this.requireWorkspace()}`);
  }

  async createModelAccess(params: { provider: string; apiKey: string; label?: string; baseUrl?: string; createdBy?: string }): Promise<ModelAccessEntry> {
    return this.request<ModelAccessEntry>('/v1/model-access', {
      method: 'POST',
      body: JSON.stringify({
        network: this.requireWorkspace(),
        provider: params.provider,
        api_key: params.apiKey,
        ...(params.label ? { label: params.label } : {}),
        ...(params.baseUrl ? { base_url: params.baseUrl } : {}),
        ...(params.createdBy ? { created_by: params.createdBy } : {}),
      }),
    });
  }

  async deleteModelAccess(accessId: string): Promise<void> {
    await this.request<unknown>(`/v1/model-access/${encodeURIComponent(accessId)}?network=${this.requireWorkspace()}`, {
      method: 'DELETE',
    });
  }

  /** Probe a saved credential: no model → list models; with model → validate. */
  async probeModelAccess(accessId: string, model?: string, protocol?: 'openai' | 'anthropic'): Promise<ModelProbeResult> {
    return this.request<ModelProbeResult>(`/v1/model-access/${encodeURIComponent(accessId)}/probe`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), ...(model ? { model } : {}), ...(protocol ? { protocol } : {}) }),
    });
  }

  async removeAgent(agentName: string): Promise<void> {
    await this.request<unknown>('/v1/remove', {
      method: 'POST',
      body: JSON.stringify({ agent_name: agentName, network: this.workspaceId }),
    });
  }

  // ---------------------------------------------------------------------------
  // Cloud agents
  // ---------------------------------------------------------------------------

  async getCloudProviders(): Promise<CloudAgentProvider[]> {
    const res = await this.request<{ providers: CloudAgentProvider[] }>('/v1/cloud-agents/providers', { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    return res.providers;
  }

  /** The models a cloud agent's own key and endpoint serve (list-mode probe). */
  async listCloudAgentModels(agentName: string): Promise<ModelProbeResult> {
    return this.request<ModelProbeResult>(`/v1/cloud-agents/${encodeURIComponent(agentName)}/models`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace() }),
    });
  }

  async listCloudAgents(): Promise<CloudAgentConfig[]> {
    const res = await this.request<{ cloud_agents: CloudAgentConfig[] }>(
      `/v1/cloud-agents?network=${this.workspaceId}`
    );
    return res.cloud_agents;
  }

  async addCloudAgent(params: {
    agentName: string;
    provider: string;
    model: string;
    apiKey: string;
    baseUrl?: string;
    systemPrompt?: string;
    maxTokens?: number;
  }): Promise<CloudAgentConfig> {
    return this.request<CloudAgentConfig>('/v1/cloud-agents', {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        agent_name: params.agentName,
        provider: params.provider,
        model: params.model,
        api_key: params.apiKey,
        base_url: params.baseUrl || null,
        system_prompt: params.systemPrompt || null,
        max_tokens: params.maxTokens || null,
      }),
    });
  }

  async updateCloudAgent(agentName: string, updates: {
    model?: string;
    apiKey?: string;
    systemPrompt?: string;
    maxTokens?: number;
    status?: string;
  }): Promise<CloudAgentConfig> {
    return this.request<CloudAgentConfig>(`/v1/cloud-agents/${agentName}`, {
      method: 'PATCH',
      body: JSON.stringify({
        network: this.workspaceId,
        ...updates.model !== undefined && { model: updates.model },
        ...updates.apiKey !== undefined && { api_key: updates.apiKey },
        ...updates.systemPrompt !== undefined && { system_prompt: updates.systemPrompt },
        ...updates.maxTokens !== undefined && { max_tokens: updates.maxTokens },
        ...updates.status !== undefined && { status: updates.status },
      }),
    });
  }

  async removeCloudAgent(agentName: string): Promise<void> {
    await this.request<unknown>(`/v1/cloud-agents/${agentName}?network=${this.workspaceId}`, {
      method: 'DELETE',
    });
  }

  // ---------------------------------------------------------------------------
  // Hosted agents (Acenta)
  // ---------------------------------------------------------------------------

  async getHostedProviders(): Promise<HostedAgentProvider[]> {
    const res = await this.request<{ providers: HostedAgentProvider[] }>('/v1/hosted-agents/providers', { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    return res.providers;
  }

  async listHostedAgents(): Promise<HostedAgent[]> {
    const res = await this.request<{ hosted_agents: HostedAgent[] }>(
      `/v1/hosted-agents?network=${this.requireWorkspace()}`
    );
    return res.hosted_agents;
  }

  async launchHostedAgent(displayName: string): Promise<HostedAgent> {
    return this.request<HostedAgent>('/v1/hosted-agents', {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), display_name: displayName, provider: 'acenta' }),
    });
  }

  /** The signed-in user's Acenta agents, marked with whether each is already here. */
  async listMyAcentaAgents(): Promise<AcentaAccount> {
    return this.request<AcentaAccount>(`/v1/hosted-agents/acenta/agents?network=${this.requireWorkspace()}`);
  }

  /** The signed-in user's Acenta balance, this month's spend and each agent's plan. */
  async getMyAcentaUsage(): Promise<AcentaUsage> {
    return this.request<AcentaUsage>(`/v1/hosted-agents/acenta/usage?network=${this.requireWorkspace()}`);
  }

  /** Add one of the user's existing Acenta agents to this workspace. */
  async connectAcentaAgent(id: string): Promise<HostedAgent> {
    return this.request<HostedAgent>(`/v1/hosted-agents/acenta/agents/${encodeURIComponent(id)}/connect`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace() }),
    });
  }

  async removeHostedAgent(agentName: string): Promise<void> {
    await this.request<unknown>(`/v1/hosted-agents/${encodeURIComponent(agentName)}?network=${this.requireWorkspace()}`, {
      method: 'DELETE',
    });
  }

  // ---------------------------------------------------------------------------
  // Agents from other apps (ChatGPT, Grok, Claude, Meta AI) over MCP
  // ---------------------------------------------------------------------------

  async listExternalAgents(): Promise<ExternalAgent[]> {
    const res = await this.request<{ external_agents: ExternalAgent[] }>(
      `/v1/external-agents?network=${this.requireWorkspace()}`
    );
    return res.external_agents;
  }

  async addExternalAgent(agentName: string, app: ExternalAgentApp, displayName?: string): Promise<ExternalAgentSetup> {
    return this.request<ExternalAgentSetup>('/v1/external-agents', {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), agent_name: agentName, app, display_name: displayName || null }),
    });
  }

  /** A fresh link code and setup message, to connect or reconnect the other app. */
  async newExternalAgentLinkCode(agentName: string): Promise<ExternalAgentSetup> {
    return this.request<ExternalAgentSetup>(
      `/v1/external-agents/${encodeURIComponent(agentName)}/link-code?network=${this.requireWorkspace()}`, { method: 'POST' });
  }

  /** Set the wake-up webhook; an empty address clears it. Omit the key to keep the saved one. */
  async setExternalAgentWebhook(agentName: string, url: string, key?: string): Promise<ExternalAgent> {
    return this.request<ExternalAgent>(
      `/v1/external-agents/${encodeURIComponent(agentName)}?network=${this.requireWorkspace()}`, {
        method: 'PATCH',
        body: JSON.stringify({ webhook_url: url, ...(key !== undefined && { webhook_key: key }) }),
      });
  }

  async testExternalAgentWebhook(agentName: string): Promise<{ ok: boolean; status: number | null; error: string | null }> {
    return this.request(
      `/v1/external-agents/${encodeURIComponent(agentName)}/test-webhook?network=${this.requireWorkspace()}`, { method: 'POST' });
  }

  /** Mint a one-time Google OAuth consent URL. Authenticated via headers so
   * the workspace token never appears in a URL (logs, browser history). */
  async getGoogleOAuthUrl(agentName: string, model: string): Promise<{ url: string }> {
    return this.request<{ url: string }>('/v1/cloud-agents/google/auth-url', {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        agent_name: agentName,
        model,
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // Collaborators (email-based sharing)
  // ---------------------------------------------------------------------------

  /** List email-based collaborators for this workspace. */
  async listCollaborators(): Promise<{ collaborators: WorkspaceCollaborator[]; owner: string | null }> {
    return this.request<{ collaborators: WorkspaceCollaborator[]; owner: string | null }>(
      `/v1/workspaces/${this.workspaceId}/collaborators`
    );
  }

  /** Add an email-based collaborator. */
  async addCollaborator(email: string, role: string = 'editor'): Promise<WorkspaceCollaborator> {
    return this.request<WorkspaceCollaborator>(`/v1/workspaces/${this.workspaceId}/collaborators`, {
      method: 'POST',
      body: JSON.stringify({ email, role }),
    });
  }

  /** Remove an email-based collaborator. */
  async removeCollaborator(email: string): Promise<void> {
    await this.request<unknown>(`/v1/workspaces/${this.workspaceId}/collaborators/${encodeURIComponent(email)}`, {
      method: 'DELETE',
    });
  }

  // ---------------------------------------------------------------------------
  // Low-level ONM event API
  // ---------------------------------------------------------------------------

  async recallMessage(messageId: string): Promise<{ recalled: boolean }> {
    return this.request(`/v1/events/${encodeURIComponent(messageId)}/recall?network=${encodeURIComponent(this.requireWorkspace())}`, { method: 'POST' });
  }

  async resolveRoutingChoice(messageId: string, agent: string | null, reclassify = false): Promise<{ status: string; agent?: string }> {
    return this.request(`/v1/events/${encodeURIComponent(messageId)}/routing?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'POST', body: JSON.stringify({ agent, ...(reclassify ? { reclassify: true } : {}) }),
    });
  }

  /**
   * Hand a sent message to several agents at once (a message sent without an
   * @). Agents it already went to are skipped, so a retry after a partial
   * failure dispatches each one once; `results` says how each went.
   */
  async assignRoutingAgents(messageId: string, agents: string[]): Promise<RoutingAssignment> {
    return this.request(`/v1/events/${encodeURIComponent(messageId)}/routing?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'POST', body: JSON.stringify({ agents, reclassify: true }),
    });
  }

  /** Send an event through the mod pipeline. */
  async sendEvent(event: {
    type: string;
    source: string;
    target: string;
    payload?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    visibility?: string;
    /** Messages only: a UUID that makes a resent message a no-op on the server. */
    idempotencyKey?: string;
  }): Promise<ONMEvent> {
    const network = this.requireWorkspace();
    const { idempotencyKey, ...rest } = event;
    return this.request<ONMEvent>('/v1/events', {
      method: 'POST',
      body: JSON.stringify({ ...rest, network, ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}) }),
    });
  }

  /** Poll events from the network. */
  async pollEvents(opts: {
    after?: string;
    before?: string;
    target?: string;
    channel?: string;
    type?: string;
    search?: string;
    sort?: 'asc' | 'desc';
    limit?: number;
    excludeMessageTypes?: string[];
  } = {}): Promise<EventPollResponse> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    if (opts.after) params.set('after', opts.after);
    if (opts.before) params.set('before', opts.before);
    if (opts.target) params.set('target', opts.target);
    if (opts.channel) params.set('channel', opts.channel);
    if (opts.type) params.set('type', opts.type);
    if (opts.search) params.set('search', opts.search);
    if (opts.excludeMessageTypes?.length) params.set('exclude_message_types', opts.excludeMessageTypes.join(','));
    if (opts.sort) params.set('sort', opts.sort);
    if (opts.limit) params.set('limit', String(opts.limit));
    return this.request<EventPollResponse>(`/v1/events?${params}`);
  }

  /**
   * Load message history for a channel (most recent first).
   * Used for initial load and infinite scroll (loading older messages).
   *
   * Intermediate agent output (thinking/status/todos) is excluded so the
   * `limit` window only counts real chat messages — a busy agent can emit
   * hundreds of status events, which would otherwise push the user's own
   * message out of the first page on refresh. Current-step events are
   * re-fetched by the forward poll (which starts after the newest chat
   * message and applies no exclusion).
   */
  async loadMessageHistory(
    channelName: string,
    options?: { before?: string; limit?: number },
  ): Promise<EventPollResponse> {
    return this.pollEvents({
      channel: channelName,
      type: 'workspace.message',
      before: options?.before,
      sort: 'desc',
      limit: options?.limit ?? 50,
      excludeMessageTypes: ['thinking', 'status', 'todos'],
    });
  }

  /** Search messages across all channels. Returns events grouped by channel. */
  async searchMessages(query: string): Promise<{ channelName: string; snippet: string; messageId: string }[]> {
    const result = await this.pollEvents({
      type: 'workspace.message',
      search: query,
      limit: 50,
    });
    return result.events.map((e) => ({
      channelName: e.target.replace(/^channel\//, ''),
      snippet: (e.payload as Record<string, string>)?.content || '',
      messageId: e.id,
    }));
  }

  // ---------------------------------------------------------------------------
  // Agent DM conversations
  // ---------------------------------------------------------------------------

  /** List active agent-to-agent DM conversations. */
  async listConversations(agentFilter?: string, readAt?: Record<string, number>): Promise<DMConversation[]> {
    const params = new URLSearchParams({ network: this.workspaceId });
    if (agentFilter) params.set('agent', agentFilter);
    params.set('limit', '100');
    if (readAt) {
      const markers = Object.entries(readAt).filter(([id]) => id.startsWith('dm:')).sort((a, b) => b[1] - a[1]).slice(0, 100);
      params.set('read_at', JSON.stringify(Object.fromEntries(markers)));
    }
    const result = await this.request<{ conversations: Array<{
      agents: [string, string];
      last_message: { content: string; sender: string; timestamp: number };
      message_count: number;
      pinned?: boolean;
      starred?: boolean;
      unread_count: number | null;
      read_at: number | null;
    }> }>(`/v1/events/conversations?${params}`);
    return result.conversations.map((c) => ({
      agents: c.agents,
      lastMessage: c.last_message,
      messageCount: c.message_count,
      pinned: c.pinned,
      starred: c.starred,
      unreadCount: c.unread_count,
      readAt: c.read_at,
    }));
  }

  /** Poll messages for a DM conversation between two agents. */
  async pollConversation(
    agentA: string,
    agentB: string,
    opts?: { after?: string; before?: string; sort?: 'asc' | 'desc'; limit?: number; excludeMessageTypes?: string[] },
  ): Promise<EventPollResponse> {
    const params = new URLSearchParams({ network: this.workspaceId });
    params.set('conversation', `${agentA},${agentB}`);
    params.set('type', 'workspace.message');
    if (opts?.after) params.set('after', opts.after);
    if (opts?.before) params.set('before', opts.before);
    if (opts?.sort) params.set('sort', opts.sort);
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.excludeMessageTypes?.length) params.set('exclude_message_types', opts.excludeMessageTypes.join(','));
    return this.request<EventPollResponse>(`/v1/events?${params}`);
  }

  // ---------------------------------------------------------------------------
  // Bulk thread previews
  // ---------------------------------------------------------------------------

  /** Fetch the latest message event per channel in a single request. */
  async latestPerChannel(): Promise<{ channels: Record<string, ONMEvent> }> {
    const params = new URLSearchParams({ network: this.workspaceId });
    return this.request<{ channels: Record<string, ONMEvent> }>(`/v1/events/latest-per-channel?${params}`);
  }

  // ---------------------------------------------------------------------------
  // Todos / Tasks
  // ---------------------------------------------------------------------------

  async listTodos(): Promise<{ todos: TodoItem[] }> {
    const params = new URLSearchParams({ network: this.workspaceId, all: 'true' });
    const raw = await this.request<{ todos: Record<string, unknown>[] }>(`/v1/todos?${params}`);
    return {
      todos: (raw.todos || []).map((t): TodoItem => ({
        id: t.id as string,
        content: t.content as string,
        status: t.status as TodoItem['status'],
        assignee: t.assignee as string,
        createdBy: (t.created_by || '') as string,
        channelName: (t.channel_name || '') as string,
        threadId: (t.thread_id || null) as string | null,
        position: (t.position || 0) as number,
        createdAt: (t.created_at || null) as string | null,
        updatedAt: (t.updated_at || null) as string | null,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // Shared issues
  // ---------------------------------------------------------------------------

  private issuePath(suffix = '', params: Record<string, string> = {}): string {
    return `/v1/issues${suffix}?${new URLSearchParams({ network: this.workspaceId, ...params })}`;
  }

  async listIssues(input: { activeOnly?: boolean; assignedToMe?: boolean; assignee?: string; status?: IssueStatus; offset?: number; query?: string; board?: string } = {}): Promise<{ issues: WorkspaceIssue[]; next_offset: number | null }> {
    return this.request(this.issuePath('', {
      ...(input.board ? { board: input.board } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.assignedToMe ? { assigned_to_me: 'true' } : {}),
      ...(input.assignee ? { assignee: input.assignee } : {}),
      ...(input.activeOnly ? { active_only: 'true' } : {}),
      ...(input.query ? { q: input.query } : {}),
      offset: String(input.offset ?? 0),
    }));
  }

  async listIssueBoards(): Promise<IssueBoard[]> {
    const result = await this.request<{ boards: IssueBoard[] }>(this.issuePath('/boards'));
    return result.boards;
  }

  async createIssueBoard(name: string): Promise<IssueBoard> {
    return this.request(this.issuePath('/boards'), { method: 'POST', body: JSON.stringify({ name }) });
  }

  async renameIssueBoard(id: string, name: string): Promise<void> {
    await this.request(this.issuePath(`/boards/${encodeURIComponent(id)}`), { method: 'PATCH', body: JSON.stringify({ name }) });
  }

  /** Deletes the board; its issues move to Team issues. */
  async deleteIssueBoard(id: string): Promise<{ moved_issues: number }> {
    return this.request(this.issuePath(`/boards/${encodeURIComponent(id)}`), { method: 'DELETE' });
  }

  async listIssueLabels(): Promise<string[]> {
    const result = await this.request<{ labels: string[] }>(this.issuePath('/labels'));
    return result.labels;
  }

  async getIssue(id: string): Promise<IssueDetail> {
    const raw = await this.request<IssueDetail>(this.issuePath(`/${encodeURIComponent(id)}`));
    return { ...raw, comments: raw.comments.map(comment => ({ ...comment,
      approval: comment.approval ? this.mapApproval(comment.approval as unknown as Record<string, unknown>) : undefined,
    })) };
  }

  async setIssueAgentSharing(id: string, mode: 'no' | 'yes' | 'approval'): Promise<void> {
    await this.request(this.issuePath(`/${encodeURIComponent(id)}/my-agent-sharing`), { method: 'PATCH', body: JSON.stringify({ mode }) });
  }

  async createIssue(input: { assignee?: string | null; knowledge_ids?: string[]; file_ids?: string[]; title: string; description: string; source: string; source_name?: string; channel_name?: string; board_id?: string }): Promise<WorkspaceIssue> {
    return this.request(this.issuePath(), { method: 'POST', body: JSON.stringify(input) });
  }

  async updateIssue(id: string, input: { due_date?: string | null; knowledge_ids?: string[]; file_ids?: string[]; title?: string; description?: string; status?: IssueStatus; assignee?: string | null; labels?: string[]; board_id?: string; source: string; source_name?: string }): Promise<WorkspaceIssue> {
    return this.request(this.issuePath(`/${encodeURIComponent(id)}`), { method: 'PATCH', body: JSON.stringify(input) });
  }

  async commentOnIssue(id: string, input: { knowledge_ids?: string[]; file_ids?: string[]; content?: string; source_event_id?: string; reply_to_event_id?: string; source: string; source_name?: string }): Promise<IssueComment> {
    return this.request(this.issuePath(`/${encodeURIComponent(id)}/comments`), { method: 'POST', body: JSON.stringify(input) });
  }

  async deleteIssue(id: string): Promise<void> {
    await this.request(this.issuePath(`/${encodeURIComponent(id)}`), { method: 'DELETE' });
  }

  async linkIssueThread(id: string, channelName: string): Promise<void> {
    await this.request(this.issuePath(`/${encodeURIComponent(id)}/links`), { method: 'POST', body: JSON.stringify({ channel_name: channelName }) });
  }

  async removeIssueAgent(id: string, agent: string): Promise<void> {
    await this.request(this.issuePath(`/${encodeURIComponent(id)}/participants/remove`), { method: 'POST', body: JSON.stringify({ kind: 'agent', id: agent }) });
  }

  async addIssueParticipants(id: string, participants: { kind: 'human' | 'agent'; id: string }[]): Promise<void> {
    await this.request(this.issuePath(`/${encodeURIComponent(id)}/participants`), { method: 'POST', body: JSON.stringify({ participants }) });
  }

  // ---------------------------------------------------------------------------
  // Kanban tasks (workspace-wide board)
  // ---------------------------------------------------------------------------

  private mapRunInfo(r: Record<string, unknown>): TaskRunInfo {
    return {
      status: (r.status || 'running') as TaskRunInfo['status'],
      stepIndex: (r.step_index as number) ?? -1,
      stepCount: (r.step_count as number) ?? 0,
      stepName: (r.step_name as string) || null,
      stepAssignee: (r.step_assignee as string) || null,
      stepAssigneeKind: (r.step_assignee_kind as TaskRunInfo['stepAssigneeKind']) || null,
      iterations: (r.iterations as number) ?? 0,
      maxIterations: (r.max_iterations as number) ?? 5,
    };
  }

  private mapTask(t: Record<string, unknown>): KanbanTask {
    return {
      issueId: (t.issue_id || null) as string | null,
      id: t.id as string,
      title: (t.title || '') as string,
      description: (t.description || '') as string,
      status: (t.status || 'backlog') as KanbanTask['status'],
      assignee: (t.assignee || null) as string | null,
      workflowId: (t.workflow_id || null) as string | null,
      knowledgeIds: (t.knowledge_ids || []) as string[],
      fileIds: (t.file_ids || []) as string[],
      createdBy: (t.created_by || '') as string,
      channelName: (t.channel_name || null) as string | null,
      position: (t.position || 0) as number,
      run: t.run ? this.mapRunInfo(t.run as Record<string, unknown>) : null,
      lastMessage: (t.last_message || null) as string | null,
      createdAt: (t.created_at || null) as string | null,
      updatedAt: (t.updated_at || null) as string | null,
    };
  }

  async listTasks(): Promise<{ tasks: KanbanTask[] }> {
    const params = new URLSearchParams({ network: this.workspaceId });
    const raw = await this.request<{ tasks: Record<string, unknown>[] }>(`/v1/tasks?${params}`);
    return { tasks: (raw.tasks || []).map((t) => this.mapTask(t)) };
  }

  async createTask(input: {
    issueId?: string;
    title: string;
    description?: string;
    status?: KanbanTask['status'];
    assignee?: string | null;
    workflowId?: string | null;
    knowledgeIds?: string[];
    fileIds?: string[];
  }): Promise<KanbanTask> {
    const raw = await this.request<Record<string, unknown>>(`/v1/tasks`, {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        source: 'human:user',
        ...(input.issueId ? { issue_id: input.issueId } : {}),
        title: input.title,
        description: input.description ?? '',
        status: input.status ?? 'backlog',
        ...(input.assignee ? { assignee: input.assignee } : {}),
        ...(input.workflowId ? { workflow_id: input.workflowId } : {}),
        ...(input.knowledgeIds?.length ? { knowledge_ids: input.knowledgeIds } : {}),
        ...(input.fileIds?.length ? { file_ids: input.fileIds } : {}),
      }),
    });
    return this.mapTask(raw);
  }

  async updateTask(id: string, updates: {
    title?: string;
    description?: string;
    status?: KanbanTask['status'];
    position?: number;
    assignee?: string | null;
    workflowId?: string | null;
    knowledgeIds?: string[];
    fileIds?: string[];
  }): Promise<KanbanTask> {
    const { workflowId, knowledgeIds, fileIds, ...rest } = updates;
    const raw = await this.request<Record<string, unknown>>(`/v1/tasks/${id}`, {
      method: 'PATCH',
      // Send assignee/workflow_id as "" (not null) to clear them — the backend
      // treats empty string as "clear" and JSON.stringify drops `undefined`.
      body: JSON.stringify({
        network: this.workspaceId,
        ...rest,
        ...(rest.assignee === null ? { assignee: '' } : {}),
        ...(workflowId !== undefined ? { workflow_id: workflowId ?? '' } : {}),
        ...(knowledgeIds !== undefined ? { knowledge_ids: knowledgeIds } : {}),
        ...(fileIds !== undefined ? { file_ids: fileIds } : {}),
      }),
    });
    return this.mapTask(raw);
  }

  /** Run a task. Omit `agent` to run the task's stored assignee. */
  async assignTask(id: string, agent?: string): Promise<KanbanTask> {
    const raw = await this.request<Record<string, unknown>>(`/v1/tasks/${id}/assign`, {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        source: 'human:user',
        ...(agent ? { agent } : {}),
      }),
    });
    return this.mapTask(raw);
  }

  async deleteTask(id: string): Promise<void> {
    const params = new URLSearchParams({ network: this.workspaceId });
    await this.request(`/v1/tasks/${id}?${params}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------------------
  // Approvals — human-in-the-loop gates
  // ---------------------------------------------------------------------------

  /** Card class of a request. Older thread snapshots predate `kind_class`,
   * so fall back to the kind itself (mirrors `lib/approvals.approvalKindClass`). */
  private approvalKindClass(kindClass: unknown, kind: unknown): ApprovalRequest['kindClass'] {
    return 'approval';
  }

  private mapApproval(a: Record<string, unknown>): ApprovalRequest {
    return {
      id: a.id as string,
      channelName: a.channel_name as string,
      requestedBy: a.requested_by as string,
      kind: a.kind as string,
      kindClass: this.approvalKindClass(a.kind_class, a.kind),
      action: a.action as string,
      details: (a.details as string) ?? null,
      risk: (a.risk as ApprovalRequest['risk']) ?? null,
      requiredRole: (a.required_role as ApprovalRequest['requiredRole']) ?? 'any',
      assigneeEmail: (a.assignee_email as string) ?? null,
      policyRequirements: normalizePolicyRequirements(a.policy_requirements),
      ownerEmail: (a.owner_email as string) ?? null,
      requesterEmail: (a.requester_email as string) ?? null,
      status: a.status as ApprovalRequest['status'],
      resolvedBy: (a.resolved_by as string) ?? null,
      resolvedByRole: (a.resolved_by_role as string) ?? null,
      resolvedAt: (a.resolved_at as string) ?? null,
      note: (a.note as string) ?? null,
      requestEventId: (a.request_event_id as string) ?? null,
      resolutionEventId: (a.resolution_event_id as string) ?? null,
      createdAt: (a.created_at as string) ?? null,
    };
  }

  async listApprovals(opts?: { status?: ApprovalRequest['status']; channel?: string; kind?: string; limit?: number }): Promise<{
    approvals: ApprovalRequest[];
    pendingByAgent: Record<string, number>;
  }> {
    const params = new URLSearchParams({ network: this.workspaceId });
    if (opts?.status) params.set('status', opts.status);
    if (opts?.channel) params.set('channel', opts.channel);
    if (opts?.kind) params.set('kind', opts.kind);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const raw = await this.request<{ approvals: Record<string, unknown>[]; pending_by_agent: Record<string, number> }>(
      `/v1/approvals?${params}`,
    );
    return {
      approvals: (raw.approvals || []).map((a) => this.mapApproval(a)),
      pendingByAgent: raw.pending_by_agent || {},
    };
  }

  /** GET /v1/approvals/{id} — the live record (status, verdict, owner). */
  async getApproval(id: string): Promise<ApprovalRequest> {
    const params = new URLSearchParams({ network: this.workspaceId });
    return this.mapApproval(await this.request<Record<string, unknown>>(`/v1/approvals/${id}?${params}`));
  }


  async resolveApproval(id: string, decision: 'approve' | 'reject', note?: string): Promise<ApprovalRequest> {
    const raw = await this.request<Record<string, unknown>>(`/v1/approvals/${id}/${decision}`, {
      method: 'POST',
      body: JSON.stringify({ network: this.workspaceId, ...(note ? { note } : {}) }),
    });
    return this.mapApproval(raw);
  }

  private mapApprovalPolicy(raw: Record<string, unknown>): ApprovalPolicy {
    return {
      scope: (raw.scope as string) || '*',
      rules: (raw.rules as ApprovalPolicyRule[]) || [],
      workspaceRules: (raw.workspace_rules as ApprovalPolicy['workspaceRules']) || [],
      channelRules: (raw.channel_rules as ApprovalPolicy['channelRules']) || [],
      policies: (raw.policies as ApprovalPolicy['policies']) || [],
    };
  }

  async getApprovalPolicy(channel?: string): Promise<ApprovalPolicy> {
    const params = new URLSearchParams({ network: this.workspaceId });
    if (channel) params.set('channel', channel);
    return this.mapApprovalPolicy(await this.request<Record<string, unknown>>(`/v1/approval-policy?${params}`));
  }

  /** Replace the rules for a scope (omit channel for the workspace default). Admin+. */
  async updateApprovalPolicy(rules: { kind: string; policy: string; description?: string; approver_email?: string }[], channel?: string): Promise<ApprovalPolicy> {
    const raw = await this.request<Record<string, unknown>>(`/v1/approval-policy`, {
      method: 'PUT',
      body: JSON.stringify({ network: this.workspaceId, rules, ...(channel ? { channel } : {}) }),
    });
    return this.mapApprovalPolicy(raw);
  }

  // ---------------------------------------------------------------------------
  // Workflows (collaboration templates)
  // ---------------------------------------------------------------------------

  private mapWorkflow(w: Record<string, unknown>): Workflow {
    return {
      id: w.id as string,
      name: (w.name || '') as string,
      description: (w.description || '') as string,
      steps: ((w.steps as WorkflowStep[]) || []),
      maxIterations: (w.max_iterations as number) ?? 5,
      createdBy: (w.created_by || '') as string,
      createdAt: (w.created_at || null) as string | null,
      updatedAt: (w.updated_at || null) as string | null,
    };
  }

  async listWorkflows(): Promise<{ workflows: Workflow[] }> {
    const params = new URLSearchParams({ network: this.workspaceId });
    const raw = await this.request<{ workflows: Record<string, unknown>[] }>(`/v1/workflows?${params}`);
    return { workflows: (raw.workflows || []).map((w) => this.mapWorkflow(w)) };
  }

  async createWorkflow(input: { name: string; description?: string; steps: WorkflowStep[]; maxIterations?: number }): Promise<Workflow> {
    const raw = await this.request<Record<string, unknown>>(`/v1/workflows`, {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        source: 'human:user',
        name: input.name,
        description: input.description ?? '',
        steps: input.steps,
        max_iterations: input.maxIterations ?? 5,
      }),
    });
    return this.mapWorkflow(raw);
  }

  async updateWorkflow(id: string, updates: { name?: string; description?: string; steps?: WorkflowStep[]; maxIterations?: number }): Promise<Workflow> {
    const raw = await this.request<Record<string, unknown>>(`/v1/workflows/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        network: this.workspaceId,
        ...(updates.name !== undefined ? { name: updates.name } : {}),
        ...(updates.description !== undefined ? { description: updates.description } : {}),
        ...(updates.steps !== undefined ? { steps: updates.steps } : {}),
        ...(updates.maxIterations !== undefined ? { max_iterations: updates.maxIterations } : {}),
      }),
    });
    return this.mapWorkflow(raw);
  }

  async deleteWorkflow(id: string): Promise<void> {
    const params = new URLSearchParams({ network: this.workspaceId });
    await this.request(`/v1/workflows/${id}?${params}`, { method: 'DELETE' });
  }

  async listTimers(channel?: string): Promise<{ timers: TimerItem[] }> {
    const params = new URLSearchParams({ network: this.workspaceId });
    if (channel) params.set('channel', channel);
    const raw = await this.request<{ timers: Record<string, unknown>[] }>(`/v1/timers?${params}`);
    return {
      timers: (raw.timers || []).map((t): TimerItem => ({
        id: t.id as string,
        message: t.message as string,
        delaySeconds: (t.delay_seconds || 0) as number,
        firesAt: (t.fires_at || '') as string,
        status: (t.status || 'active') as string,
        createdBy: (t.created_by || '') as string,
        channelName: (t.channel_name || '') as string,
        createdAt: (t.created_at || null) as string | null,
      })),
    };
  }

  async cancelTimer(timerId: string): Promise<void> {
    await this.request<unknown>(`/v1/timers/${timerId}`, { method: 'DELETE' });
  }

  async cancelQueuedMessage(channelName: string, queueId: string): Promise<void> {
    await this.sendEvent({
      type: 'workspace.message.posted',
      source: 'human:user',
      target: `channel/${channelName}`,
      payload: {
        content: `__queue_cancel:${queueId}`,
        message_type: 'queue_cancel',
      },
    });
  }

  async listRoutines(): Promise<{ routines: RoutineItem[] }> {
    const params = new URLSearchParams({ network: this.workspaceId });
    const raw = await this.request<{ routines: Record<string, unknown>[] }>(`/v1/routines?${params}`);
    return { routines: (raw.routines || []).map(toRoutineItem) };
  }

  async createRoutine(params: RoutineDraft): Promise<RoutineItem> {
    const raw = await this.request<Record<string, unknown>>('/v1/routines', {
      method: 'POST',
      body: JSON.stringify({
        ...params,
        network: this.workspaceId,
      }),
    });
    return toRoutineItem(raw);
  }

  /**
   * Edit a routine in place. Omitted fields keep their current value; the
   * schedule follows the same either/or rule as creation (`interval_minutes`
   * or `hour`/`minute`/`days`).
   */
  async updateRoutine(
    routineId: string,
    params: Partial<RoutineDraft> & { status?: 'active' | 'paused' },
  ): Promise<RoutineItem> {
    const raw = await this.request<Record<string, unknown>>(`/v1/routines/${routineId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        ...params,
        network: this.workspaceId,
      }),
    });
    return toRoutineItem(raw);
  }

  async routineRuns(id: string): Promise<{ runs: RoutineRun[] }> {
    return this.request(`/v1/routines/${encodeURIComponent(id)}/runs?${new URLSearchParams({network: this.workspaceId})}`);
  }

  async runRoutine(id: string): Promise<void> {
    await this.request(`/v1/routines/${encodeURIComponent(id)}/run?${new URLSearchParams({network: this.workspaceId})}`, {method: 'POST'});
  }

  async cancelRoutine(routineId: string): Promise<void> {
    await this.request<unknown>(`/v1/routines/${routineId}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------------------
  // Notifications / Inbox
  // ---------------------------------------------------------------------------

  async listNotifications(opts?: { status?: string; isRead?: boolean; limit?: number }): Promise<{ notifications: NotificationItem[]; unreadCount: number }> {
    const params = new URLSearchParams({ network: this.workspaceId });
    if (opts?.status) params.set('status', opts.status);
    if (opts?.isRead !== undefined) params.set('is_read', String(opts.isRead));
    if (opts?.limit) params.set('limit', String(opts.limit));
    const raw = await this.request<{ notifications: Record<string, unknown>[]; unread_count: number }>(`/v1/notifications?${params}`);
    return {
      notifications: (raw.notifications || []).map((n) => this.mapNotification(n)),
      unreadCount: raw.unread_count || 0,
    };
  }

  private mapNotification(n: Record<string, unknown>): NotificationItem {
    return {
      id: n.id as string,
      title: n.title as string,
      message: n.message as string,
      priority: (n.priority || 'normal') as NotificationItem['priority'],
      isRead: !!(n.is_read),
      createdBy: (n.created_by || '') as string,
      channelName: (n.channel_name ?? null) as string | null,
      threadId: (n.thread_id ?? null) as string | null,
      linkUrl: (n.link_url ?? null) as string | null,
      status: (n.status || 'active') as string,
      kind: (n.kind ?? null) as string | null,
      actionRef: (n.action_ref ?? null) as string | null,
      approvalStatus: (n.approval_status ?? null) as string | null,
      recipientEmail: (n.recipient_email ?? null) as string | null,
      createdAt: (n.created_at || null) as string | null,
      readAt: (n.read_at || null) as string | null,
    };
  }

  /**
   * Slack-style signals: the caller's unread DM / @mention rows. The inbox list
   * excludes these kinds server-side; they drive unread highlights and desktop
   * notifications instead. Same response shape as the inbox list.
   */
  async listSignals(opts?: { limit?: number }): Promise<{ notifications: NotificationItem[]; unreadCount: number }> {
    const params = new URLSearchParams({
      network: this.workspaceId,
      kinds: 'dm,mention,issue',
      is_read: 'false',
      limit: String(opts?.limit ?? 100),
    });
    const raw = await this.request<{ notifications: Record<string, unknown>[]; unread_count: number }>(`/v1/notifications?${params}`);
    return {
      notifications: (raw.notifications || []).map((n) => this.mapNotification(n)),
      unreadCount: raw.unread_count || 0,
    };
  }

  /**
   * Store the signed-in person's read markers ({sessionId: readAtMs}) so their
   * other devices see the thread / DM as read. Markers only move forward; the
   * result is the stored marker per session (empty for token-only callers).
   */
  async markRead(markers: Record<string, number>): Promise<Record<string, number>> {
    const raw = await this.request<{ markers?: Record<string, number> }>('/v1/read-state', {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), markers }),
    });
    return raw?.markers ?? {};
  }

  /** One of the signed-in person's own settings, shared by all their
   *  devices. `persisted` is false for token-only callers (nothing kept). */
  async getPersonalSetting<T>(key: string): Promise<{ value: T | null; persisted: boolean }> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<{ value?: T | null; persisted?: boolean }>(`/v1/personal-settings/${encodeURIComponent(key)}?${params}`);
    return { value: raw?.value ?? null, persisted: !!raw?.persisted };
  }

  async putPersonalSetting<T>(key: string, value: T): Promise<void> {
    await this.request<unknown>(`/v1/personal-settings/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ network: this.requireWorkspace(), value }),
    });
  }

  /** Mark the caller's unread DM / mention rows for one thread or DM read. */
  async markChannelSignalsRead(channel: string): Promise<number> {
    const params = new URLSearchParams({ network: this.workspaceId, channel });
    const raw = await this.request<{ marked?: number }>(`/v1/notifications/read-channel?${params}`, { method: 'PATCH' });
    return raw?.marked ?? 0;
  }

  async markNotificationRead(notificationId: string): Promise<void> {
    await this.request<unknown>(`/v1/notifications/${notificationId}/read`, { method: 'PATCH' });
  }

  async markAllNotificationsRead(): Promise<void> {
    await this.request<unknown>(`/v1/notifications/read-all?network=${this.workspaceId}`, { method: 'PATCH' });
  }

  async dismissNotification(notificationId: string): Promise<void> {
    await this.request<unknown>(`/v1/notifications/${notificationId}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------------------
  // Shares (conversation snapshots)
  // ---------------------------------------------------------------------------

  async createShare(channelName: string, createdBy?: string): Promise<ShareSummary> {
    const raw = await this.request<Record<string, unknown>>('/v1/shares', {
      method: 'POST',
      body: JSON.stringify({
        network: this.workspaceId,
        channel: channelName,
        created_by: createdBy || 'human:user',
      }),
    });
    return {
      id: raw.id as string,
      workspaceId: (raw.workspace_id || '') as string,
      channelName: (raw.channel_name || '') as string,
      title: (raw.title || null) as string | null,
      shareToken: raw.share_token as string,
      messageCount: (raw.message_count || 0) as number,
      status: (raw.status || 'active') as string,
      createdAt: (raw.created_at || null) as string | null,
    };
  }

  async deleteShare(shareId: string): Promise<void> {
    await this.request<unknown>(`/v1/shares/${shareId}?network=${this.workspaceId}`, {
      method: 'DELETE',
    });
  }

  async cancelChannelTodos(channel: string, source: string): Promise<void> {
    const params = new URLSearchParams({ network: this.workspaceId, channel, source });
    const raw = await this.request<{ todos: Record<string, unknown>[] }>(`/v1/todos?${params}`);
    const todos = raw.todos || [];
    const hasActive = todos.some((t) => t.status === 'pending' || t.status === 'in_progress');
    if (!hasActive) return;
    const updated = todos.map((t) => ({
      content: t.content as string,
      status: (t.status === 'pending' || t.status === 'in_progress') ? 'cancelled' : t.status as string,
      assignee: t.assignee as string,
    }));
    await this.request<unknown>('/v1/todos', {
      method: 'PUT',
      body: JSON.stringify({
        todos: updated,
        network: this.workspaceId,
        channel,
        source,
      }),
    });
  }

  // ── v1.1 M5 ── thread brief. Raw rows in/out; lib/brief.ts maps the shapes.

  /** GET /v1/channels/{channel}/brief — empty fields are null / [] when unset. */
  async getBriefRaw(channel: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ network: this.workspaceId });
    const raw = await this.request<Record<string, unknown> | null>(
      `/v1/channels/${encodeURIComponent(channel)}/brief?${params}`,
    );
    return raw || {};
  }

  // ── v1.1 M1/M2 — thread privacy, participants, sharing, agent directory ─────

  /** Who is in a thread — the humans on its ACL and the agents in it. */
  async requestAgentSharing(channel: string, agent: string): Promise<ApprovalRequest> {
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/agents/${encodeURIComponent(agent)}/sharing-requests`, {
      method: 'POST', body: JSON.stringify({ network: this.requireWorkspace() }),
    });
  }

  async saveThreadCollaboration(channel: string, agent: string, instructions: string, reviewAfter: string | null): Promise<{ agents: Record<string, { instructions: string; review_after: string | null }> }> {
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/agents/${encodeURIComponent(agent)}/collaboration`, {
      method: 'PUT', body: JSON.stringify({ network: this.requireWorkspace(), instructions, review_after: reviewAfter }),
    });
  }

  async requestThreadAgentAccess(channel: string, agent: string): Promise<ApprovalRequest> {
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/agents/${encodeURIComponent(agent)}/thread-access-requests`, {
      method: 'POST', body: JSON.stringify({ network: this.requireWorkspace() }),
    });
  }

  async getChannelParticipants(channel: string): Promise<ChannelParticipants> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    return this.request<ChannelParticipants>(`/v1/channels/${encodeURIComponent(channel)}/participants?${params}`);
  }

  /** Invite a teammate into a thread. A non-member gets an invite link back
   * instead of being added straight away. */
  async inviteHumanToChannel(channel: string, email: string, note?: string): Promise<ParticipantAddResult> {
    return this.request<ParticipantAddResult>(`/v1/channels/${encodeURIComponent(channel)}/participants`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), email, ...(note ? { note } : {}) }),
    });
  }

  async removeHumanFromChannel(channel: string, email: string): Promise<{ removed: boolean }> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/participants/${encodeURIComponent(email)}?${params}`, {
      method: 'DELETE',
    });
  }

  /** Everything a teammate would gain access to if invited into this thread. */
  async getSharePreview(channel: string): Promise<SharePreview> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    return this.request<SharePreview>(`/v1/channels/${encodeURIComponent(channel)}/share-preview?${params}`);
  }

  /** Private ↔ workspace. The server decides who may flip it (participants,
   * director, admins) — a 403 surfaces as `API 403: …`. */
  async setChannelVisibility(channel: string, visibility: ChannelVisibility, directorEmail?: string | null): Promise<unknown> {
    const body: Record<string, unknown> = { visibility };
    if (directorEmail !== undefined) body.director_email = directorEmail ?? '';
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/channels/${encodeURIComponent(channel)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  /** Team specialists as the directory shows them (visibility already applied
   * server-side; `can_manage` says whether the caller may edit/grant). */
  async getReactions(ids: string[]): Promise<Record<string, import('./types').MessageReaction[]>> {
    return this.request(`/v1/reactions/query?${new URLSearchParams({ network: this.requireWorkspace() })}`, {method:'POST',body:JSON.stringify({ids})});
  }
  async setReaction(id: string, emoji: string, active: boolean): Promise<import('./types').MessageReaction[]> {
    return this.request(`/v1/reactions/${encodeURIComponent(id)}?${new URLSearchParams({ network: this.requireWorkspace() })}`, {method:'PUT',body:JSON.stringify({emoji,active})});
  }

  async listServices(): Promise<import('./types').AgentService[]> {
    return this.request(`/v1/services?${new URLSearchParams({ network: this.requireWorkspace() })}`);
  }
  async saveService(input: import('./types').AgentServiceInput, id?: string): Promise<import('./types').AgentService> {
    return this.request(`/v1/services${id ? '/' + encodeURIComponent(id) : ''}?${new URLSearchParams({ network: this.requireWorkspace() })}`, { method: id ? 'PATCH' : 'POST', body: JSON.stringify(input) });
  }
  async startServiceRequest(id: string, content: string): Promise<{ channel: string; title: string }> {
    return this.request(`/v1/services/${encodeURIComponent(id)}/requests?${new URLSearchParams({ network: this.requireWorkspace() })}`, { method: 'POST', body: JSON.stringify({ content }) });
  }

  async getAgentDirectory(): Promise<AgentDirectoryEntry[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<{ agents: AgentDirectoryEntry[] }>(`/v1/agents/directory?${params}`);
    return raw.agents || [];
  }

  /** Owner-facing profile fields — purpose, examples, inputs, cost owner,
   * visibility, owner. Same PATCH as updateMember, typed for the new fields. */
  async updateAgentProfile(agentName: string, updates: AgentProfileUpdate): Promise<unknown> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/members/${encodeURIComponent(agentName)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  }

  async listAgentGrants(agentName: string): Promise<AgentGrant[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<{ grants: AgentGrant[] }>(`/v1/agents/${encodeURIComponent(agentName)}/grants?${params}`);
    return raw.grants || [];
  }

  /** Let a teammate use an agent. A non-member gets an invite link back. */
  async grantAgent(agentName: string, email: string, note?: string): Promise<AgentGrantResult> {
    return this.request<AgentGrantResult>(`/v1/agents/${encodeURIComponent(agentName)}/grants`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), email, ...(note ? { note } : {}) }),
    });
  }

  async revokeAgentGrant(agentName: string, email: string): Promise<unknown> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    return this.request(`/v1/agents/${encodeURIComponent(agentName)}/grants/${encodeURIComponent(email)}?${params}`, {
      method: 'DELETE',
    });
  }

  async setAgentPinned(agentName: string, pinned: boolean): Promise<boolean> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<{ pinned: boolean }>(`/v1/agents/${encodeURIComponent(agentName)}/pin?${params}`, {
      method: pinned ? 'POST' : 'DELETE',
    });
    return !!raw?.pinned;
  }

  async listPinnedAgents(): Promise<string[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<{ agents: string[] }>(`/v1/agents/pins?${params}`);
    return raw.agents || [];
  }

  /** "Start a request": a fresh private thread with the agent, request posted. */
  async startAgentRequest(agentName: string, content: string, title?: string): Promise<{ channel: string; title: string }> {
    return this.request(`/v1/agents/${encodeURIComponent(agentName)}/requests`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), content, ...(title ? { title } : {}) }),
    });
  }

  /** Invite that lands the invitee somewhere specific (a thread, an agent, a
   * task) once accepted — the accept page follows the returned `redirect`. */
  async createTargetedInvite(opts: {
    role: WorkspaceRole;
    email?: string;
    targetKind: InviteTargetKind;
    targetId: string;
    note?: string;
  }): Promise<TeamInvite & { emailSent: boolean }> {
    return this.request(`/v1/workspaces/${this.requireWorkspace()}/invites`, {
      method: 'POST',
      body: JSON.stringify({
        role: opts.role,
        ...(opts.email ? { email: opts.email } : {}),
        target_kind: opts.targetKind,
        target_id: opts.targetId,
        ...(opts.note ? { note: opts.note } : {}),
      }),
    });
  }

  // ── v1.1 permission model — security groups, grants, thread access ─────────
  // Spec: workspace/docs/permission-model-v1.md §4. `network` goes in the
  // query for GET/DELETE and in the body for POST/PATCH, as elsewhere.

  /** Any member may list; builtin everyone/guest come back with derived counts. */
  async listGroups(): Promise<SecurityGroup[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<{ groups: SecurityGroup[] }>(`/v1/groups?${params}`);
    return raw.groups || [];
  }

  async createGroup(name: string): Promise<SecurityGroup> {
    return this.request<SecurityGroup>('/v1/groups', {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), name }),
    });
  }

  async renameGroup(groupId: string, name: string): Promise<SecurityGroup> {
    return this.request<SecurityGroup>(`/v1/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ network: this.requireWorkspace(), name }),
    });
  }

  /** `dryRun` only reports the impact ({affected_grants, members}); without it
   * the group and its grants go away. */
  async deleteGroup(groupId: string, opts: { dryRun?: boolean } = {}): Promise<GroupDeleteImpact> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    if (opts.dryRun) params.set('dry_run', '1');
    const raw = await this.request<GroupDeleteImpact | null>(`/v1/groups/${encodeURIComponent(groupId)}?${params}`, {
      method: 'DELETE',
    });
    return { affected_grants: raw?.affected_grants ?? 0, members: raw?.members ?? 0 };
  }

  async listGroupMembers(groupId: string): Promise<GroupMember[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<{ members: GroupMember[] }>(`/v1/groups/${encodeURIComponent(groupId)}/members?${params}`);
    return raw.members || [];
  }

  async addGroupMember(groupId: string, principalKind: GroupPrincipalKind, principalId: string): Promise<GroupMember> {
    return this.request<GroupMember>(`/v1/groups/${encodeURIComponent(groupId)}/members`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), principal_kind: principalKind, principal_id: principalId }),
    });
  }

  async removeGroupMember(groupId: string, principalKind: GroupPrincipalKind, principalId: string): Promise<void> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    await this.request(
      `/v1/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(principalKind)}/${encodeURIComponent(principalId)}?${params}`,
      { method: 'DELETE' },
    );
  }

  /** Active grants on one resource (owner, admin or a `share` holder). */
  async listGrants(resourceKind: ResourceKind, resourceId: string): Promise<ResourceGrant[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), resource_kind: resourceKind, resource_id: resourceId });
    const raw = await this.request<{ grants: ResourceGrant[] }>(`/v1/grants?${params}`);
    return raw.grants || [];
  }

  async createGrant(input: GrantCreateInput): Promise<ResourceGrant> {
    return this.request<ResourceGrant>('/v1/grants', {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), ...input }),
    });
  }

  async revokeGrant(grantId: string): Promise<void> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    await this.request(`/v1/grants/${encodeURIComponent(grantId)}?${params}`, { method: 'DELETE' });
  }

  /** What the grantee would gain: thread + files + tasks for a channel, the
   * profile + example requests for an agent, the item itself otherwise. */
  async previewGrant(resourceKind: ResourceKind, resourceId: string, granteeKind: GranteeKind, granteeId: string): Promise<GrantPreview> {
    const params = new URLSearchParams({
      network: this.requireWorkspace(),
      resource_kind: resourceKind,
      resource_id: resourceId,
      grantee_kind: granteeKind,
      grantee_id: granteeId,
    });
    const raw = await this.request<GrantPreview>(`/v1/grants/preview?${params}`);
    return { items: raw?.items || [] };
  }

  /** What the workspace recorded of an agent's work (replies, threads) over the last 7 and 30 days. */
  async getAgentUsage(agentName: string): Promise<AgentUsage> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    return this.request<AgentUsage>(`/v1/agents/${encodeURIComponent(agentName)}/usage?${params}`);
  }

  /** "Why can I see this?" for the caller — or, with `right`, whether they may
   * do that (`act` is what editing a file's content takes). */
  async explainAccess(resourceKind: ResourceKind, resourceId: string, right?: 'read' | 'act'): Promise<AccessExplanation> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), resource_kind: resourceKind, resource_id: resourceId });
    if (right) params.set('right', right);
    return this.request<AccessExplanation>(`/v1/access/explain?${params}`);
  }

  /** The owner's default preview; resource permissions still apply. */
  async updateDMPreference(sessionId: string, update: { pinned?: boolean; starred?: boolean }): Promise<unknown> {
    const link = await this.getThreadLink(sessionId);
    return this.request(`/v1/thread-links/${link.id}/preferences`, { method: 'PATCH', body: JSON.stringify({ network: this.requireWorkspace(), ...update }) });
  }

  async getThreadLink(sessionId: string): Promise<{ id: string; session_id: string }> {
    return this.request('/v1/thread-links', { method: 'POST', body: JSON.stringify({ network: this.requireWorkspace(), session_id: sessionId }) });
  }

  // ── OpenAgents Jam: guest links into one thread (owner/admin only) ──

  async listGuestLinks(channel: string): Promise<GuestLink[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), channel });
    const data = await this.request<{ links?: GuestLink[] }>(`/v1/guest-links?${params}`);
    return data?.links || [];
  }

  /** OpenAgents Jam: guests' requests in this thread waiting for the owner (owner/admin). */
  async listGuestRequests(channel: string): Promise<GuestRequestRecord[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), channel });
    const data = await this.request<{ requests?: GuestRequestRecord[] }>(`/v1/guest-links/requests?${params}`);
    return data?.requests || [];
  }

  async decideGuestRequest(id: string, channel: string, decision: 'approve' | 'decline'): Promise<GuestRequestRecord> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), channel });
    const data = await this.request<{ request: GuestRequestRecord }>(`/v1/guest-links/requests/${encodeURIComponent(id)}?${params}`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    return data.request;
  }

  async createGuestLink(channel: string, expiresAt: string | null): Promise<GuestLink> {
    const data = await this.request<{ link: GuestLink }>('/v1/guest-links', {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), channel, expires_at: expiresAt }),
    });
    return data.link;
  }

  async updateGuestLinkExpiry(id: string, expiresAt: string | null): Promise<GuestLink> {
    const data = await this.request<{ link: GuestLink }>(`/v1/guest-links/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'PATCH',
      body: JSON.stringify({ expires_at: expiresAt }),
    });
    return data.link;
  }

  async updateGuestLinkCanPost(id: string, canPost: boolean): Promise<GuestLink> {
    const data = await this.request<{ link: GuestLink }>(`/v1/guest-links/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'PATCH',
      body: JSON.stringify({ can_post: canPost }),
    });
    return data.link;
  }

  /** OpenAgents Jam: the thread's guests (owner/admin). */
  async listThreadGuests(channel: string): Promise<ThreadGuestRecord[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), channel });
    const data = await this.request<{ guests?: ThreadGuestRecord[] }>(`/v1/guest-links/guests?${params}`);
    return data?.guests || [];
  }

  async removeThreadGuest(channel: string, guestId: string): Promise<ThreadGuestRecord> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), channel });
    const data = await this.request<{ guest: ThreadGuestRecord }>(`/v1/guest-links/guests/${encodeURIComponent(guestId)}?${params}`, { method: 'DELETE' });
    return data.guest;
  }

  async updateGuestLinkAllowGuestAgents(id: string, allow: boolean): Promise<GuestLink> {
    const data = await this.request<{ link: GuestLink }>(`/v1/guest-links/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'PATCH',
      body: JSON.stringify({ allow_guest_agents: allow }),
    });
    return data.link;
  }

  async updateGuestLinkAccess(id: string, access: 'link' | 'signed_in' | 'invited'): Promise<GuestLink> {
    const data = await this.request<{ link: GuestLink }>(`/v1/guest-links/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'PATCH',
      body: JSON.stringify({ access }),
    });
    return data.link;
  }

  async addGuestLinkInvites(id: string, emails: string[]): Promise<{ link: GuestLink; added: string[] }> {
    const data = await this.request<{ link: GuestLink; added?: string[] }>(`/v1/guest-links/${encodeURIComponent(id)}/invites?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'POST',
      body: JSON.stringify({ emails }),
    });
    return { link: data.link, added: data.added || [] };
  }

  async removeGuestLinkInvite(id: string, email: string): Promise<GuestLink> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), email });
    const data = await this.request<{ link: GuestLink }>(`/v1/guest-links/${encodeURIComponent(id)}/invites?${params}`, { method: 'DELETE' });
    return data.link;
  }

  async updateGuestLinkApprovalMode(id: string, mode: 'none' | 'owner' | 'off'): Promise<GuestLink> {
    const data = await this.request<{ link: GuestLink }>(`/v1/guest-links/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'PATCH',
      body: JSON.stringify({ approval_mode: mode }),
    });
    return data.link;
  }

  async revokeGuestLink(id: string): Promise<GuestLink> {
    const data = await this.request<{ link: GuestLink }>(`/v1/guest-links/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`, {
      method: 'DELETE',
    });
    return data.link;
  }

  async resolveThreadLink(id: string): Promise<{ id: string; session_id: string }> {
    return this.request(`/v1/thread-links/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`, { signal: AbortSignal.timeout(8_000) });
  }

  async publishWebProject(body: ProjectUpload, id?: string): Promise<{id: string; revision: string}> {
    return this.request(`/v1/web-projects${id ? '/' + encodeURIComponent(id) : ''}`, {method:id ? 'PUT' : 'POST',body:JSON.stringify({...body,network:this.requireWorkspace()})});
  }
  async getWebProjectRevision(id: string): Promise<{revision: string}> {
    return this.request(`/v1/web-projects/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`);
  }
  async previewWebProject(id: string): Promise<ProjectPreview> {
    const result = await this.request<ProjectPreview>(`/v1/web-projects/${encodeURIComponent(id)}/preview?network=${encodeURIComponent(this.requireWorkspace())}`, {method:'POST'});
    return {...result,preview_path:getProjectPreviewUrl(result.preview_path, API_URL)};
  }

  async createLivePreview(body: { url: string; title?: string; channel_name?: string; visibility: 'private' | 'inherit' }): Promise<{ id: string; title: string; url: string }> {
    return this.request('/v1/live-previews', { method: 'POST', body: JSON.stringify({ ...body, network: this.requireWorkspace() }) });
  }
  async getLivePreview(id: string): Promise<LivePreview> {
    return this.request(`/v1/live-previews/${encodeURIComponent(id)}?network=${encodeURIComponent(this.requireWorkspace())}`);
  }
  async getLivePreviewStatus(id: string): Promise<LivePreviewStatus> {
    return this.request(`/v1/live-previews/${encodeURIComponent(id)}/status?network=${encodeURIComponent(this.requireWorkspace())}`, { signal: AbortSignal.timeout(15_000) });
  }

  async getThreadArtifact(channel: string): Promise<ThreadArtifactSetting> {
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/artifact?network=${this.workspaceId}`);
  }
  async pinThreadArtifact(channel: string, artifact: ArtifactReference | null): Promise<ThreadArtifactSetting> {
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/artifact`, { method: 'PATCH', body: JSON.stringify({ network: this.workspaceId, artifact }) });
  }

  async setThreadAgentSharing(channel: string, mode: 'no' | 'yes' | 'approval'): Promise<void> {
    await this.request(`/v1/channels/${encodeURIComponent(channel)}/my-agent-sharing`, {
      method: 'PATCH', body: JSON.stringify({ network: this.requireWorkspace(), mode }),
    });
  }

  async updateChannelAccess(channel: string, update: ChannelAccessUpdate): Promise<unknown> {
    const body: Record<string, unknown> = { network: this.requireWorkspace() };
    if (update.icon !== undefined) body.icon = update.icon;
    if (update.visibility !== undefined) body.visibility = update.visibility;
    if (update.participantsCanInvite !== undefined) body.participants_can_invite = update.participantsCanInvite;
    if (update.membersCanAddAgents !== undefined) body.members_can_add_agents = update.membersCanAddAgents;
    if (update.ownerEmail !== undefined) body.owner_email = update.ownerEmail;
    return this.request(`/v1/channels/${encodeURIComponent(channel)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  /** Copy a thread's settings, agents and history into a new private thread. */
  async forkChannel(channel: string, title?: string, maxMessages?: number): Promise<{ name: string; title: string | null }> {
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/fork`, {
      method: 'POST',
      body: JSON.stringify({
        network: this.requireWorkspace(),
        ...(title ? { title } : {}),
        // Omitted copies the whole history; a number copies only the newest messages.
        ...(maxMessages !== undefined ? { max_messages: maxMessages } : {}),
      }),
    });
  }

  /** Self-join a public thread. */
  async joinChannel(channel: string): Promise<unknown> {
    return this.request(`/v1/channels/${encodeURIComponent(channel)}/join`, {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace() }),
    });
  }

  /** Admin: private-thread metadata (never content). Tolerates a bare array
   * or `{threads: [...]}`. */
  async listPrivateThreadsAdmin(): Promise<PrivateThreadMeta[]> {
    const params = new URLSearchParams({ network: this.requireWorkspace() });
    const raw = await this.request<PrivateThreadMeta[] | { threads: PrivateThreadMeta[] }>(`/v1/admin/private-threads?${params}`);
    if (Array.isArray(raw)) return raw;
    return raw?.threads || [];
  }

  /** Ownership transfer = PATCH owner_email (owner hands over / admin forces). */
  async transferThread(channel: string, ownerEmail: string): Promise<unknown> {
    return this.updateChannelAccess(channel, { ownerEmail });
  }

  /** Permission model v1.1 — owner/admin flips a file between private, public
   * and (null) inheriting from its thread. */
  async updateFileVisibility(fileId: string, visibility: ArtifactVisibility | null): Promise<WorkspaceFile> {
    const raw = await this.request<Record<string, unknown>>(`/v1/files/${encodeURIComponent(fileId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ network: this.requireWorkspace(), visibility }),
    });
    return mapFileResponse(raw);
  }

  /** The artifact's "anyone with the link" public link (a snapshot).
   *  `token` and `url` only come back to people who can manage it. */
  async getPublicShare(kind: PublicShareKind, id: string): Promise<PublicShareState> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), kind, id });
    return this.request<PublicShareState>(`/v1/public-shares?${params}`);
  }

  /** Create the link, or refresh the live one: same token, a new snapshot
   *  of the artifact as it is now, and this expiry (null = never). */
  async createPublicShare(kind: PublicShareKind, id: string, expiresAt: string | null): Promise<PublicShareState> {
    return this.request<PublicShareState>('/v1/public-shares', {
      method: 'POST',
      body: JSON.stringify({ network: this.requireWorkspace(), kind, id, expires_at: expiresAt }),
    });
  }

  async revokePublicShare(kind: PublicShareKind, id: string): Promise<PublicShareState> {
    const params = new URLSearchParams({ network: this.requireWorkspace(), kind, id });
    return this.request<PublicShareState>(`/v1/public-shares?${params}`, { method: 'DELETE' });
  }

  /** Save an edited markdown file in place. `baseSha256` is the hash of the
   *  text the editor opened; the server answers 409 if the file moved on. */
  async updateFileContent(fileId: string, content: string, baseSha256?: string): Promise<WorkspaceFile> {
    const raw = await this.request<Record<string, unknown>>(`/v1/files/${encodeURIComponent(fileId)}/content`, {
      method: 'PUT',
      body: JSON.stringify({ network: this.requireWorkspace(), content, base_sha256: baseSha256 }),
    });
    return mapFileResponse(raw);
  }
}

/** GET /v1/agents/{agent}/usage. Times are unix ms. */
export interface AgentUsage {
  agent_name: string;
  generated_at: number;
  windows: { days: number; since: number; replies: number; threads: number }[];
}

/** POST /v1/events/{id}/routing with several agents. `results[agent]` is
 * `assigned`, `already_assigned`, or why that agent was refused. */
export interface RoutingAssignment {
  status: string;
  agent?: string;
  agents?: string[];
  assignment_event_ids?: Record<string, string>;
  results?: Record<string, string>;
}

export const workspaceApi = new WorkspaceApi();
