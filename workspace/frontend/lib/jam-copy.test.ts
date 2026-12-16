import { describe, expect, it, vi } from 'vitest';
import { GuestThreadError } from '@/lib/guest-thread-api';
import { agentTypeLabel, copyState, costDecimals, formatBalance, formatMicros, isCloudCopy, jamRunOf } from './guest-thread';
import { CLOUD_COPY_TYPE, GUEST_CAPABLE_TYPES } from './jam-agents';
import { fetchJamCopy, fetchJamCredits, retryJamCopy, setJamCopyPower, type JamCopy } from './jam-api';

const opts = (fetchImpl: typeof fetch) => ({ fetchImpl, baseUrl: 'https://api.test' });
const creds = { slug: 'alex-share', token: 'ws-token' };
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, message: 'ok', data }), { status: 200 });
const fail = (status: number, message: string) => new Response(JSON.stringify({ code: status, message }), { status });

const COPY: JamCopy = {
  id: 'c1', status: 'ready', error: null, provider: 'acenta', agentName: 'pr-reviewer', packVersion: 2,
  pack: { instructions_chars: 900, knowledge_chars: 70, excerpts: 2, skills: ['house-style'], files: [{ name: 'index.html', bytes: 178 }], bytes: 1548 },
  progress: null, selected: { files: ['index.html'], skills: ['house-style'], knowledge: true }, hasSavedFiles: false,
};

describe('cloud copy agents', () => {
  it('is labelled "Cloud copy" and can take guests’ requests', () => {
    expect(agentTypeLabel('cloud:jam-copy')).toBe('Cloud copy');
    expect(GUEST_CAPABLE_TYPES).toContain(CLOUD_COPY_TYPE);
  });

  it('is told apart from agents on a computer and from other cloud agents', () => {
    expect(isCloudCopy({ type: 'cloud:jam-copy' })).toBe(true);
    expect(isCloudCopy({ type: 'cloud:other', cloud: true, copyStatus: 'ready' })).toBe(true);
    expect(isCloudCopy({ type: 'cloud:acenta' })).toBe(false);
    expect(isCloudCopy({ type: 'claude', cloud: false, copyStatus: null })).toBe(false);
    expect(isCloudCopy(null)).toBe(false);
  });

  it.each([
    ['ready', true, 'ready'], ['waiting_for_pack', false, 'setting_up'], ['checking', false, 'setting_up'],
    ['failed', false, 'failed'], ['off', false, 'off'],
    [null, true, 'ready'], [undefined, false, 'setting_up'],
  ] as const)('status %s (online %s) reads as %s', (copyStatus, online, state) => {
    expect(copyState({ online, copyStatus })).toBe(state);
  });
});

describe('what a run cost', () => {
  it('reads the run from a reply, and ignores progress lines and the readiness introduction', () => {
    expect(jamRunOf({ metadata: { jam_run: { id: 'r1', status: 'done', costMicros: 4200, paidBy: ' Maya ', seconds: 8 } } }))
      .toEqual({ id: 'r1', status: 'done', costMicros: 4200, paidBy: 'Maya', seconds: 8, live: false });
    // A live jam's scheduled post says so.
    expect(jamRunOf({ metadata: { jam_run: { id: 'r2', status: 'done', live: true } } })?.live).toBe(true);
    expect(jamRunOf({ metadata: { jam_run: 'r1' } })).toBeNull();
    expect(jamRunOf({ metadata: { jam_run: { id: 'r0', kind: 'readiness' } } })).toBeNull();
    expect(jamRunOf({ metadata: {} })).toBeNull();
    expect(jamRunOf({ metadata: { jam_run: { id: 'r2', costMicros: 'x', paidBy: null } } }))
      .toEqual({ id: 'r2', status: null, costMicros: 0, paidBy: null, seconds: null, live: false });
  });

  it.each([
    [1_250_000, '$1.25'], [19_980_000, '$19.98'], [10_000, '$0.01'], [4_200, '$0.004'], [1_000, '$0.001'],
    [420, '$0.0004'], [3, '$0.000003'], [0, '$0.00'], [-5, '$0.00'],
  ])('%s micro-dollars reads %s (a small charge never reads $0.00)', (micros, text) => {
    expect(formatMicros(micros)).toBe(text);
  });

  it('uses the page’s number formatter', () => {
    const format = vi.fn(() => 'US$0.004');
    expect(formatMicros(4200, format)).toBe('US$0.004');
    expect(format).toHaveBeenCalledWith(0.0042, { style: 'currency', currency: 'USD', minimumFractionDigits: 3, maximumFractionDigits: 3 });
    expect(costDecimals(12_000)).toBe(2);
  });
});

