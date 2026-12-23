import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('api', {
  /**
   * `process.platform`, as a plain value rather than a call: the layout needs it
   * on the very first render (macOS reserves room for the traffic lights at the
   * top of the rail) and an async IPC round-trip would land a frame too late.
   */
  platform: process.platform,

  pythonStatus: () => ipcRenderer.invoke('python:status'),
  installSDK: () => ipcRenderer.invoke('python:install'),
  runtimeInfo: () => ipcRenderer.invoke('runtime:info'),

  listAgents: () => ipcRenderer.invoke('agents:list'),
  getSupportedAgentTypes: () => ipcRenderer.invoke('agents:supported-types'),
  getAgentCoreInfo: () => ipcRenderer.invoke('agents:core-info'),
  addAgent: (config: unknown) => ipcRenderer.invoke('agents:add', config),
  removeAgent: (name: string, opts?: { fromWorkspace?: boolean }) =>
    ipcRenderer.invoke('agents:remove', name, opts),
  renameAgent: (name: string, displayName: string) =>
    ipcRenderer.invoke('agents:rename', name, displayName),
  updateAgent: (name: string, config: unknown) => ipcRenderer.invoke('agents:update', name, config),
  setAgentWorkingDir: (name: string, dir: string) => ipcRenderer.invoke('agents:set-workdir', name, dir),

  startAgent: (name: string) => ipcRenderer.invoke('agents:start', name),
  stopAgent: (name: string) => ipcRenderer.invoke('agents:stop', name),
  startAll: () => ipcRenderer.invoke('agents:start-all'),
  stopAll: () => ipcRenderer.invoke('agents:stop-all'),
  agentStatus: () => ipcRenderer.invoke('agents:status'),
  agentLogs: (name: string, lines: number) => ipcRenderer.invoke('agents:logs', name, lines),
  tailAgentLogs: (name: string, lines: number, offset: number) => ipcRenderer.invoke('agents:tail-logs', name, lines, offset),
  clearLogsInRange: (start: string, end: string) => ipcRenderer.invoke('agents:clear-logs-range', start, end),

  installAgentType: (type: string) => ipcRenderer.invoke('agents:install-type', type),
  installAgentTypeStreaming: (type: string) => ipcRenderer.invoke('agents:install-type-streaming', type),
  verifyAgentCli: (type: string) => ipcRenderer.invoke('agents:verify-cli', type),
  repairAgentTypeStreaming: (type: string) => ipcRenderer.invoke('agents:repair-type-streaming', type),
  onInstallOutput: (callback: (data: string) => void) => ipcRenderer.on('install:output', (_e, data) => callback(data)),
  removeInstallOutputListener: () => ipcRenderer.removeAllListeners('install:output'),
  onInstallProgress: (callback: (ev: unknown) => void) => ipcRenderer.on('install:progress', (_e, ev) => callback(ev)),
  removeInstallProgressListener: () => ipcRenderer.removeAllListeners('install:progress'),
  uninstallAgentType: (type: string) => ipcRenderer.invoke('agents:uninstall-type', type),
  uninstallAgentTypeStreaming: (type: string) => ipcRenderer.invoke('agents:uninstall-type-streaming', type),
  checkAgentType: (type: string) => ipcRenderer.invoke('agents:check-type', type),
  getCatalog: (force?: boolean) => ipcRenderer.invoke('agents:catalog', !!force),
  getInstalledAgents: () => ipcRenderer.invoke('agents:installed-list'),
  getAgentUpdateTarget: (type: string) => ipcRenderer.invoke('agents:update-target', type),
  checkAgentUpdates: (force?: boolean) =>
    ipcRenderer.invoke('agents:check-updates', !!force),
  rollbackAgentType: (type: string) => ipcRenderer.invoke('agents:rollback', type),
  getAgentChangelog: (type: string) => ipcRenderer.invoke('agents:changelog', type),

  getEnvFields: (type: string) => ipcRenderer.invoke('agents:env-fields', type),
  getAgentEnv: (type: string) => ipcRenderer.invoke('agents:get-env', type),
  saveAgentEnv: (type: string, env: unknown) => ipcRenderer.invoke('agents:save-env', type, env),
  deleteAgentEnv: (type: string) => ipcRenderer.invoke('agents:delete-env', type),
  getAgentInstanceEnv: (name: string) => ipcRenderer.invoke('agents:get-instance-env', name),
  saveAgentInstanceEnv: (name: string, env: unknown) => ipcRenderer.invoke('agents:save-instance-env', name, env),
  testLLM: (env: unknown, agentType?: string) => ipcRenderer.invoke('agents:test-llm', env, agentType),
  listModels: (agentType: string, env: Record<string, string>, path?: 'key' | 'login', opts?: { refresh?: boolean }) =>
    ipcRenderer.invoke('agents:list-models', agentType, env, path, opts),
  scanCredentialImports: (agentType: string) =>
    ipcRenderer.invoke('agents:import-credentials-scan', agentType),
  parseCredentialImport: (agentType: string, text: string) =>
    ipcRenderer.invoke('agents:import-credentials-parse', agentType, text),
  resolveCredentialImport: (agentType: string, id: string) =>
    ipcRenderer.invoke('agents:import-credentials-resolve', agentType, id),
  signalReload: () => ipcRenderer.invoke('agents:signal-reload'),

  connectWorkspace: (agentName: string, slug: string) => ipcRenderer.invoke('workspace:connect', agentName, slug),
  disconnectWorkspace: (agentName: string) => ipcRenderer.invoke('workspace:disconnect', agentName),
  removeWorkspace: (slug: string, opts?: { deleteRemote?: boolean }) =>
    ipcRenderer.invoke('workspace:remove', slug, opts),
  listWorkspaces: () => ipcRenderer.invoke('workspace:list'),
  renameWorkspace: (workspaceId: string, name: string) =>
    ipcRenderer.invoke('workspace:rename', workspaceId, name),
  getOnboardingAgents: () => ipcRenderer.invoke('onboarding:agents'),
  consumeOnboardingReset: () => ipcRenderer.invoke('onboarding:consume-reset'),
  provisionFirstAgent: (opts: { agentType: string; agentName: string; path?: string | null; env?: Record<string, string> }) =>
    ipcRenderer.invoke('onboarding:provision', opts),

  getNodeStatus: () => ipcRenderer.invoke('node:status'),
  refreshNodeStatus: (force?: boolean) => ipcRenderer.invoke('node:refresh', !!force),
  connectNode: (code: string, opts?: { name?: string; deviceType?: string }) =>
    ipcRenderer.invoke('node:connect', code, opts),
  dismissNodeRevocation: (workspaceId: string) =>
    ipcRenderer.invoke('node:dismiss-revocation', workspaceId),

  getSetting: (key: string) => ipcRenderer.invoke('settings:get', key),
  setSetting: (key: string, value: unknown) => ipcRenderer.invoke('settings:set', key, value),
  // Themes the OS-drawn window frame (Windows title bar, macOS appearance) to
  // match the app. Fire-and-forget from the theme store.
  setThemeSource: (mode: 'light' | 'dark' | 'system') =>
    ipcRenderer.invoke('theme:set-source', mode),
  // Windows/Linux only: repaints the window-controls overlay while a dialog
  // scrims the page, so the buttons dim with it.
  setChromeDimmed: (dim: boolean) => ipcRenderer.invoke('window:chrome-dim', dim),
  // Windows/Linux only: paints the overlay in the surface of the bar it sits
  // in — the sidebar colour on the Workspace side, the page colour elsewhere.
  setChromeSurface: (surface: 'page' | 'sidebar') => ipcRenderer.invoke('window:chrome-surface', surface),
  getAllSettings: () => ipcRenderer.invoke('settings:get-all'),
  getLocalConnector: () => ipcRenderer.invoke('local-connector:get'),
  setLocalConnector: (enabled: boolean) => ipcRenderer.invoke('local-connector:set', enabled),
  onLocalConnectorChanged: (cb: (enabled: boolean) => void) =>
    ipcRenderer.on('local-connector:changed', (_e, enabled) => cb(enabled)),
  exportSettings: () => ipcRenderer.invoke('settings:export'),
  exportSettingsToFile: () => ipcRenderer.invoke('settings:export-to-file'),
  importSettings: (json: string) => ipcRenderer.invoke('settings:import', json),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),
  clearAppCache: () => ipcRenderer.invoke('app:clear-cache'),
  appVersion: () => ipcRenderer.invoke('app:version'),
  hasRunBefore: () => ipcRenderer.invoke('app:has-run-before'),
  relaunchApp: () => ipcRenderer.invoke('app:relaunch'),
  testWorkspaceEndpoint: (url: string) => ipcRenderer.invoke('workspace:test-endpoint', url),
  listPaths: () => ipcRenderer.invoke('paths:list'),
  systemInfo: () => ipcRenderer.invoke('system:info'),
  showPath: (p: string) => ipcRenderer.invoke('paths:show', p),
  selectDirectory: (defaultPath?: string) => ipcRenderer.invoke('dialog:select-directory', defaultPath),

  healthCheck: (type: string) => ipcRenderer.invoke('agents:health-check', type),
  refreshLogin: (type: string) => ipcRenderer.invoke('agents:login-refresh', type),
  clearLoginKey: (type: string, agentName?: string) =>
    ipcRenderer.invoke('agents:login-clear-key', type, agentName),

  openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  installXcodeCommandLineTools: () => ipcRenderer.invoke('system:install-xcode-clt'),
  openTerminal: (cmd: string) => ipcRenderer.invoke('shell:open-terminal', cmd),

  // ── In-app CLI sign-in ──
  startCliLogin: (type: string, opts?: { terminal?: boolean }) =>
    ipcRenderer.invoke('cli-login:start', type, opts),
  submitCliLoginCode: (type: string, code: string) =>
    ipcRenderer.invoke('cli-login:submit-code', type, code),
  cancelCliLogin: (type: string) => ipcRenderer.invoke('cli-login:cancel', type),
  onCliLoginEvent: (cb: (ev: unknown) => void) => {
    const handler = (_e: unknown, ev: unknown): void => cb(ev)
    ipcRenderer.on('cli-login:event', handler)
    return () => ipcRenderer.removeListener('cli-login:event', handler)
  },
  openAgentTerminal: (agentName: string) => ipcRenderer.invoke('shell:open-agent-terminal', agentName),
  updateCore: () => ipcRenderer.invoke('core:update'),

  // ── Launcher self-update ──
  getUpdaterState: () => ipcRenderer.invoke('updater:get-state'),
  checkLauncherUpdate: () => ipcRenderer.invoke('updater:check'),
  downloadLauncherUpdate: () => ipcRenderer.invoke('updater:download'),
  installLauncherUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdaterEvent: (cb: (state: unknown) => void) => {
    const handler = (_e: unknown, state: unknown): void => cb(state)
    ipcRenderer.on('updater:event', handler)
    return () => ipcRenderer.removeListener('updater:event', handler)
  },
  /**
   * Full-screen state. In full screen the OS draws no window buttons, so the
   * strip the app reserves for them is dead space — the renderer collapses
   * `--titlebar-h` on this signal. Main replays the current value on
   * subscribe, so a late listener is not left guessing.
   */
  onFullScreenChange: (cb: (isFullScreen: boolean) => void) => {
    const handler = (_e: unknown, v: boolean): void => cb(v)
    ipcRenderer.on('window:full-screen', handler)
    void ipcRenderer.invoke('window:is-full-screen').then(cb)
    return () => ipcRenderer.removeListener('window:full-screen', handler)
  },

  onCoreUpdate: (cb: (info: { current: string; latest: string } | null) => void) =>
    ipcRenderer.on('core-update-available', (_e, info) => cb(info)),
  onAgentUpdatesChanged: (cb: (updates: Array<{ name: string; current: string | null; latest: string | null }>) => void) =>
    ipcRenderer.on('agent-updates-changed', (_e, updates) => cb(updates)),
  onNavigateToInstall: (cb: (agentName: string) => void) =>
    ipcRenderer.on('navigate-to-install', (_e, name) => cb(name)),

  getIconPath: (name: string) => ipcRenderer.invoke('icons:get-path', name),
  getIconsDir: () => ipcRenderer.invoke('icons:get-dir'),

  debugEnv: () => ipcRenderer.invoke('debug:env'),

  // ── Chat ──
  chatSendMessage: (input: unknown) => ipcRenderer.invoke('workspace:send-message', input),
  chatGetMessages: (workspaceId: string, channelName?: string, limit?: number) =>
    ipcRenderer.invoke('workspace:get-messages', workspaceId, channelName, limit),
  chatGetWorkspaceMessages: (workspaceId: string, limit?: number) =>
    ipcRenderer.invoke('workspace:get-all-messages', workspaceId, limit),
  chatStartPolling: (workspaceId: string, channelName?: string) =>
    ipcRenderer.invoke('workspace:start-polling', workspaceId, channelName),
  chatStopPolling: (workspaceId: string, channelName?: string) =>
    ipcRenderer.invoke('workspace:stop-polling', workspaceId, channelName),
  chatListParticipants: (workspaceId: string) =>
    ipcRenderer.invoke('workspace:list-participants', workspaceId),
  onChatEvent: (cb: (event: unknown) => void) => {
    const handler = (_e: unknown, ev: unknown): void => cb(ev)
    ipcRenderer.on('chat:event', handler)
    return () => ipcRenderer.removeListener('chat:event', handler)
  },

  // ── Files ──
  chatUploadFile: (workspaceId: string, filename: string, contentBase64: string, opts?: unknown) =>
    ipcRenderer.invoke('workspace:upload-file', workspaceId, filename, contentBase64, opts),
  chatListFiles: (workspaceId: string, opts?: unknown) =>
    ipcRenderer.invoke('workspace:list-files', workspaceId, opts),
  chatReadFile: (workspaceId: string, fileId: string) =>
    ipcRenderer.invoke('workspace:read-file', workspaceId, fileId),
  chatDeleteFile: (workspaceId: string, fileId: string) =>
    ipcRenderer.invoke('workspace:delete-file', workspaceId, fileId),

  // ── Sessions ──
  sessionList: (workspaceId?: string) => ipcRenderer.invoke('session:list', workspaceId),
  sessionCreate: (workspaceId: string) => ipcRenderer.invoke('session:create', workspaceId),
  sessionLoad: (workspaceId: string, channelName: string) =>
    ipcRenderer.invoke('session:load', workspaceId, channelName),
  sessionDelete: (workspaceId: string, channelName: string) =>
    ipcRenderer.invoke('session:delete', workspaceId, channelName),
  sessionClear: (workspaceId?: string) => ipcRenderer.invoke('session:clear', workspaceId),

  // ── Connections ──
  listConnections: () => ipcRenderer.invoke('connections:list'),
  upsertConnection: (record: unknown) => ipcRenderer.invoke('connections:upsert', record),
  removeConnection: (id: string) => ipcRenderer.invoke('connections:remove', id),
  setConnectionStatus: (id: string, status: string, lastError?: string) =>
    ipcRenderer.invoke('connections:set-status', id, status, lastError),
  testConnection: (id: string) => ipcRenderer.invoke('connections:test', id),

  // ── MCP registration ──
  mcpPlatforms: () => ipcRenderer.invoke('mcp:platforms'),
  mcpListTargets: (platform: string) => ipcRenderer.invoke('mcp:list-targets', platform),
  mcpApply: (input: { connectionId: string; targetIds: string[] }) =>
    ipcRenderer.invoke('mcp:apply', input),
  mcpRemove: (input: { platform: string; targetIds: string[] }) =>
    ipcRenderer.invoke('mcp:remove', input),

  // ── Notifications (5.4) ──
  notificationsList: () => ipcRenderer.invoke('notifications:list'),
  notificationsPush: (input: unknown) => ipcRenderer.invoke('notifications:push', input),
  notificationsMarkRead: (id: string) => ipcRenderer.invoke('notifications:mark-read', id),
  notificationsMarkAllRead: () => ipcRenderer.invoke('notifications:mark-all-read'),
  notificationsClear: (id?: string) => ipcRenderer.invoke('notifications:clear', id),
  notificationsGetPrefs: () => ipcRenderer.invoke('notifications:get-prefs'),
  notificationsSetPrefs: (prefs: unknown) => ipcRenderer.invoke('notifications:set-prefs', prefs),
  onNotificationsUpdated: (cb: (list: unknown[]) => void) => {
    const handler = (_e: unknown, list: unknown[]): void => cb(list)
    ipcRenderer.on('notifications:updated', handler)
    return () => ipcRenderer.removeListener('notifications:updated', handler)
  },
  onNotificationClicked: (cb: (record: unknown) => void) => {
    const handler = (_e: unknown, record: unknown): void => cb(record)
    ipcRenderer.on('notifications:clicked', handler)
    return () => ipcRenderer.removeListener('notifications:clicked', handler)
  },

  // ── GitHub Integration (4.3) ──
  githubProbe: (payload: { credentialId?: string; secret?: string }) =>
    ipcRenderer.invoke('github:probe', payload),
  githubParseRepo: (input: string) => ipcRenderer.invoke('github:parse-repo', input),
  githubListBindings: () => ipcRenderer.invoke('github:list-bindings'),
  githubBindRepo: (payload: { agentName: string; repo: string; credentialId: string }) =>
    ipcRenderer.invoke('github:bind-repo', payload),
  githubUnbindRepo: (agentName: string) => ipcRenderer.invoke('github:unbind-repo', agentName),
  githubListIssues: (payload: {
    agentName: string
    state?: 'open' | 'closed' | 'all'
    perPage?: number
    page?: number
  }) => ipcRenderer.invoke('github:list-issues', payload),
  githubListPullRequests: (payload: {
    agentName: string
    state?: 'open' | 'closed' | 'all'
    perPage?: number
    page?: number
  }) => ipcRenderer.invoke('github:list-pull-requests', payload),
  githubComment: (payload: { agentName: string; issueNumber: number; body: string }) =>
    ipcRenderer.invoke('github:comment', payload),

  // ── Credentials ──
  listCredentials: () => ipcRenderer.invoke('credentials:list'),
  upsertCredential: (input: unknown) => ipcRenderer.invoke('credentials:upsert', input),
  removeCredential: (id: string) => ipcRenderer.invoke('credentials:remove', id),
  revealCredential: (id: string) => ipcRenderer.invoke('credentials:reveal', id),
  testCredential: (input: { id?: string; provider: string; secret?: string }) =>
    ipcRenderer.invoke('credentials:test', input),
  applyCredentialToAgents: (input: { credentialId: string; envKey: string; agentTypes: string[] }) =>
    ipcRenderer.invoke('credentials:apply-to-agents', input),

  // ── Account (the workspace half of the app) ──
  // Signing in gates workspaces only; everything under My Agents works without
  // ever touching these.
  getAccount: () => ipcRenderer.invoke('account:get'),
  signIn: () => ipcRenderer.invoke('account:sign-in'),
  getCaptchaConfig: () => ipcRenderer.invoke('account:captcha-config'),
  signInWithPassword: (email: string, password: string, captcha?: { ticket: string; randstr: string }) =>
    ipcRenderer.invoke('account:sign-in-password', email, password, captcha),
  signUpWithPassword: (email: string, password: string, displayName?: string, captcha?: { ticket: string; randstr: string }) =>
    ipcRenderer.invoke('account:sign-up-password', email, password, displayName, captcha),
  cancelSignIn: () => ipcRenderer.invoke('account:cancel-sign-in'),
  requestSignOut: () => ipcRenderer.invoke('account:request-sign-out'),
  signOut: () => ipcRenderer.invoke('account:sign-out'),
  listAccountWorkspaces: () => ipcRenderer.invoke('account:workspaces'),
  authorizeDevice: (workspaceId: string) =>
    ipcRenderer.invoke('account:authorize-device', workspaceId),
  onSignInExternal: (cb: () => void) => {
    const handler = (): void => cb()
    ipcRenderer.on('account:sign-in-external', handler)
    return () => ipcRenderer.removeListener('account:sign-in-external', handler)
  },
  onSignInFailed: (cb: (info: { message: string }) => void) => {
    const handler = (_e: unknown, info: { message: string }): void => cb(info)
    ipcRenderer.on('account:sign-in-failed', handler)
    return () => ipcRenderer.removeListener('account:sign-in-failed', handler)
  },
  onAccountChanged: (cb: (account: unknown | null) => void) => {
    const handler = (_e: unknown, account: unknown | null): void => cb(account)
    ipcRenderer.on('account:changed', handler)
    return () => ipcRenderer.removeListener('account:changed', handler)
  },

  // ── The embedded workspace view ──
  // Main owns the page; the renderer only says where in its layout it goes.
  showWorkspaceView: (
    target: string | null,
    bounds: { x: number; y: number; width: number; height: number },
    token?: string | null,
    sessionId?: string | null,
    title?: string | null,
    importAgent?: string | null,
  ) => ipcRenderer.invoke('workspace-view:show', target, bounds, token, sessionId, title, importAgent),
  setWorkspaceViewBounds: (bounds: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke('workspace-view:set-bounds', bounds),
  hideWorkspaceView: () => ipcRenderer.invoke('workspace-view:hide'),
  /** Repeat a launcher toast inside the Workspace, which covers the launcher's own. */
  showWorkspaceNotice: (notice: { message: string; type: string }) =>
    ipcRenderer.invoke('workspace-view:notice', notice),
  /** Push the launcher's theme/language to the hosted workspace. */
  syncAppearance: (next: { theme: string; language: string }) =>
    ipcRenderer.invoke('workspace-view:appearance', next),
  /** The hosted workspace changed one of them. Returns an unsubscribe fn. */
  onAppearanceChanged: (
    cb: (next: { theme?: string; language?: string }) => void,
  ) => {
    const handler = (_e: unknown, next: { theme?: string; language?: string }): void =>
      cb(next)
    ipcRenderer.on('appearance:changed', handler)
    return () => ipcRenderer.removeListener('appearance:changed', handler)
  },
  reloadWorkspaceView: () => ipcRenderer.invoke('workspace-view:reload'),
  openWorkspaceHome: () => ipcRenderer.invoke('workspace-view:home'),
  // ── Workspace tabs ── main owns them; the renderer draws the strip.
  getWorkspaceTabs: () => ipcRenderer.invoke('workspace-tabs:get'),
  activateWorkspaceTab: (id: string) => ipcRenderer.invoke('workspace-tabs:activate', id),
  closeWorkspaceTab: (id: string) => ipcRenderer.invoke('workspace-tabs:close', id),
  moveWorkspaceTab: (id: string, index: number) => ipcRenderer.invoke('workspace-tabs:move', id, index),
  retryWorkspaceTab: (id: string) => ipcRenderer.invoke('workspace-tabs:retry', id),
  /** A tab's native right-click menu, opened at the cursor. */
  showWorkspaceTabContextMenu: (id: string) => ipcRenderer.invoke('workspace-tabs:context-menu', id),
  /** The native menu of every open tab, opened at a point in window coordinates. */
  showWorkspaceTabMenu: (position: { x: number; y: number }) =>
    ipcRenderer.invoke('workspace-tabs:menu', position),
  onWorkspaceTabsChanged: (cb: (snapshot: unknown) => void) => {
    const handler = (_e: unknown, snapshot: unknown): void => cb(snapshot)
    ipcRenderer.on('workspace-tabs:changed', handler)
    return () => ipcRenderer.removeListener('workspace-tabs:changed', handler)
  },
  onWorkspaceAction: (cb: (action: 'computer' | 'sign-in') => void) => {
    const computer = (): void => cb('computer')
    const signIn = (): void => cb('sign-in')
    ipcRenderer.on('workspace:open-computer', computer)
    ipcRenderer.on('workspace:sign-in', signIn)
    return () => {
      ipcRenderer.removeListener('workspace:open-computer', computer)
      ipcRenderer.removeListener('workspace:sign-in', signIn)
    }
  },
})
