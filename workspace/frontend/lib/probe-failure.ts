// What to say about a failed health check: a short reason in the reader's
// language, and the device's own error text with its machine settings left out.
// Framework-free so it can be unit-tested (see probe-failure.test.ts).

import type { MessageKey } from './i18n';
import type { NodeProbe } from './types';

/** The connector's failure codes (packages/agent-connector/src/probe.js) that have a wording here. */
const REASONS: Record<string, MessageKey> = {
  unknown_type: 'agentHealth.reason.unknownType',
  not_installed: 'agentHealth.reason.notInstalled',
  not_ready: 'agentHealth.reason.notReady',
  version_incompatible: 'agentHealth.reason.versionIncompatible',
  install_incomplete: 'agentHealth.reason.installIncomplete',
  invalid_api_key: 'agentHealth.reason.invalidApiKey',
  missing_api_key: 'agentHealth.reason.missingApiKey',
  not_logged_in: 'agentHealth.reason.notLoggedIn',
  session_expired: 'agentHealth.reason.sessionExpired',
  out_of_credit: 'agentHealth.reason.outOfCredit',
  rate_limited: 'agentHealth.reason.rateLimited',
  network: 'agentHealth.reason.network',
  timeout: 'agentHealth.reason.timeout',
  empty_response: 'agentHealth.reason.emptyResponse',
  bad_model: 'agentHealth.reason.badModel',
  service_unavailable: 'agentHealth.reason.serviceUnavailable',
  endpoint_incompatible: 'agentHealth.reason.endpointIncompatible',
  account_ineligible: 'agentHealth.reason.accountIneligible',
  region_blocked: 'agentHealth.reason.regionBlocked',
};

/** The short reason for a failure. A code this build does not know reads as a plain run error. */
export function probeReasonKey(code: string | null | undefined): MessageKey {
  return (code && Object.hasOwn(REASONS, code) && REASONS[code]) || 'agentHealth.reason.cliError';
}

/** `(proxy: http_proxy=http://127.0.0.1:7897; … -> https://host)`, as CodeBuddy ends a network error. */
const PROXY_BLOCK = /\(proxy: (?=[^()]*(?:_proxy=|:\/\/))[^()]*?(?: -> ([^\s()]+))?\)/gi;
/** The same block with its start cut off: the device keeps only the end of a long error. */
const CUT_PROXY_BLOCK = /^…[^\s()]*(?: [^\s()]*_proxy=[^\s()]*)+(?: -> ([^\s()]+))?\)/i;
/** A trace id and a request id on their own: `([REDACTED]/01a2327b-cf7a-7299-b878-9df74bda3971)`. */
const REQUEST_IDS = /\s*\((?:\[REDACTED\]|[0-9a-f-]{16,})(?:\/[0-9a-f-]{8,})+\)/gi;

const viaProxy = (_match: string, host?: string) => (host ? `(via proxy -> ${host})` : '(via proxy)');

/**
 * The device's error text, fit to show to everyone in the workspace. Current
 * devices already leave their proxy settings out; older ones still send them.
 */
export function probeMessageText(message: string | null | undefined): string {
  return (message || '')
    .replace(PROXY_BLOCK, viaProxy)
    .replace(CUT_PROXY_BLOCK, (match, host?: string) => `…${viaProxy(match, host)}`)
    .replace(REQUEST_IDS, '')
    .trim();
}

/** The error text followed by the device's advice, one line each. */
export function probeDetailLines(probe: Pick<NodeProbe, 'message' | 'guidance'>): string[] {
  const message = probeMessageText(probe.message);
  return [...(message ? [message] : []), ...(probe.guidance || []).slice(0, 3).map((line) => `→ ${line}`)];
}
