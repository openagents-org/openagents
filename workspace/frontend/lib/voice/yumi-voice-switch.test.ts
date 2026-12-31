// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { YUMI_VOICE_SWITCH_KEY, setYumiVoiceSwitch, yumiVoiceSwitchOn } from './yumi-voice-switch';

describe('the experiment switch for talking with Yumi', () => {
  beforeEach(() => window.localStorage.clear());

  it('is off until the person turns it on', () => {
    expect(yumiVoiceSwitchOn()).toBe(false);
  });

  it('stays on in this browser once turned on, and goes off again', () => {
    setYumiVoiceSwitch(true);
    expect(yumiVoiceSwitchOn()).toBe(true);
    expect(window.localStorage.getItem(YUMI_VOICE_SWITCH_KEY)).toBe('1');
    setYumiVoiceSwitch(false);
    expect(yumiVoiceSwitchOn()).toBe(false);
    expect(window.localStorage.getItem(YUMI_VOICE_SWITCH_KEY)).toBeNull();
  });

  it('reads anything but its own mark as off', () => {
    window.localStorage.setItem(YUMI_VOICE_SWITCH_KEY, 'true');
    expect(yumiVoiceSwitchOn()).toBe(false);
  });
});