describe('cloud copy API', () => {
  it('reads the owner’s copy with the owner token, and null when the agent is live (404)', async () => {
    const found = vi.fn(async (_url: string, _init?: RequestInit) => ok({ copy: COPY, available: true }));
    expect(await fetchJamCopy(creds, opts(found as unknown as typeof fetch))).toEqual(COPY);
    expect(found.mock.calls[0][0]).toBe('https://api.test/v1/jam/copy?network=alex-share');
    expect((found.mock.calls[0][1] as RequestInit).headers).toEqual({ 'X-Workspace-Token': 'ws-token' });
    const live = vi.fn(async (_url: string, _init?: RequestInit) => fail(404, 'This jam’s agent runs on its owner’s computer, not as a cloud copy.'));
    expect(await fetchJamCopy(creds, opts(live as unknown as typeof fetch))).toBeNull();
  });

  it('passes on other failures', async () => {
    const down = vi.fn(async (_url: string, _init?: RequestInit) => fail(500, 'boom'));
    await expect(fetchJamCopy(creds, opts(down as unknown as typeof fetch))).rejects.toBeInstanceOf(GuestThreadError);
  });

  it('retries by sealing the pack again, and switches the copy off and on', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ok({ copy: { ...COPY, status: 'checking' } }));
    expect((await retryJamCopy(creds, opts(fetchMock as unknown as typeof fetch))).status).toBe('checking');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.test/v1/jam/copy/pack/seal?network=alex-share');
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST');
    await setJamCopyPower(creds, false, opts(fetchMock as unknown as typeof fetch));
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.test/v1/jam/copy/power?network=alex-share');
    expect((fetchMock.mock.calls[1][1] as RequestInit).body).toBe(JSON.stringify({ on: false }));
    expect((fetchMock.mock.calls[1][1] as RequestInit).headers).toEqual({ 'Content-Type': 'application/json', 'X-Workspace-Token': 'ws-token' });
  });

  it('reads a person’s credits with their sign-in, tolerating missing fields and unsafe links', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ok({ available: true, trialMicros: 5, balanceMicros: null, free: false, topUpUrl: 'javascript:alert(1)' }));
    const credits = await fetchJamCredits('id-tok', opts(fetchMock as unknown as typeof fetch));
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.test/v1/jam/credits');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toEqual({ Authorization: 'Bearer id-tok' });
    expect(credits).toEqual({ available: true, trialMicros: 5, balanceMicros: 0, trialGranted: false, free: false, needsVerification: false, freeQuestions: null, topUpUrl: null, pricesPerMillion: null });
    // An unverified email: the flag reaches the page, which then asks for verification instead of saying "out of credits".
    const unverified = vi.fn(async (_url: string, _init?: RequestInit) => ok({ available: true, trialMicros: 0, balanceMicros: 0, free: false, needsVerification: true }));
    expect((await fetchJamCredits('id-tok', opts(unverified as unknown as typeof fetch))).needsVerification).toBe(true);
    // The account's free questions come along when the server gives them.
    const withFree = vi.fn(async (_url: string, _init?: RequestInit) => ok({ available: true, freeQuestions: { limit: 20, left: 17 } }));
    expect((await fetchJamCredits('id-tok', opts(withFree as unknown as typeof fetch))).freeQuestions).toEqual({ limit: 20, left: 17 });
    const signedOut = vi.fn(async (_url: string, _init?: RequestInit) => fail(401, 'Sign in to see your credits.'));
    await expect(fetchJamCredits('bad', opts(signedOut as unknown as typeof fetch))).rejects.toMatchObject({ status: 401 });
  });
});

describe('formatBalance', () => {
  it('cuts a balance to the cent below, so a spent trial never still reads $20.00', () => {
    expect(formatBalance(20_000_000)).toBe('$20.00');
    expect(formatBalance(19_995_908)).toBe('$19.99');
    expect(formatBalance(19_990_000)).toBe('$19.99');
    expect(formatBalance(0)).toBe('$0.00');
    expect(formatBalance(4_200)).toBe('$0.004');   // under a cent: shown as it is
  });
});
