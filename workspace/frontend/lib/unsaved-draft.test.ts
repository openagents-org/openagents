import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasUnsavedDraft, holdUnsavedDraft, mayDiscardDraft } from './unsaved-draft';

describe('unsaved draft guard', () => {
  const releases: Array<() => void> = [];
  const hold = (answer: boolean) => {
    const ask = vi.fn(() => answer);
    releases.push(holdUnsavedDraft(ask));
    return ask;
  };
  afterEach(() => { releases.splice(0).forEach((release) => release()); });

  it('lets anything through, without asking, when nothing is unsaved', () => {
    expect(hasUnsavedDraft()).toBe(false);
    expect(mayDiscardDraft()).toBe(true);
  });

  it('asks while a draft is held and follows the answer', () => {
    const refuse = hold(false);
    expect(hasUnsavedDraft()).toBe(true);
    expect(mayDiscardDraft()).toBe(false);
    expect(refuse).toHaveBeenCalledTimes(1);
    releases.splice(0).forEach((release) => release());
    const agree = hold(true);
    expect(mayDiscardDraft()).toBe(true);
    expect(agree).toHaveBeenCalledTimes(1);
  });

  it('stops asking once the draft is saved or cancelled', () => {
    const ask = hold(false);
    releases.splice(0).forEach((release) => release());
    expect(hasUnsavedDraft()).toBe(false);
    expect(mayDiscardDraft()).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });
});
