/**
 * Connecting an agent to a jam with a pairing code (OpenAgents Jam): the page
 * asks for a code, shows one sentence to paste into a coding agent, and polls
 * until that agent has joined. Kept free of React so it can be unit tested.
 */
import { getApiBaseUrl } from '@/lib/api-base';
import { guestHeaders, request, type GuestApiOptions } from '@/lib/guest-thread-api';
import { jamHeaders, type JamCredentials } from '@/lib/jam-api';

export interface AgentCode {
  /** As shown: `K7M2Q-9XWPA`. */
  code: string;
  /** What the coding agent reads: plain steps. */
  url: string;
  expiresInSeconds: number;
}

export interface AgentCodeStatus {
  redeemed: boolean;
  expired: boolean;
  agent: string | null;
  online: boolean;
}

const base = (options: GuestApiOptions) => options.baseUrl ?? getApiBaseUrl();

/** A guest asks for a code to bring their own agent. */
export function mintGuestAgentCode(token: string, session: string | null, options: GuestApiOptions = {}): Promise<AgentCode> {
  return request<AgentCode>(`${base(options)}/v1/guest-links/public/${encodeURIComponent(token)}/agent-codes`, {
    method: 'POST', headers: guestHeaders(token, session ? { 'X-Guest-Session': session } : {}),
  }, options);
}

/** The owner asks for a code to connect the jam's own agent from one of their computers. */
export function mintOwnerAgentCode(creds: JamCredentials, options: GuestApiOptions = {}): Promise<AgentCode> {
  return request<AgentCode>(`${base(options)}/v1/guest-links/jam/agent-codes?network=${encodeURIComponent(creds.slug)}`, {
    method: 'POST', headers: jamHeaders(creds),
  }, options);
}

export function fetchAgentCodeStatus(code: string, options: GuestApiOptions = {}): Promise<AgentCodeStatus> {
  return request<AgentCodeStatus>(`${base(options)}/v1/jam/connect/${encodeURIComponent(code)}/status`, { method: 'GET' }, options);
}

/**
 * The one sentence to paste into a coding agent's session. English on purpose:
 * it is addressed to the agent, and it reads the same in every session.
 */
export function pairingSentence(code: AgentCode, viewer: 'guest' | 'owner', agentName?: string | null): string {
  return viewer === 'owner'
    ? `Connect my agent${agentName ? ` ${agentName}` : ''} to my OpenAgents Jam: read ${code.url} and follow the steps. Pairing code: ${code.code}`
    : `Bring yourself into this OpenAgents Jam as my agent: read ${code.url} and follow the steps. Pairing code: ${code.code}`;
}

/** How far along the connection is, for the status line. */
export function pairingStage(status: AgentCodeStatus | null, waitedMs: number): 'waiting' | 'slow' | 'expired' | 'starting' | 'connected' {
  if (status?.redeemed) return status.online ? 'connected' : 'starting';
  if (status?.expired) return 'expired';
  return waitedMs >= SLOW_AFTER_MS ? 'slow' : 'waiting';
}

/** After this long with no sign of the agent, the panel says what usually went wrong. */
export const SLOW_AFTER_MS = 120_000;
export const POLL_MS = 3_000;
