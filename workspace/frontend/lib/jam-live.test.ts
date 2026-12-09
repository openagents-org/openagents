import { describe, expect, it } from 'vitest';
import { localClock, localTime, planOf, scheduleOf, utcTime } from './jam-live';

describe('a live jam schedule', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  it('goes from the owner’s clock to UTC and back', () => {
    for (const hour of [0, 9, 23]) {
      const utc = utcTime(hour, now);
      expect(localTime(utc.hour, utc.minute, now)).toEqual({ hour, minute: 0 });
    }
  });
  it('reads a saved schedule into the form, and the form into a schedule', () => {
    const daily = scheduleOf({ type: 'daily', localHour: 9, hours: 4 }, now);
    expect(daily.type).toBe('daily');
    expect(daily.days).toBeNull();
    expect(planOf(daily, now)).toEqual({ type: 'daily', localHour: 9, hours: 4 });
    expect(localClock(daily, now)).toBe('09:00');
    expect(scheduleOf({ type: 'interval', localHour: 9, hours: 2 }, now)).toEqual({ type: 'interval', intervalMinutes: 120 });
    expect(planOf({ type: 'interval', intervalMinutes: 180 }, now)).toEqual({ type: 'interval', localHour: 9, hours: 4 });
    expect(planOf(null, now)).toEqual({ type: 'daily', localHour: 9, hours: 4 });
    expect(localClock({ type: 'interval', intervalMinutes: 60 }, now)).toBeNull();
  });
});
