import { describe, expect, it } from 'vitest';
import { shouldOfferDesktopApp } from './desktop-app-offer';

describe('shouldOfferDesktopApp', () => {
  it('offers the app in a desktop browser', () => {
    expect(shouldOfferDesktopApp({ inDesktopApp: false, mobile: false, dismissed: false })).toBe(true);
  });

  it('never offers it inside the app, on a phone, or once dismissed', () => {
    expect(shouldOfferDesktopApp({ inDesktopApp: true, mobile: false, dismissed: false })).toBe(false);
    expect(shouldOfferDesktopApp({ inDesktopApp: false, mobile: true, dismissed: false })).toBe(false);
    expect(shouldOfferDesktopApp({ inDesktopApp: false, mobile: false, dismissed: true })).toBe(false);
  });
});
