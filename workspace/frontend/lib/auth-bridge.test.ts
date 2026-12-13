// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bridgeAppOrigin, bridgeClientOrigins, isBridgeRequest, isBridgeState, parseBridges } from './auth-bridge';
import { connectAuthBridge } from './auth-bridge-client';

const APP = 'https://workspace.openagents.org';
const signedIn = { type: 'oa-auth:state', user: { email: 'a@b.co', displayName: 'Alex', photoURL: null }, token: 'tok' };

describe('which addresses are bridged', () => {
  it('the Jam host asks the web app; the web app answers only the Jam host', () => {
    expect(bridgeAppOrigin('jam.openagents.org')).toBe(APP);
    expect(bridgeAppOrigin('JAM.openagents.org')).toBe(APP);
    expect(bridgeAppOrigin('workspace.openagents.org')).toBeNull();
    expect(bridgeAppOrigin('evil.example')).toBeNull();
    expect(bridgeClientOrigins('workspace.openagents.org')).toEqual(['https://jam.openagents.org']);
    expect(bridgeClientOrigins('jam.openagents.org')).toEqual([]);
    expect(bridgeClientOrigins('evil.example')).toEqual([]);
  });

  it('reads extra pairs from the build setting and drops anything that is not an https origin', () => {
    expect(parseBridges('jam.x.test=https://app.x.test, bad, a=http://b.test, c=https://d.test/path, e=javascript:1'))
      .toEqual({ 'jam.x.test': 'https://app.x.test' });
    expect(parseBridges(undefined)).toEqual({});
  });
});

describe('messages', () => {
  it('accepts a full signed-in answer or a signed-out one, nothing in between', () => {
    expect(isBridgeState(signedIn)).toBe(true);
    expect(isBridgeState({ type: 'oa-auth:state', user: null, token: null })).toBe(true);
    expect(isBridgeState({ type: 'oa-auth:state', user: null, token: 'tok' })).toBe(false);
    expect(isBridgeState({ ...signedIn, token: null })).toBe(false);
    expect(isBridgeState({ ...signedIn, user: { email: '', displayName: 'x', photoURL: null } })).toBe(false);
    expect(isBridgeState({ type: 'other', user: null, token: null })).toBe(false);
    expect(isBridgeState('oa-auth:state')).toBe(false);
    expect(isBridgeRequest({ type: 'oa-auth:ask' })).toBe(true);
    expect(isBridgeRequest({ type: 'oa-auth:sign-out' })).toBe(true);
    expect(isBridgeRequest({ type: 'oa-auth:state' })).toBe(false);
  });
});

describe('the asking page', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; });

  const frame = () => document.querySelector('iframe[data-auth-bridge]') as HTMLIFrameElement;
  const answer = (data: unknown, origin = APP, source: unknown = frame().contentWindow) =>
    window.dispatchEvent(new MessageEvent('message', { data, origin, source: source as MessageEventSource }));

  it('loads the web app bridge in a hidden frame and takes its answer', () => {
    const states: unknown[] = [];
    const bridge = connectAuthBridge(APP, (s) => states.push(s));
    expect(frame().src).toBe(`${APP}/auth/bridge`);
    expect(frame().getAttribute('aria-hidden')).toBe('true');
    answer(signedIn);
    expect(states).toEqual([signedIn]);
    bridge.stop();
    expect(frame()).toBeNull();
  });

  it('ignores answers from another address, another window, or in another shape', () => {
    const states: unknown[] = [];
    const bridge = connectAuthBridge(APP, (s) => states.push(s));
    answer(signedIn, 'https://evil.example');
    answer(signedIn, APP, window);
    answer({ type: 'oa-auth:state', user: { email: 'a@b.co' }, token: 'tok' });
    expect(states).toEqual([]);
    bridge.stop();
  });

  it('settles on signed out when the web app does not answer', () => {
    const states: { user: unknown }[] = [];
    const bridge = connectAuthBridge(APP, (s) => states.push(s));
    vi.advanceTimersByTime(5900);
    expect(states).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(states).toEqual([{ type: 'oa-auth:state', user: null, token: null }]);
    // A late answer still signs the page in.
    answer(signedIn);
    expect(states[1]).toEqual(signedIn);
    bridge.stop();
  });

  it('back in view: signed out loads the bridge again, signed in asks it', () => {
    const bridge = connectAuthBridge(APP, () => undefined);
    answer({ type: 'oa-auth:state', user: null, token: null });
    const reloaded = vi.fn();
    Object.defineProperty(frame(), 'src', { set: reloaded, get: () => `${APP}/auth/bridge`, configurable: true });
    window.dispatchEvent(new Event('focus'));
    expect(reloaded).not.toHaveBeenCalled();   // just loaded: not again straight away
    vi.advanceTimersByTime(5001);
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(reloaded).toHaveBeenCalledTimes(1);
    expect(reloaded).toHaveBeenCalledWith(`${APP}/auth/bridge`);

    answer(signedIn);
    const post = vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation(() => undefined);
    reloaded.mockClear();
    window.dispatchEvent(new Event('focus'));
    expect(reloaded).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith({ type: 'oa-auth:ask' }, APP);
    bridge.stop();
  });

  it('asks for a renewed credential and hands it on; sign-out reaches the web app', async () => {
    const bridge = connectAuthBridge(APP, () => undefined);
    expect(await bridge.fresh()).toBeNull();   // nobody signed in: nothing to renew
    answer(signedIn);
    const post = vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation(() => undefined);
    const pending = bridge.fresh();
    expect(post).toHaveBeenCalledWith({ type: 'oa-auth:ask', fresh: true }, APP);
    answer({ ...signedIn, token: 'newer' });
    expect(await pending).toBe('newer');
    vi.advanceTimersByTime(20 * 60 * 1000);
    expect(post).toHaveBeenCalledTimes(2);     // the periodic renewal
    bridge.signOut();
    expect(post).toHaveBeenLastCalledWith({ type: 'oa-auth:sign-out' }, APP);
    bridge.stop();
  });
});
