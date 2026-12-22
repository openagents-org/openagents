import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (contents: unknown, permission: string, callback: (ok: boolean) => void, details: Record<string, unknown>) => void
const fakes = vi.hoisted(() => ({ handler: null as Handler | null, ask: vi.fn(async () => true) }))
vi.mock('electron', () => ({
  session: { fromPartition: () => ({ setPermissionRequestHandler: (fn: Handler) => { fakes.handler = fn } }) },
  systemPreferences: { askForMediaAccess: fakes.ask },
}))
vi.mock('./workspace-bundle', () => ({ WORKSPACE_SCHEME: 'openagents', WORKSPACE_HOST: 'workspace', WORKSPACE_PARTITION: 'persist:workspace' }))
vi.mock('./auth/endpoints', () => ({ webBase: () => 'https://workspace.openagents.org' }))
vi.mock('./bootstrap/startup-log', () => ({ slog: vi.fn() }))

import { installMicrophonePermission, mayUseMicrophone } from './microphone-permission'

const WEB = 'https://workspace.openagents.org'
const BUNDLE = 'openagents://workspace/index.html#/abc'

async function ask(permission: string, details: Record<string, unknown>, platform = 'darwin') {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform })
  try {
    installMicrophonePermission()
    return await new Promise<boolean>((resolve) => fakes.handler!(null, permission, resolve, details))
  } finally {
    Object.defineProperty(process, 'platform', { value: original })
  }
}

describe('mayUseMicrophone', () => {
  it('allows the Workspace app in its own top-level page', () => {
    expect(mayUseMicrophone(BUNDLE, true, WEB)).toBe(true)
    expect(mayUseMicrophone('https://workspace.openagents.org/abc', true, WEB)).toBe(true)
  })
  it('refuses pages shown inside it and other sites', () => {
    expect(mayUseMicrophone(BUNDLE, false, WEB)).toBe(false)
    expect(mayUseMicrophone('https://example.com/', true, WEB)).toBe(false)
    expect(mayUseMicrophone('https://workspace.openagents.org.evil.com/', true, WEB)).toBe(false)
    expect(mayUseMicrophone('openagents://other/index.html', true, WEB)).toBe(false)
    expect(mayUseMicrophone(undefined, true, WEB)).toBe(false)
    expect(mayUseMicrophone('http://localhost:3000/', true, 'http://localhost:3000')).toBe(false)
  })
})

describe('installMicrophonePermission', () => {
  beforeEach(() => { fakes.ask.mockClear(); fakes.ask.mockResolvedValue(true) })

  it('asks macOS only when the Workspace page asks for the microphone', async () => {
    installMicrophonePermission()
    expect(fakes.ask).not.toHaveBeenCalled()          // installing asks nobody
    expect(await ask('media', { mediaTypes: ['audio'], requestingUrl: BUNDLE, isMainFrame: true })).toBe(true)
    expect(fakes.ask).toHaveBeenCalledExactlyOnceWith('microphone')
  })
  it('passes on a refusal', async () => {
    fakes.ask.mockResolvedValue(false)
    expect(await ask('media', { mediaTypes: ['audio'], requestingUrl: BUNDLE, isMainFrame: true })).toBe(false)
  })
  it('never asks for an embedded page, another site or the camera', async () => {
    expect(await ask('media', { mediaTypes: ['audio'], requestingUrl: BUNDLE, isMainFrame: false })).toBe(false)
    expect(await ask('media', { mediaTypes: ['audio'], requestingUrl: 'https://example.com/', isMainFrame: true })).toBe(false)
    expect(await ask('media', { mediaTypes: ['audio', 'video'], requestingUrl: BUNDLE, isMainFrame: true })).toBe(false)
    expect(await ask('media', { mediaTypes: ['video'], requestingUrl: BUNDLE, isMainFrame: true })).toBe(false)
    expect(fakes.ask).not.toHaveBeenCalled()
  })
  it('grants without a system prompt off macOS, and leaves other permissions as they were', async () => {
    expect(await ask('media', { mediaTypes: ['audio'], requestingUrl: BUNDLE, isMainFrame: true }, 'win32')).toBe(true)
    expect(await ask('notifications', { requestingUrl: 'https://example.com/', isMainFrame: false })).toBe(true)
    expect(fakes.ask).not.toHaveBeenCalled()
  })
})
